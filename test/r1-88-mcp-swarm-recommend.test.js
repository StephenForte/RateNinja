'use strict';

const assert = require('node:assert/strict');
const { after, before, it } = require('node:test');
const { startApp } = require('./helpers/app');
const { login, activate, call, utcDay, insertRate, COMPANY_TYPE_CUSTOMER } = require('./helpers/r1-19');
const { seedManagedAgents, BUYER } = require('./helpers/r1-33');
const { lane, bookingLane, swarmBody } = require('./helpers/r1-62');
const { model, finish, spawn, buy, env, PROJECT, waitFor, deferred } = require('./helpers/r1-64');
const { CODE, startCloudBbs } = require('./helpers/r1-37');
const { customerOf, insertLaneRates, insertRun, insertSearch, snapshotLane } = require('./helpers/r1-88');

let app, actors, session, cloud, runs, swarms, handleMcp, bookingTerms;
const read = ['rates:read'];
const both = [...read, 'bookings:write'];
const clientId = 'r1-88-synthetic';
const header = 'Rate Type,Origin Port,Destination Port,Sailing Date,Container Type,Allow Booking,Min Price,Max Price,Slots';
const NOTE = 'The agent\'s choice is the rate selected during the run. The other rates are current and can differ from what the agent saw.';
const NEXT = 'Show each lane\'s rates and mark the recommended one. For each rate the user chooses, call rateninja_create_booking_request with that rateId, the container size, the slots the user gives, and the booking code.';
const LIVE_KEYS = ['bookable', 'carrier', 'maxSlotsAllowed', 'ownerCompanyName', 'price', 'rateEffectiveDate', 'rateExpirationDate', 'rateId', 'recommended'];

before(async () => {
    app = await startApp();
    const users = seedManagedAgents(app.db);
    const { loadActor } = require('../lib/permissions');
    actors = Object.fromEntries(Object.entries(users).map(([role, id]) => [role, loadActor(id)]));
    activate(users.creator);
    session = await login(app.baseUrl, users.creator);
    runs = require('../lib/swarm-runs');
    swarms = require('../lib/swarms');
    ({ handleMcp } = require('../lib/mcp'));
    ({ bookingTerms } = require('../lib/swarm-guards'));
    cloud = await startCloudBbs();
    cloud.configureServer();
    require('../lib/swarm-settings').updateCompany(actors.systemAdmin, BUYER, { enabled: true, bbsProject: PROJECT, bbsToken: 'test-bbs-token-r162-alpha' });
});
after(async () => { await cloud?.close(); await app?.close(); });

async function rpc(name, args = {}, scopes = both) {
    const response = await handleMcp({
        message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rateninja_' + name, arguments: args } },
        access: { sub: actors.creator.id, scopes, clientId, companyType: COMPANY_TYPE_CUSTOMER }
    });
    const payload = response.body.result.structuredContent;
    assert.equal(response.body.result.isError, Boolean(payload.error));
    return payload;
}

function scripted(t, turns) {
    const start = runs.start;
    t.mock.method(runs, 'start', (actor, swarmId, options = {}) => {
        const fake = model(turns);
        return start(actor, swarmId, { ...options, env, fetchImpl: fake.fetchImpl });
    });
}

const end = id => waitFor(() => runs.get(actors.creator, id), run => run.status !== 'running');

it('describes both modes on the start tool', async () => {
    const listed = await handleMcp({
        message: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        access: { companyType: COMPANY_TYPE_CUSTOMER, scopes: read }
    });
    const start = listed.body.result.tools.find(tool => tool.name === 'rateninja_start_swarm_run');
    assert.deepEqual(start.inputSchema.properties.mode, { type: 'string', enum: ['auto_book', 'recommend'] });
    assert.match(start.description, /auto_book/);
    assert.match(start.description, /recommend/);
    assert.match(start.description, /rateninja_create_booking_request/);
    assert.equal((await rpc('start_swarm_run', { ...swarmBody(), mode: 'watch' }, read)).error, 'invalid_request');
});

it('starts recommend with rates:read and no booking code, and auto_book on that swarm still needs both', async t => {
    const hold = deferred();
    const pausing = model([[spawn(1), spawn(2)], [buy(1, 'managed-rate-1'), buy(2, 'managed-rate-1')], [finish()]], {
        searchPause: () => hold.promise
    });
    const start = runs.start;
    t.mock.method(runs, 'start', (actor, swarmId, options = {}) => start(actor, swarmId, {
        ...options, env, fetchImpl: pausing.fetchImpl
    }));
    for (const [id, slots, base] of [['r188-cap-1', 1, 2100], ['r188-cap-0', 0, 2200]]) {
        insertRate(app.db, {
            id, owner: 'managed-owner', origin: 'SHA', destination: 'LAX', carrier: 'MSC',
            rate20: base, rate40: base, rate40hc: base, effective: utcDay(-1), expiration: utcDay(40),
            maxSlotsAllowed: slots
        });
        app.db.prepare('UPDATE rates SET rate_type = ? WHERE id = ?').run('Port to Port', id);
    }
    const saved = swarms.create(actors.creator, swarmBody({
        lanes: [bookingLane(), bookingLane({ priority: 'low' })], totalSpendCap: 5000, totalSlotsCap: 4
    }));
    const bookings = () => app.db.prepare('SELECT count(*) AS n FROM booking_requests').get().n;
    const before = bookings();
    assert.equal((await rpc('start_swarm_run', { swarmId: saved.id, mode: 'auto_book' }, read)).error, 'insufficient_scope');
    const wrong = await rpc('start_swarm_run', { swarmId: saved.id, mode: 'auto_book', bookingCode: 'wrong' });
    assert.equal(wrong.error, 'invalid_booking_code');
    assert.equal(bookings(), before);
    const started = await rpc('start_swarm_run', { swarmId: saved.id, mode: 'recommend', bookingCode: 'wrong' }, read);
    assert.equal(started.run.mode, 'recommend');
    assert.equal(started.run.status, 'running');
    const id = started.run.id;
    try {
        await waitFor(() => runs.get(actors.creator, id), run => run.agents.filter(agent => agent.role === 'search').length === 2);
        const row = app.db.prepare('SELECT * FROM swarm_runs WHERE id = ?').get(id);
        const snapshot = JSON.parse(row.snapshot);
        assert.equal(snapshot.mode, 'recommend');
        assert.ok(snapshot.lanes.every(item => item.allowBookingRequest === false
            && item.bookingSlots === null && item.acceptMaxSlots === false
            && item.priceMin === null && item.priceMax === null));
        for (const item of snapshot.lanes) {
            assert.equal(bookingTerms(row, snapshot, item, 'managed-rate-1').reason, 'booking_not_allowed');
        }
        const mid = await rpc('get_swarm_run', { runId: id });
        assert.equal(mid.final, false);
        assert.equal(mid.mode, 'recommend');
        hold.resolve();
        const ended = await end(id);
        if (pausing.seen.error) throw pausing.seen.error;
        assert.equal(ended.spendBooked, 0);
        assert.equal(ended.slotsBooked, 0);
        assert.equal(ended.agents.filter(agent => agent.role === 'booking').length, 0);
        assert.deepEqual(ended.refusedBookings.map(item => [item.lanePosition, item.reason]), [
            [1, 'booking_not_allowed'], [2, 'booking_not_allowed']
        ]);
        assert.equal(bookings(), before);
        const kept = swarms.get(actors.creator, saved.id);
        assert.ok(kept.lanes.every(item => item.allowBookingRequest === true));
        assert.equal(kept.lanes[0].priceMin, 0);
        assert.equal(kept.lanes[0].bookingSlots, 2);
        assert.equal(kept.lanes[0].acceptMaxSlots, true);
        assert.equal(kept.totalSpendCap, 5000);
        const done = await rpc('get_swarm_run', { runId: id });
        assert.equal(done.final, true);
        const shown = done.recommendations.flatMap(item => item.rates);
        assert.equal(shown.find(item => item.rateId === 'r188-cap-1').bookable, true);
        assert.equal(shown.find(item => item.rateId === 'r188-cap-0').bookable, false);
        const text = JSON.stringify(done);
        for (const base of ['1900', '2100', '2200']) assert.equal(text.includes(base), false, base);
    } finally {
        hold.resolve();
        app.db.prepare("UPDATE swarm_runs SET status = 'completed' WHERE id = ? AND status = 'running'").run(id);
    }
});

it('ignores booking fields on an inline recommend definition and keeps auto_book checks for a real booking lane', async t => {
    scripted(t, [[spawn(1)], [finish()]]);
    const typed = lane({ allowBookingRequest: 1, priceMin: 'nope', priceMax: 9, bookingSlots: 2, acceptMaxSlots: true });
    const started = await rpc('start_swarm_run', {
        mode: 'recommend', name: 'Inline recommend', instructions: 'booking fields ignored',
        totalSpendCap: 4000, totalSlotsCap: 2, bookingCode: 'wrong', lanes: [typed]
    }, read);
    assert.equal(started.run.mode, 'recommend');
    const saved = swarms.get(actors.creator, started.swarmId);
    assert.equal(saved.lanes[0].allowBookingRequest, false);
    assert.equal(saved.lanes[0].priceMin, null);
    assert.equal(saved.lanes[0].bookingSlots, null);
    assert.equal(saved.totalSpendCap, null);
    assert.equal(saved.totalSlotsCap, null);
    const snapshot = JSON.parse(app.db.prepare('SELECT snapshot FROM swarm_runs WHERE id = ?').get(started.run.id).snapshot);
    assert.equal(snapshot.mode, 'recommend');
    assert.equal(snapshot.lanes[0].allowBookingRequest, false);
    await end(started.run.id);

    const csv = await rpc('start_swarm_run', {
        mode: 'recommend', name: 'CSV recommend', instructions: '',
        bookingCode: 'wrong', lanesCsv: header + '\n' + ['Port to Port', 'SHA', 'LAX', utcDay(2), '40HC', 'yes', '10', '20', '1'].join(',')
    }, read);
    const csvSwarm = swarms.get(actors.creator, csv.swarmId);
    assert.equal(csvSwarm.lanes[0].allowBookingRequest, false);
    assert.equal(csvSwarm.totalSpendCap, null);
    await end(csv.run.id);

    const sessionSwarm = swarms.create(actors.creator, swarmBody());
    const sessionStart = await call(app.baseUrl, session, 'POST', '/api/swarms/' + sessionSwarm.id + '/runs');
    assert.equal(sessionStart.status, 202);
    assert.equal(sessionStart.json.run.mode, 'auto_book');
    assert.equal(Object.hasOwn(sessionStart.json.run, 'recommendations'), false);
    await end(sessionStart.json.run.id);
    const omitted = await rpc('start_swarm_run', swarmBody(), read);
    assert.equal(omitted.run.mode, 'auto_book');
    assert.equal(Object.hasOwn(omitted.run, 'recommendations'), false);
    const readBack = await rpc('get_swarm_run', { runId: omitted.run.id });
    assert.equal(readBack.mode, 'auto_book');
    assert.equal(Object.hasOwn(readBack, 'recommendations'), false);
    await end(omitted.run.id);
});

it('lists at most five customer prices, keeps the agent choice, and orders lanes', async () => {
    const sailing = utcDay(2);
    const eight = insertLaneRates(app.db, { destination: 'EIGHT', bases: [1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700] });
    const two = insertLaneRates(app.db, { destination: 'TWO', bases: [1810, 1820] });
    const stale = insertLaneRates(app.db, { destination: 'STALE', bases: [2000, 2100, 2200, 2300, 2400] });
    insertRate(app.db, {
        id: 'r188-gone', owner: 'managed-owner', origin: 'SHA', destination: 'STALE', carrier: 'MSC',
        rate20: 900, rate40: 900, rate40hc: 900, effective: utcDay(-1), expiration: utcDay(40)
    });
    app.db.prepare('UPDATE rates SET rate_type = ? WHERE id = ?').run('Port to Port', 'r188-gone');
    app.db.prepare('DELETE FROM rates WHERE id = ?').run('r188-gone');
    const next = insertLaneRates(app.db, {
        destination: 'NEXT', bases: [3000, 3100], from: utcDay(9), until: utcDay(20)
    });
    const decoy = insertLaneRates(app.db, { destination: 'REDIR', bases: [4000] });
    const lanes = [
        snapshotLane(4, 'normal', 'EIGHT', sailing),
        snapshotLane(1, 'low', 'TWO', sailing),
        snapshotLane(2, 'high', 'STALE', sailing),
        snapshotLane(5, 'high', 'REDIR', sailing),
        snapshotLane(3, 'low', 'NONE', sailing)
    ];
    const snapshot = { name: 'Recommend fixture', instructions: 'hidden', mode: 'recommend', lanes };
    insertRun(app.db, {
        id: 'r188-rates', swarmId: 'r188-swarm', companyId: BUYER, userId: actors.creator.id,
        status: 'completed', snapshot
    });
    insertSearch(app.db, {
        id: 'r188-s-eight', runId: 'r188-rates', position: 4, destination: 'EIGHT', sailingDate: sailing,
        rateId: eight[7].id, price: eight[7].price, report: 'Took the eighth'
    });
    insertSearch(app.db, {
        id: 'r188-s-two', runId: 'r188-rates', position: 1, destination: 'TWO', sailingDate: sailing,
        rateId: null, price: null, report: 'Nothing chosen'
    });
    insertSearch(app.db, {
        id: 'r188-s-stale', runId: 'r188-rates', position: 2, destination: 'STALE', sailingDate: sailing,
        rateId: 'r188-gone', price: 500, report: 'Gone now'
    });
    insertSearch(app.db, {
        id: 'r188-s-next', runId: 'r188-rates', position: 5, attempt: 2, destination: 'NEXT',
        sailingDate: utcDay(10), rateId: next[0].id, price: next[0].price, report: 'Sailed later'
    });
    insertSearch(app.db, {
        id: 'r188-s-none', runId: 'r188-rates', position: 3, destination: 'NONE', sailingDate: sailing,
        rateId: null, price: null, report: 'Empty lane'
    });

    const body = await rpc('get_swarm_run', { runId: 'r188-rates' });
    assert.equal(body.mode, 'recommend');
    assert.equal(body.final, true);
    assert.equal(body.nextStep, NEXT);
    assert.equal(body.ratesReadAt.note, NOTE);
    assert.ok(Math.abs(Date.parse(body.ratesReadAt.at) - Date.now()) < 60_000);
    assert.deepEqual(body.recommendations.map(item => item.lanePosition), [2, 5, 4, 1]);
    assert.deepEqual(body.noRate.map(item => item.lanePosition), [3]);
    assert.equal(body.noRate[0].search, 'No rate');
    assert.equal(body.recommendations.some(item => item.lanePosition === 3), false);

    const chosen = body.recommendations.find(item => item.lanePosition === 4);
    assert.deepEqual(chosen.rates.map(item => item.rateId), [eight[0].id, eight[1].id, eight[2].id, eight[3].id, eight[7].id]);
    assert.deepEqual(chosen.rates.map(item => item.price), [eight[0].price, eight[1].price, eight[2].price, eight[3].price, eight[7].price]);
    assert.equal(chosen.rates.filter(item => item.recommended).length, 1);
    assert.equal(chosen.agentChoice, eight[7].id);
    assert.equal(chosen.rates[4].recommended, true);
    assert.equal(chosen.rates[4].reason, 'Took the eighth');
    assert.deepEqual(Object.keys(chosen.rates[4]).sort(), LIVE_KEYS.concat('reason').sort());
    for (const rate of chosen.rates.slice(0, 4)) {
        assert.equal(rate.recommended, false);
        assert.equal(Object.hasOwn(rate, 'reason'), false);
        assert.equal(Object.hasOwn(rate, 'stillAvailable'), false);
        assert.deepEqual(Object.keys(rate).sort(), LIVE_KEYS);
    }

    const pair = body.recommendations.find(item => item.lanePosition === 1);
    assert.equal(pair.rates.length, 2);
    assert.equal(pair.agentChoice, null);
    assert.deepEqual(pair.rates.map(item => item.price), [two[0].price, two[1].price]);
    assert.ok(pair.rates.every(item => item.recommended === false));

    const removed = body.recommendations.find(item => item.lanePosition === 2);
    assert.equal(removed.rates.length, 5);
    assert.equal(removed.rates[0].rateId, 'r188-gone');
    assert.equal(removed.rates[0].price, 500);
    assert.equal(removed.rates[0].bookable, false);
    assert.equal(removed.rates[0].stillAvailable, false);
    assert.equal(removed.rates[0].recommended, true);
    assert.equal(removed.rates[0].reason, 'Gone now');
    assert.equal(removed.rates[0].carrier, null);
    assert.deepEqual(removed.rates.slice(1).map(item => item.rateId), stale.slice(0, 4).map(item => item.id));
    assert.equal(removed.rates.some(item => item.rateId === stale[4].id), false);

    const redirected = body.recommendations.find(item => item.lanePosition === 5);
    assert.equal(redirected.destinationPort, 'NEXT');
    assert.equal(redirected.sailingDate, utcDay(10));
    assert.deepEqual(redirected.rates.map(item => item.rateId), next.map(item => item.id));
    assert.equal(redirected.rates[0].recommended, true);
    assert.equal(JSON.stringify(body).includes(decoy[0].id), false);

    const text = JSON.stringify(body);
    for (const rate of [...eight, ...two, ...stale, ...next, ...decoy, { id: 'r188-gone', base: 900, price: customerOf(900) }]) {
        assert.equal(text.includes(String(rate.base)), false, String(rate.base));
        if (body.recommendations.some(item => item.rates.some(entry => entry.rateId === rate.id))) {
            assert.equal(rate.price === rate.base, false);
        }
    }
    for (const entry of body.recommendations.flatMap(item => item.rates)) {
        if (entry.stillAvailable === false) continue;
        assert.equal(entry.ownerCompanyName, 'Synthetic Owner');
        assert.equal(entry.carrier, 'MSC');
        assert.equal(entry.bookable, true);
        assert.equal(entry.maxSlotsAllowed, null);
    }
    const sessionRead = await call(app.baseUrl, session, 'GET', '/api/swarm-runs/r188-rates');
    assert.equal(sessionRead.json.run.mode, 'recommend');
    assert.equal(Object.hasOwn(sessionRead.json.run, 'recommendations'), false);

    const keptChoice = insertLaneRates(app.db, { destination: 'KEPT', bases: [2500] });
    insertLaneRates(app.db, { destination: 'DROPPED', bases: [2600] });
    insertRun(app.db, {
        id: 'r188-failed', swarmId: 'r188-swarm', companyId: BUYER, userId: actors.creator.id,
        status: 'completed', snapshot: {
            name: 'Failed redirect', instructions: '', mode: 'recommend',
            lanes: [snapshotLane(1, 'normal', 'KEPT', sailing)]
        }
    });
    insertSearch(app.db, {
        id: 'r188-kept', runId: 'r188-failed', position: 1, destination: 'KEPT', sailingDate: sailing,
        rateId: keptChoice[0].id, price: keptChoice[0].price, report: 'First choice'
    });
    insertSearch(app.db, {
        id: 'r188-dropped', runId: 'r188-failed', position: 1, attempt: 2, status: 'failed',
        destination: 'DROPPED', sailingDate: utcDay(12), rateId: null, price: null, report: 'Redirect failed'
    });
    const failed = await rpc('get_swarm_run', { runId: 'r188-failed' });
    assert.equal(failed.recommendations[0].destinationPort, 'KEPT');
    assert.equal(failed.recommendations[0].sailingDate, sailing);
    assert.equal(failed.recommendations[0].agentChoice, keptChoice[0].id);
    assert.equal(failed.recommendations[0].rates.some(item => item.rateId.startsWith('r188-DROPPED')), false);
    assert.equal(failed.recommendations[0].rates[0].recommended, true);
    assert.equal(failed.recommendations[0].rates[0].reason, 'First choice');
});

it('reads a run stored without mode as auto_book and sets final from the ending state', async () => {
    insertRun(app.db, {
        id: 'r188-legacy', swarmId: 'r188-swarm', companyId: BUYER, userId: actors.creator.id,
        status: 'completed', snapshot: { name: 'Legacy', instructions: '', lanes: [] }
    });
    const legacy = await rpc('get_swarm_run', { runId: 'r188-legacy' });
    assert.equal(legacy.mode, 'auto_book');
    for (const key of ['recommendations', 'noRate', 'ratesReadAt', 'final', 'nextStep']) {
        assert.equal(Object.hasOwn(legacy, key), false, key);
    }
    const sessionRead = await call(app.baseUrl, session, 'GET', '/api/swarm-runs/r188-legacy');
    assert.equal(sessionRead.json.run.mode, 'auto_book');

    insertRun(app.db, {
        id: 'r188-final', swarmId: 'r188-swarm', companyId: BUYER, userId: actors.creator.id,
        status: 'completed', snapshot: {
            name: 'Final', instructions: '', mode: 'recommend', lanes: [snapshotLane(1, 'normal', 'NONE', utcDay(2))]
        }
    });
    for (const status of ['running', 'completed', 'failed', 'cancelled', 'interrupted']) {
        app.db.prepare('UPDATE swarm_runs SET status = ? WHERE id = ?').run(status, 'r188-final');
        const body = await rpc('get_swarm_run', { runId: 'r188-final' });
        assert.equal(body.final, status !== 'running', status);
        assert.equal(body.mode, 'recommend');
    }
});
