'use strict';

const assert = require('node:assert/strict');
const { before, after, it } = require('node:test');
const { startApp } = require('./helpers/app');
const { activate, login, call, utcDay, insertRate } = require('./helpers/r1-19');
const { seedManagedAgents, BUYER, OTHER_BUYER, RATE_TYPE } = require('./helpers/r1-33');
const { customerPrice } = require('../lib/pricing');
const { TOKEN_A, TOKEN_B, bookingLane, swarmBody } = require('./helpers/r1-62');
const { KEY, PROJECT, env, tool, spawn, buy, finish, model, waitFor } = require('./helpers/r1-64');
const { postedMasterNotes, sameToolBytes } = require('./helpers/r1-79');

const EXPENSIVE = 'managed-rate-1';
const CHEAP = 'synthetic-alternate';
const expensivePrice = customerPrice(1900, { marginPercent: 7 });
const cheapPrice = customerPrice(500, { marginPercent: 7 });
const nativeFetch = globalThis.fetch;

let app;
let runs;
let settings;
let swarms;
let actors;
let sessions;
let users;

function config(companyId, bbsProject, bbsToken) {
    return settings.updateCompany(actors.systemAdmin, companyId, { enabled: true, bbsProject, bbsToken });
}

before(async () => {
    app = await startApp();
    runs = require('../lib/swarm-runs');
    settings = require('../lib/swarm-settings');
    swarms = require('../lib/swarms');
    const { loadActor } = require('../lib/permissions');
    users = seedManagedAgents(app.db);
    actors = Object.fromEntries(Object.entries(users).map(([role, id]) => [role, loadActor(id)]));
    sessions = {};
    for (const role of ['creator', 'otherBuyer', 'systemAdmin']) {
        activate(users[role]);
        sessions[role] = await login(app.baseUrl, users[role]);
    }
    config(BUYER, PROJECT, TOKEN_A);
    config(OTHER_BUYER, 'other.private', TOKEN_B);
    app.db.prepare('UPDATE rates SET max_slots_allowed = 1 WHERE id = ?').run(EXPENSIVE);
    insertRate(app.db, {
        id: CHEAP, owner: 'managed-owner', destination: 'OAK', rate40hc: 500, maxSlotsAllowed: 2,
        effective: utcDay(2), expiration: utcDay(30)
    });
    app.db.prepare('UPDATE rates SET rate_type = ? WHERE id = ?').run(RATE_TYPE, CHEAP);
});

after(async () => { await app?.close(); });

function make(lanes, extra = {}) {
    return swarms.create(actors.creator, swarmBody({ lanes, ...extra }));
}

const inRange = overrides => bookingLane({ priceMax: 2500, ...overrides });

async function execute(swarm, turns, options = {}) {
    const fake = model(turns, options);
    const started = runs.start(actors.creator, swarm.id, { ...fake, env });
    const run = await waitFor(() => runs.get(actors.creator, started.id), row => row.status !== 'running');
    if (fake.seen.error) throw fake.seen.error;
    return { run, seen: fake.seen };
}

function events(runId) {
    return app.db.prepare(`
        SELECT kind, lane_position AS lanePosition, rate_id AS rateId, reason, note
        FROM swarm_run_events WHERE run_id = ? ORDER BY created_at, rowid
    `).all(runId);
}

function toolKeys(content) {
    const parsed = JSON.parse(content);
    if (Object.hasOwn(parsed, 'saved')) return ['saved'];
    if (Object.hasOwn(parsed, 'snapshot')) return ['snapshot', 'spendBooked', 'slotsBooked', 'agents', 'notes'];
    if (Object.hasOwn(parsed, 'bookable')) {
        return ['lanePosition', 'attempt', 'rateId', 'price', 'bookable', 'sailingDate', 'report'];
    }
    if (Object.hasOwn(parsed, 'reason')) return ['reason'];
    return null;
}

it('stores two notes and one row each for slots_cap and spend_cap without changing tool bytes', async () => {
    const first = `Hold the cheap lane. <b>do not parse</b> ${TOKEN_A}`;
    const second = `${'n'.repeat(20000)} tail`;
    const redactedFirst = first.replaceAll(TOKEN_A, '[redacted]');
    const lanes = [
        inRange({ bookingSlots: 1, priceMax: expensivePrice }),
        inRange({ destinationPort: 'OAK', bookingSlots: 2, priceMax: cheapPrice })
    ];
    const swarm = make(lanes, { totalSpendCap: cheapPrice * 2, totalSlotsCap: 1 });
    const raw = [];
    const { run, seen } = await execute(swarm, [
        [spawn(1), spawn(2)],
        [
            tool('write_state', { note: first }),
            tool('write_state', { note: second }),
            buy(1, EXPENSIVE),
            buy(1, EXPENSIVE),
            buy(2, CHEAP),
            buy(2, CHEAP),
            tool('spawn_booking', { lanePosition: 9, rateId: EXPENSIVE })
        ],
        ({ results }) => {
            assert.deepEqual(results.slice(0, 2), [{ saved: true }, { saved: true }]);
            assert.deepEqual(results.slice(2).map(row => row.reason), [
                'spend_cap', 'spend_cap', 'slots_cap', 'slots_cap', 'lane_not_found'
            ]);
            return [tool('read_state')];
        },
        ({ results }) => {
            assert.deepEqual(results[0].notes, [redactedFirst, second]);
            assert.deepEqual(Object.keys(results[0]), ['snapshot', 'spendBooked', 'slotsBooked', 'agents', 'notes']);
            return [finish()];
        }
    ], {
        searchReport(candidate) {
            const rateId = candidate.destinationPort === 'OAK' ? CHEAP : EXPENSIVE;
            return [tool('report', { rateId, reason: 'Synthetic match' })];
        },
        claudeResponse(role, body) {
            if (role !== 'master' || !Array.isArray(body.messages.at(-1)?.content)) return;
            for (const block of body.messages.at(-1).content) {
                if (block.type === 'tool_result') raw.push(block.content);
            }
        }
    });
    assert.equal(run.status, 'completed', run.failureReason);
    assert.deepEqual(postedMasterNotes(seen.acceptedWrites), [redactedFirst, second]);
    assert.deepEqual(events(run.id).map(row => ({ ...row })), [
        { kind: 'master_note', lanePosition: null, rateId: null, reason: null, note: redactedFirst },
        { kind: 'master_note', lanePosition: null, rateId: null, reason: null, note: second },
        { kind: 'booking_refused', lanePosition: 1, rateId: EXPENSIVE, reason: 'spend_cap', note: null },
        { kind: 'booking_refused', lanePosition: 2, rateId: CHEAP, reason: 'slots_cap', note: null }
    ]);
    assert.equal(raw.length > 0, true);
    for (const content of raw) {
        const keys = toolKeys(content);
        assert.ok(keys, content.slice(0, 120));
        const check = sameToolBytes(content, keys);
        assert.deepEqual(check.keys, keys);
        assert.equal(check.equal, true);
    }
    assert.deepEqual(run.notes.map(row => row.note), [redactedFirst, second]);
    assert.deepEqual(run.refusedBookings.map(row => ({
        lanePosition: row.lanePosition, rateId: row.rateId, reason: row.reason
    })), [
        { lanePosition: 1, rateId: EXPENSIVE, reason: 'spend_cap' },
        { lanePosition: 2, rateId: CHEAP, reason: 'slots_cap' }
    ]);
    assert.ok(run.notes[0].at <= run.notes[1].at);
    assert.ok(run.refusedBookings[0].at <= run.refusedBookings[1].at);

    const api = (who, route) => call(app.baseUrl, sessions[who], 'GET', route);
    const customer = await api('creator', `/api/swarm-runs/${run.id}`);
    const admin = await api('systemAdmin', `/api/admin/swarm-runs/${run.id}`);
    assert.equal(customer.status, 200);
    assert.deepEqual(customer.json.run.notes, run.notes);
    assert.deepEqual(customer.json.run.refusedBookings, run.refusedBookings);
    assert.deepEqual(admin.json.run.notes, run.notes);
    assert.deepEqual(admin.json.run.refusedBookings, run.refusedBookings);
    const customerList = await api('creator', '/api/swarm-runs');
    const adminList = await api('systemAdmin', `/api/admin/swarm-runs?companyId=${BUYER}`);
    for (const list of [customerList.json.runs, adminList.json.runs]) {
        const row = list.find(item => item.id === run.id);
        assert.equal(Object.hasOwn(row, 'notes'), false);
        assert.equal(Object.hasOwn(row, 'refusedBookings'), false);
        assert.equal(JSON.stringify(row).includes(second.slice(0, 40)), false);
    }
    const other = await api('otherBuyer', `/api/swarm-runs/${run.id}`);
    assert.equal(other.status, 404);
    assert.equal(other.text.includes(redactedFirst), false);
    assert.equal(other.text.includes('spend_cap'), false);

    app.db.exec('PRAGMA foreign_keys = ON');
    app.db.prepare('DELETE FROM swarm_runs WHERE id = ?').run(run.id);
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM swarm_run_events WHERE run_id = ?').get(run.id).n, 0);
});

it('does not store a note when the thread post fails, and an empty run detail has empty arrays', async () => {
    const swarm = make([inRange({ bookingSlots: 1, priceMax: expensivePrice })], {
        totalSpendCap: expensivePrice, totalSlotsCap: 1
    });
    const lost = await execute(swarm, [
        [tool('write_state', { note: 'kept on the thread' })],
        [tool('write_state', { note: 'lost when the post fails' })]
    ], {
        failPost: args => args.body.includes('lost when the post fails') ? 'down' : null
    });
    assert.equal(lost.run.status, 'failed');
    assert.equal(lost.run.failureReason, 'cloudbbs');
    assert.deepEqual(events(lost.run.id).map(row => row.note), ['kept on the thread']);

    const quiet = make([bookingLane({ allowBookingRequest: false })]);
    const { run } = await execute(quiet, [[spawn(1)], [finish()]]);
    assert.equal(run.status, 'completed', run.failureReason);
    assert.deepEqual(run.notes, []);
    assert.deepEqual(run.refusedBookings, []);
    const listed = runs.list(actors.creator).find(row => row.id === run.id);
    assert.equal(Object.hasOwn(listed, 'notes'), false);
    assert.equal(Object.hasOwn(listed, 'refusedBookings'), false);
    assert.deepEqual(events(run.id), []);
});
