'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { after, before, it } = require('node:test');
const { startApp } = require('./helpers/app');
const { BUYER, seedManagedAgents } = require('./helpers/r1-33');
const { TOKEN_A, bookingLane, swarmBody } = require('./helpers/r1-62');
const { PROJECT, buy, env, finish, model, spawn, waitFor } = require('./helpers/r1-64');

const PRICE = 2033;
const RATE = 'managed-rate-1';

let app;
let creator;
let runs;
let swarms;

before(async () => {
    app = await startApp();
    const { loadActor } = require('../lib/permissions');
    const settings = require('../lib/swarm-settings');
    runs = require('../lib/swarm-runs');
    swarms = require('../lib/swarms');
    const users = seedManagedAgents(app.db);
    creator = loadActor(users.creator);
    settings.updateCompany(loadActor(users.systemAdmin), BUYER, {
        enabled: true, bbsProject: PROJECT, bbsToken: TOKEN_A
    });
    app.db.prepare('UPDATE rates SET max_slots_allowed = 2 WHERE id = ?').run(RATE);
});

after(async () => { await app?.close(); });

async function runTwoLanes(options) {
    const swarm = swarms.create(creator, swarmBody({
        lanes: [1, 2].map(bookingSlots => bookingLane({
            bookingSlots, priceMax: 2500, acceptMaxSlots: false
        })),
        totalSpendCap: PRICE * 3,
        totalSlotsCap: 3
    }));
    const totals = app.db.prepare(`
        SELECT spend_booked AS spendBooked, slots_booked AS slotsBooked FROM swarm_runs WHERE id = ?
    `);
    const snapshots = [];
    const fake = model([
        [spawn(1), spawn(2)],
        [buy(1)],
        () => {
            snapshots.push({ ...totals.get(run.id) });
            return [buy(2)];
        },
        () => {
            snapshots.push({ ...totals.get(run.id) });
            return [finish()];
        }
    ], options);
    const run = runs.start(creator, swarm.id, { ...fake, env });
    const settled = await waitFor(() => runs.get(creator, run.id), row => row.status !== 'running');
    if (fake.seen.error) throw fake.seen.error;
    assert.equal(settled.status, 'completed', settled.failureReason);
    return { bookings: fake.seen.master.slice(2).map(({ results }) => results[0]), snapshots };
}

it('gives the master each booking total and the saved cumulative spend and slots', async () => {
    const { bookings, snapshots } = await runTwoLanes();

    assert.deepEqual(snapshots, [
        { spendBooked: PRICE, slotsBooked: 1 },
        { spendBooked: PRICE * 3, slotsBooked: 3 }
    ]);
    assert.equal(bookings.length, 2);
    for (const [index, booking] of bookings.entries()) {
        assert.ok(booking.bookingRequestId);
        assert.equal(booking.price, PRICE);
        assert.equal(booking.slots, index + 1);
        assert.equal(booking.bookingTotal, booking.price * booking.slots);
        assert.equal(booking.spendBooked, snapshots[index].spendBooked);
        assert.equal(booking.slotsBooked, snapshots[index].slotsBooked);
    }
});

it('gives the master the late refusal reason and the previous booking totals', async () => {
    const price = app.db.prepare('SELECT rate_40hc FROM rates WHERE id = ?').get(RATE).rate_40hc;
    const changeRate = app.db.prepare('UPDATE rates SET rate_40hc = ? WHERE id = ?');
    try {
        const { bookings, snapshots } = await runTwoLanes({
            bookingPause({ lanePosition }) {
                // The second lane passed the preflight at the original price.
                if (lanePosition === 2) changeRate.run(3000, RATE);
            }
        });

        assert.ok(bookings[0].bookingRequestId);
        const refusal = bookings[1];
        assert.equal(refusal.reason, 'price_out_of_range');
        assert.equal(Object.hasOwn(refusal, 'bookingTotal'), false);
        assert.deepEqual(snapshots, [
            { spendBooked: PRICE, slotsBooked: 1 },
            { spendBooked: PRICE, slotsBooked: 1 }
        ]);
        assert.equal(refusal.spendBooked, snapshots[1].spendBooked);
        assert.equal(refusal.slotsBooked, snapshots[1].slotsBooked);
    } finally {
        changeRate.run(price, RATE);
    }
});

it('keeps the measured server totals instruction in place and retains the master rules', () => {
    const prompt = readFileSync(path.join(__dirname, '../prompts/swarm-master.md'), 'utf8');
    assert.ok(prompt.includes(
        'The server decides whether to book and computes the price and slots. '
        + 'Each booking result gives the price per slot, the slots, the booking total, and the run\'s spend and slots booked so far. '
        + 'In the summary, state the run\'s spend and slots from the last of those server figures. '
        + 'Do not estimate or recompute them.'
    ));
    for (const rule of ['Search every lane once', "Use only rates reported by that lane's search agent",
        'Every reply must include a tool call']) {
        assert.ok(prompt.includes(rule), rule);
    }
});
