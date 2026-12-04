'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { before, after, it } = require('node:test');
const { startApp } = require('./helpers/app');
const { login, activate, call, utcDay, COMPANY_TYPE_CUSTOMER, COMPANY_TYPE_CONTRACT_OWNER } = require('./helpers/r1-19');
const { seedManagedAgents, BUYER, OTHER_BUYER } = require('./helpers/r1-33');
const { TOKEN_A, lane, bookingLane, swarmBody } = require('./helpers/r1-62');
const { model, finish, spawn, env, PROJECT, waitFor } = require('./helpers/r1-64');
const { CODE, startCloudBbs } = require('./helpers/r1-37');

let app, actors, session, cloud, runs, swarms, handleMcp;
const read = ['rates:read'];
const both = [...read, 'bookings:write'];
const clientId = 'r1-87-synthetic';
const header = 'Rate Type,Origin Port,Destination Port,Sailing Date,Container Type,Allow Booking,Min Price,Max Price,Slots';
const csvRow = (date = utcDay(2), container = '40HC', policy = 'no,,,') =>
    ['Port to Port', 'SHA', 'LAX', date, container, policy].join(',');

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
    cloud = await startCloudBbs();
    cloud.configureServer();
    config(BUYER, true);
    config(OTHER_BUYER, true);
});
after(async () => { await cloud?.close(); await app?.close(); });

function config(company, enabled) {
    require('../lib/swarm-settings').updateCompany(actors.systemAdmin, company, { enabled, bbsProject: PROJECT, bbsToken: TOKEN_A });
}
async function rpc(name, args = {}, scopes = both, actor = actors.creator) {
    const response = await handleMcp({
        message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rateninja_' + name, arguments: args } },
        access: { sub: actor.id, scopes, clientId, companyType: COMPANY_TYPE_CUSTOMER }
    });
    const payload = response.body.result.structuredContent;
    assert.equal(response.body.result.isError, Boolean(payload.error));
    assert.doesNotMatch(JSON.stringify(payload), /inputTokens|outputTokens|private instructions|synthetic-anthropic-key|buyer\.private|test-bbs-token/);
    return { status: response.status, ...payload };
}
function counts() {
    return ['swarms', 'swarm_runs'].map(table => app.db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
}
function fakeEngine(t) {
    const start = runs.start;
    t.mock.method(runs, 'start', (actor, swarmId) => {
        const fake = model([[spawn(1)], [finish()]]);
        return start(actor, swarmId, { env, fetchImpl: fake.fetchImpl });
    });
}
const end = id => waitFor(() => runs.get(actors.creator, id), run => run.status !== 'running');

it('preserves the exact owner discovery bytes from ad47526', async () => {
    const response = await handleMcp({ message: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        access: { companyType: COMPANY_TYPE_CONTRACT_OWNER } });
    assert.equal(createHash('sha256').update(JSON.stringify(response.body)).digest('hex'),
        '3708cf3c96585d3b9b029d9d3f511b07e58b062d52cf595d716d1728b175c716');
});

it('reports premium access and refuses all other calls before writing swarm data', async () => {
    config(BUYER, false);
    const before = counts();
    const options = await rpc('get_swarm_options');
    assert.equal(options.enabled, false);
    assert.equal(options.lanes, undefined);
    assert.match(options.message, /premium.*Kings/);
    for (const [name, args] of [['list_swarms', {}], ['start_swarm_run', {}], ['get_swarm_run', {}], ['cancel_swarm_run', { runId: 'missing' }]]) {
        assert.equal((await rpc(name, args)).error, 'swarm_not_enabled');
    }
    assert.deepEqual(counts(), before);
    config(BUYER, true);
    const enabled = await rpc('get_swarm_options');
    assert.equal(enabled.enabled, true);
    assert.ok(enabled.lanes.some(item => item.originPort === 'SHA' && item.windows.length));
    assert.equal(enabled.limits.maxCsvBytes, 100000);
    assert.equal((await rpc('get_swarm_run')).error, 'not_found');
});

it('collects format and server problems on original CSV rows and leaves session validation unchanged', async () => {
    const before = counts();
    const lanesCsv = [header, '', csvRow(undefined, 'BOX'), csvRow(utcDay(31)), csvRow(undefined, undefined, 'yes,0,,1'),
        ...Array(11).fill(csvRow(undefined, undefined, 'sometimes,,,'))].join('\n');
    const result = await rpc('start_swarm_run', { name: 'Bad', lanesCsv });
    assert.equal(result.error, 'invalid_request');
    assert.deepEqual(result.problems.map(p => p.row), Array.from({ length: 14 }, (_, i) => i + 3));
    assert.match(result.problems[0].message, /Select 20D, 40D or 40HC/);
    assert.match(result.problems[1].message, /rate window/);
    assert.match(result.problems[2].message, /maximum prices/);
    assert.equal(result.problems[3].message, 'Allow Booking must be yes or no.');
    const typed = swarmBody({ lanes: [lane({ containerType: 'BOX' }), lane({ sailingDate: utcDay(31) })] });
    assert.deepEqual((await rpc('start_swarm_run', typed)).problems.map(p => p.row), [1, 2]);
    const sessionError = await call(app.baseUrl, session, 'POST', '/api/swarms', typed);
    assert.equal(sessionError.status, 400);
    assert.deepEqual(sessionError.json, { error: 'Row 1: Select 20D, 40D or 40HC as the container type.', position: 1 });
    assert.deepEqual(counts(), before);
});

it('rejects ambiguous inputs, incorrect types and files beyond both limits', async () => {
    const before = counts();
    for (const args of [{}, { swarmId: 'id', instructions: '' }, { lanes: [], lanesCsv: '' }, { lanes: {} },
        { lanes: [null] }, { lanes: [lane({ allowBookingRequest: 1 })] }, { lanes: [lane()], totalSpendCap: '1' },
        { lanesCsv: 'é'.repeat(50001) }, { lanesCsv: [header, ...Array(26).fill(csvRow())].join('\n') }]) {
        assert.equal((await rpc('start_swarm_run', args)).error, 'invalid_request');
    }
    assert.deepEqual(counts(), before);
});

it('requires booking scope and code before save or start for new and saved swarms', async () => {
    const body = swarmBody({ lanes: [bookingLane()], totalSpendCap: 500, totalSlotsCap: 2 });
    const saved = swarms.create(actors.creator, body);
    const before = counts();
    for (const args of [body, { swarmId: saved.id }]) {
        assert.equal((await rpc('start_swarm_run', { ...args, bookingCode: CODE }, read)).error, 'insufficient_scope');
        const invalid = await rpc('start_swarm_run', { ...args, bookingCode: 'wrong' });
        assert.equal(invalid.status, 403);
        assert.equal(invalid.error, 'invalid_booking_code');
    }
    assert.deepEqual(counts(), before);
});

it('saves equivalent CSV, typed and session swarms, including numeric booking cells', async t => {
    fakeEngine(t);
    for (const booking of [false, true]) {
        const policy = booking ? 'yes,0,2500,1' : 'no,,,';
        const typedLane = booking ? bookingLane({ priceMax: 2500, bookingSlots: 1, acceptMaxSlots: false }) : lane();
        typedLane.allowAlternativeRoutes = false;
        const body = swarmBody({ instructions: 'private instructions', lanes: [typedLane],
            totalSpendCap: booking ? 2500 : null, totalSlotsCap: booking ? 1 : null });
        const sessionSave = await call(app.baseUrl, session, 'POST', '/api/swarms', body);
        assert.equal(sessionSave.status, 201);
        const { lanes, ...definition } = body;
        const typed = { ...typedLane };
        delete typed.allowAlternativeRoutes;
        delete typed.acceptMaxSlots;
        if (!booking) delete typed.allowBookingRequest;
        const inputs = [{ ...definition, lanesCsv: header + '\n' + csvRow(undefined, undefined, policy) },
            { ...definition, lanes: [typed] }];
        for (const input of inputs) {
            const result = await rpc('start_swarm_run', { ...input, bookingCode: booking ? CODE : 'ignored' }, booking ? both : read);
            assert.equal(result.run?.status, 'running', JSON.stringify(result));
            const saved = swarms.get(actors.creator, result.swarmId);
            const normalize = ({ id, createdAt, updatedAt, lanes, ...rest }) =>
                ({ ...rest, lanes: lanes.map(({ id, ...lane }) => lane) });
            assert.deepEqual(normalize(saved), normalize(sessionSave.json.swarm));
            await end(result.run.id);
        }
    }
});

it('returns ids on start conflict, retries without a second save, scopes company ids and audits cancellation', async t => {
    fakeEngine(t);
    const first = await rpc('start_swarm_run', swarmBody(), read);
    const conflict = await rpc('start_swarm_run', swarmBody(), read);
    assert.equal(conflict.error, 'run_active');
    assert.equal(conflict.runId, first.run.id);
    assert.ok(conflict.swarmId);
    const before = counts();
    for (const [name, args] of [['get_swarm_run', { runId: first.run.id }], ['cancel_swarm_run', { runId: first.run.id }],
        ['start_swarm_run', { swarmId: first.swarmId }]]) {
        assert.equal((await rpc(name, args, both, actors.otherBuyer)).error, 'not_found');
    }
    assert.equal((await rpc('cancel_swarm_run', { runId: first.run.id }, read)).error, 'insufficient_scope');
    assert.equal((await rpc('cancel_swarm_run', { runId: first.run.id })).cancelRequested, true);
    await end(first.run.id);
    const retry = await rpc('start_swarm_run', { swarmId: conflict.swarmId }, read);
    assert.equal(retry.swarmId, conflict.swarmId);
    await end(retry.run.id);
    assert.deepEqual(counts(), [before[0], before[1] + 1]);
    assert.equal((await rpc('get_swarm_run')).id, retry.run.id);
    await rpc('list_swarms');
    const audits = app.db.prepare('SELECT event_type, detail FROM audit_events WHERE client_id = ?').all(clientId);
    for (const row of audits) assert.equal(JSON.parse(row.detail).channel, 'mcp');
    for (const name of ['start_swarm_run', 'cancel_swarm_run']) {
        assert.equal(audits.filter(row => row.event_type === 'rateninja_' + name && JSON.parse(row.detail).runId === first.run.id).length, 1);
    }
});

it('matches the page functions mid-search, mid-booking, refused, failed and cancelled', async () => {
    const view = await import('../public/js/swarm/run-csv.js');
    const saved = swarms.create(actors.creator, swarmBody({ lanes: [bookingLane(), lane()], totalSpendCap: 2000, totalSlotsCap: 2 }));
    for (const phase of ['search', 'booking', 'completed', 'failed', 'cancelled']) {
        const id = 'fixture-' + phase;
        const status = ['search', 'booking'].includes(phase) ? 'running' : phase;
        app.db.prepare(`INSERT INTO swarm_runs (id, swarm_id, company_id, started_by_user_id, status, snapshot, started_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, saved.id, BUYER, actors.creator.id, status, JSON.stringify(saved), new Date().toISOString());
        const insert = app.db.prepare(`INSERT INTO swarm_run_agents (id, run_id, role, lane_position, attempt, status, report, rate_id, price, started_at)
            VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, CURRENT_TIMESTAMP)`);
        insert.run(id + '-s', id, 'search', phase === 'search' ? 'running' : 'completed', 'Search report', 'managed-rate-1', 2033);
        if (phase === 'booking') insert.run(id + '-b', id, 'booking', 'running', 'Booking report', null, null);
        if (phase === 'completed') {
            app.db.prepare(`INSERT INTO swarm_run_events (id, run_id, kind, lane_position, reason, created_at)
                VALUES (?, ?, 'booking_refused', 1, 'spend_cap', ?)`).run(id + '-r', id, new Date().toISOString());
        }
        const expected = runs.get(actors.creator, id);
        const actual = await rpc('get_swarm_run', { runId: id });
        assert.deepEqual(actual.steps, view.runSteps(expected));
        assert.deepEqual(actual.progress, view.laneProgress(expected));
        assert.equal(actual.barText, view.runSteps(expected).bar.label);
        assert.equal(actual.pollAfterSeconds, status === 'running' ? 10 : null);
        assert.deepEqual(actual.laneResults, expected.lanes.map(lane => {
            const search = view.latestAgent(expected.agents, lane.position, 'search');
            const booking = view.latestAgent(expected.agents, lane.position, 'booking');
            const refusal = expected.refusedBookings.find(r => r.lanePosition === lane.position);
            return { ...lane, search: view.searchLabel(search, status), booking: refusal
                ? 'Not booked: ' + view.refusalWords(refusal.reason) : view.bookingLabel(lane, booking).text,
                price: search?.price ?? null, slots: booking?.slots ?? null, rateId: search?.rateId ?? null,
                bookingRequestId: booking?.bookingRequestId ?? null, result: view.resultText(search, booking) };
        }));
        if (status === 'running') app.db.prepare("UPDATE swarm_runs SET status = 'completed' WHERE id = ?").run(id);
    }
});
