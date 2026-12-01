'use strict';

const { dates } = require('./helpers/r1-82');

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const { startApp } = require('./helpers/app');
const { ADMIN_KEY, ROUTE, company, rate, sailing, admin } = require('./helpers/r1-80');

const ACTOR = 'system:auto-pull-forward';
const MS_PER_DAY = 86_400_000;
const DATE = '2026-12-01T01:23:00.000Z';

process.env.RATE_NINJA_ADMIN_API_KEY = ADMIN_KEY;
process.env.RATE_NINJA_API_KEY = 'r1-80-synthetic-public-key';

let app;
let db;
let owner;
let autoPullForward;
let autoPullForwardPrices;
let windowForAnchor;

before(async () => {
    app = await startApp();
    db = app.db;
    owner = app.company.id;
    ({ autoPullForward, autoPullForwardPrices, windowForAnchor } = require('../lib/auto-pull-forward'));
});

beforeEach(() => {
    db.exec('DELETE FROM data_operation_items; DELETE FROM data_operations; DELETE FROM rates; DELETE FROM sailings; DELETE FROM audit_events');
    db.prepare('DELETE FROM companies WHERE id <> ?').run(owner);
});

after(() => app?.close());

function clock(value = DATE) {
    return () => new Date(value);
}

function run(value = DATE, commit = true) {
    return autoPullForward({ clock: clock(value), commit });
}

function snapshot() {
    return ['rates', 'sailings', 'data_operations', 'data_operation_items', 'audit_events']
        .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row })));
}

function live(dataset, ownerId = owner) {
    return db.prepare(`SELECT * FROM ${dataset} WHERE owner_company_id = ? AND deleted_at IS NULL ORDER BY id`)
        .all(ownerId).map(row => ({ ...row }));
}

function withoutIdAndVersion({ id, row_version, ...fields }) {
    return fields;
}

function dateString(time) {
    return new Date(time).toISOString().slice(0, 10);
}

function seedWeek(ownerId = owner) {
    const start = Date.parse('2026-12-06');
    for (let day = 0; day < 7; day += 1) {
        const departure = dateString(start + day * MS_PER_DAY);
        const arrival = dateString(start + (day + 3) * MS_PER_DAY);
        const time = String(day + 10).padStart(2, '0');
        sailing(db, ownerId, `ship-${day}`, `${departure}T${time}:42:01.125Z`, `${arrival} ${time}:15:01`);
    }
}

function verifyCopies(result) {
    const firstTime = Date.parse(result.fillRange.start);
    const endTime = Date.parse(result.fillRange.end);
    const rows = live('sailings');
    const start = Date.parse('2026-12-06');
    assert.equal(result.sailings.copied, (endTime - firstTime) / MS_PER_DAY + 1);
    for (let time = firstTime; time <= endTime; time += MS_PER_DAY) {
        const day = new Date(time).getUTCDay();
        const date = dateString(time);
        const matching = rows.filter(row => row.departure.startsWith(date));
        assert.equal(matching.length, 1, date);
        const [copy] = matching;
        const shift = (time - (start + day * MS_PER_DAY)) / MS_PER_DAY;
        assert.ok(shift > 0);
        assert.equal(shift % 7, 0);
        assert.equal(copy.voyage, `ship-${day}`, date);
        assert.equal(copy.departure, `${date}T${day + 10}:42:01.125Z`);
        assert.equal(copy.arrival, `${dateString(time + 3 * MS_PER_DAY)} ${day + 10}:15:01`);
        assert.equal(copy.row_version, 1);
    }
}

test('chooses the modal lane expiration; a lane votes once and the later date wins ties', () => {
    for (let index = 0; index < 8; index += 1) {
        rate(db, owner, `same-lane-${index}`, { expiration: '2026-12-20' });
    }
    rate(db, owner, 'same-lane-older', { expiration: '2026-12-01' });
    rate(db, owner, 'lane-b', { destination: 'B' });
    rate(db, owner, 'lane-c', { destination: 'C' });
    rate(db, owner, 'removed', { expiration: '2027-02-12', deletedAt: '2026-11-23' });
    rate(db, owner, 'no-date', { destination: 'E', expiration: null });
    rate(db, owner, 'invalid-date', { destination: 'F', expiration: '2026-12-99' });
    assert.equal(run(DATE, false).owners[0].anchorDate, '2026-12-14');
    rate(db, owner, 'tied-lane', { destination: 'D', expiration: '2026-12-20' });
    const [tie] = run(DATE, false).owners;
    assert.equal(tie.anchorDate, '2026-12-20');
    assert.equal(tie.rates.copied, 11);
});

test('calculates month windows in UTC across year boundaries and short months', () => {
    const cases = [
        ['2026-12-14', '2026-12-15', '2027-01-14'],
        ['2027-01-14', '2027-01-15', '2027-02-14'],
        ['2027-01-28', '2027-01-29', '2027-02-27'],
        ['2027-01-30', '2027-01-31', '2027-02-27'],
        ['2027-01-31', '2027-02-01', '2027-02-28'],
        ['2026-12-28', '2026-12-29', '2027-01-28'],
        ['2026-12-30', '2026-12-31', '2027-01-30'],
        ['2026-12-31', '2027-01-01', '2027-01-31'],
        ['2028-01-30', '2028-01-31', '2028-02-28']
    ];
    for (const [anchor, start, end] of cases) {
        assert.deepEqual(windowForAnchor(anchor, '2026-12-01'), { start, end }, anchor);
    }
    assert.deepEqual(windowForAnchor('2026-08-14', '2026-12-01'), { start: '2026-12-01', end: '2026-12-31' });
});

test('requires the admin key, refuses POST options, and previews the exact changes without writing', async t => {
    const headers = { 'content-type': 'application/json' };
    for (const method of ['GET', 'POST']) {
        const session = await app.request(ROUTE, { method });
        assert.equal(session.status, 401);
        const demo = await app.request(ROUTE, { method, cookie: false, headers: { 'X-API-Key': process.env.RATE_NINJA_API_KEY } });
        assert.equal(demo.status, 401);
    }
    t.mock.timers.enable({ apis: ['Date'], now: new Date(DATE) });
    rate(db, owner, 'keep', { effective: '2026-12-13', expiration: '2026-12-13' });
    rate(db, owner, 'source-zero', { slots: 0 });
    rate(db, owner, 'source-null', { slots: null });
    rate(db, owner, 'source-positive');
    rate(db, owner, 'replace-rate', { destination: 'D', effective: '2026-12-15', expiration: null });
    seedWeek();
    sailing(db, owner, 'replace-sailing', '2026-12-15', '2026-12-18');
    const other = company(db, 'customer', 'Freight Forwarder/Customer');
    rate(db, other, 'other-rate');
    const before = snapshot();
    for (const options of [{ body: '{"force":true}', headers }, { body: '[]', headers }, { query: '?force' }]) {
        assert.deepEqual(await admin(app, 'POST', options), { status: 400, body: { error: 'invalid_request' } });
    }
    const preview = await admin(app);
    assert.equal(preview.status, 200);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(preview.body, {
        today: '2026-12-01',
        owners: [{
            ownerId: owner, status: 'planned', anchorDate: '2026-12-14',
            window: { start: '2026-12-15', end: '2027-01-14' },
            fillRange: { start: '2026-12-13', end: '2027-01-14' },
            rates: { copied: 3, replaced: 1 },
            sailings: { copied: 33, replaced: 1, gapDaysFilled: 0, emptyDays: dates('2026-12-01', '2026-12-05') },
            benchmarks: { lanesPriced: 0, lanesKept: { none: 1, tooOld: 0 }, oldestAsOf: null }
        }]
    });
    const committed = await admin(app, 'POST', { body: '{}', headers });
    assert.equal(committed.status, 200);
    const [result] = committed.body.owners;
    assert.equal(result.status, 'completed');
    for (const [field, value] of Object.entries(preview.body.owners[0])) {
        if (field === 'rates' || field === 'sailings') {
            const { operationId, ...counts } = result[field];
            assert.match(operationId, /^[\da-f-]{36}$/);
            assert.deepEqual(counts, value);
        } else if (field !== 'status') {
            assert.deepEqual(result[field], value);
        }
    }
    assert.notEqual(result.rates.operationId, result.sailings.operationId);
    const rates = live('rates');
    const priorRates = before[0].filter(row => row.owner_company_id === owner);
    const stillLive = rates.filter(row => priorRates.some(prior => prior.id === row.id));
    assert.deepEqual(stillLive, priorRates.filter(row => row.id !== 'replace-rate').sort((a, b) => a.id.localeCompare(b.id)));
    const rateCopies = rates.filter(row => row.rate_effective_date === '2026-12-15');
    assert.equal(rateCopies.length, 3);
    for (const copy of rateCopies) {
        const source = priorRates.find(row => row.contract_number === copy.contract_number);
        assert.deepEqual(withoutIdAndVersion(copy), {
            ...withoutIdAndVersion(source),
            rate_effective_date: '2026-12-15',
            rate_expiration_date: '2027-01-14'
        });
        assert.equal(copy.row_version, 1);
    }
    assert.deepEqual(autoPullForwardPrices(rateCopies[0]), { rate_20d: 0, rate_40d: null, rate_40hc: 321.25 });
    verifyCopies(result);
    for (const [dataset, id] of [['rates', 'replace-rate'], ['sailings', 'replace-sailing']]) {
        const row = db.prepare(`SELECT * FROM ${dataset} WHERE id = ?`).get(id);
        assert.equal(row.deleted_at, DATE);
        assert.equal(row.row_version, 2);
        assert.equal(row.deleted_operation_id, result[dataset].operationId);
    }
    const audit = db.prepare('SELECT actor_user_id, detail FROM audit_events WHERE event_type = ?').get('admin_auto_pull_forward');
    assert.equal(audit.actor_user_id, ACTOR);
    assert.deepEqual(JSON.parse(audit.detail), {
        ownerId: owner, anchorDate: '2026-12-14',
        windowStart: '2026-12-15', windowEnd: '2027-01-14',
        fillStart: '2026-12-13', fillEnd: '2027-01-14',
        ratesCopied: 3, ratesReplaced: 1, sailingsCopied: 33, sailingsReplaced: 1
    });

    const history = await app.request('/api/admin/data/operations');
    assert.equal(history.status, 200);
    const { operations } = await history.json();
    assert.equal(operations.length, 2);
    for (const operation of operations) {
        assert.equal(operation.type, 'pull-forward');
        assert.equal(operation.actor.id, ACTOR);
        assert.equal(operation.actor.displayName, 'Automatic pull-forward');
        const undo = await app.request(`/api/admin/data/operations/${operation.id}/undo`, {
            method: 'POST', headers, body: JSON.stringify({ submissionId: `undo-${operation.dataset}` })
        });
        assert.equal(undo.status, 200, await undo.text());
    }
    for (const [index, dataset, restoredId] of [[0, 'rates', 'replace-rate'], [1, 'sailings', 'replace-sailing']]) {
        const expected = before[index].filter(row => row.owner_company_id === owner)
            .map(row => row.id === restoredId ? { ...row, row_version: row.row_version + 2 } : row)
            .sort((a, b) => a.id.localeCompare(b.id));
        assert.deepEqual(live(dataset), expected);
        const undoneCopies = db.prepare(`SELECT row_version FROM ${dataset} WHERE deleted_at IS NOT NULL`).all();
        assert.equal(undoneCopies.length, result[dataset].copied);
        assert.ok(undoneCopies.every(row => row.row_version === 2));
    }
});

test('retains weekday, departure time, arrival offset and one rate per line as six scheduled runs advance', () => {
    rate(db, owner, 'line-1');
    rate(db, owner, 'line-2');
    seedWeek();
    sailing(db, owner, 'deleted-late', '2026-12-14T15:00:00Z', '2026-12-18', { deletedAt: DATE });
    const schedule = [
        ['2026-12-01', '2026-12-15', '2027-01-14'],
        ['2026-12-15', '2027-01-15', '2027-02-14'],
        ['2027-01-01', '2027-02-15', '2027-03-14'],
        ['2027-01-15', '2027-03-15', '2027-04-14'],
        ['2027-02-01', '2027-04-15', '2027-05-14', 'beyond_limit'],
        ['2027-02-15', '2027-04-15', '2027-05-14']
    ];
    for (const [day, start, end, reason] of schedule) {
        const before = snapshot();
        const [result] = run(`${day}T01:23:00Z`).owners;
        assert.deepEqual(result.window, { start, end });
        if (reason) {
            assert.equal(result.reason, reason);
            assert.deepEqual(snapshot(), before);
            continue;
        }
        assert.equal(result.status, 'completed');
        assert.equal(result.fillRange.start, day === '2026-12-01' ? '2026-12-13' : start);
        verifyCopies(result);
        const rates = live('rates').filter(row => row.rate_effective_date === start && row.rate_expiration_date === end);
        assert.deepEqual(rates.map(row => row.contract_number).sort(), ['line-1', 'line-2']);
    }
    const windows = live('rates').filter(row => row.contract_number === 'line-1')
        .sort((a, b) => a.rate_effective_date.localeCompare(b.rate_effective_date));
    for (let index = 1; index < windows.length; index += 1) {
        assert.equal(Date.parse(windows[index].rate_effective_date) - Date.parse(windows[index - 1].rate_expiration_date), MS_PER_DAY);
    }
});

test('serializes duplicate POSTs and builds again at the 24-hour boundary', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(DATE) });
    rate(db, owner, 'line');
    const replies = await Promise.all([admin(app, 'POST'), admin(app, 'POST')]);
    assert.ok(replies.every(reply => reply.status === 200));
    assert.deepEqual(replies.map(reply => reply.body.owners[0].status).sort(), ['completed', 'skipped']);
    assert.equal(replies.find(reply => reply.body.owners[0].status === 'skipped').body.owners[0].reason, 'recent_run');
    const afterFirst = snapshot();
    const next = Date.parse(DATE) + MS_PER_DAY;
    t.mock.timers.setTime(next - 1);
    assert.equal((await admin(app, 'POST')).body.owners[0].reason, 'recent_run');
    assert.deepEqual(snapshot(), afterFirst);
    t.mock.timers.setTime(next);
    const [result] = (await admin(app, 'POST')).body.owners;
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.window, { start: '2027-01-15', end: '2027-02-14' });
});

test('fills a stale sailing gap starting today and keeps past departures live', () => {
    rate(db, owner, 'stale', { expiration: '2026-11-19' });
    sailing(db, owner, 'past-sailing', '2026-11-25T15:00:00Z', '2026-11-28');
    const [result] = run().owners;
    assert.deepEqual(result.window, { start: '2026-12-01', end: '2026-12-31' });
    assert.deepEqual(result.fillRange, result.window);
    assert.equal(result.sailings.copied, 5);
    assert.equal(live('sailings').filter(row => row.departure < '2026-12-01').length, 1);
});

test('rolls back one owner after its rate writes and commits another owner with its own anchor', () => {
    rate(db, owner, 'ok-rate', { expiration: '2026-12-10' });
    const failingOwner = company(db, 'failing-owner');
    rate(db, failingOwner, 'failed-rate');
    rate(db, failingOwner, 'failed-target', { effective: '2026-12-15', expiration: null });
    sailing(db, failingOwner, 'failing-ship', '2026-12-12T15:00:00Z', '2026-12-16');
    sailing(db, failingOwner, 'failing-target-ship', '2026-12-16', '2026-12-20');
    const emptyOwner = company(db, 'empty-owner');
    rate(db, emptyOwner, 'undated-rate', { expiration: null });
    const beforeRates = live('rates', failingOwner);
    const beforeSailings = live('sailings', failingOwner);
    db.exec(`
        CREATE TRIGGER r180_test_failure BEFORE INSERT ON sailings
        WHEN NEW.owner_company_id = 'failing-owner'
        BEGIN
            SELECT RAISE(ABORT, 'Synthetic failure');
        END;
    `);
    try {
        const plans = run(DATE, false).owners;
        assert.equal(plans.find(row => row.ownerId === failingOwner).anchorDate, '2026-12-14');
        const results = run().owners;
        assert.deepEqual(results.find(row => row.ownerId === failingOwner), {
            ownerId: failingOwner, status: 'failed', reason: 'owner_failed'
        });
        assert.deepEqual(results.find(row => row.ownerId === emptyOwner), {
            ownerId: emptyOwner, status: 'skipped', reason: 'no_rates'
        });
        const success = results.find(row => row.ownerId === owner);
        assert.equal(success.anchorDate, '2026-12-10');
        assert.equal(success.status, 'completed');
        assert.equal(success.fillRange, null);
        assert.deepEqual(success.sailings, {
            copied: 0, replaced: 0, reason: 'no_sailings', gapDaysFilled: 0,
            emptyDays: dates('2026-12-01', '2027-01-10')
        });
        assert.deepEqual(live('rates', failingOwner), beforeRates);
        assert.deepEqual(live('sailings', failingOwner), beforeSailings);
        const operations = db.prepare('SELECT owner_company_id, dataset, actor_user_id FROM data_operations ORDER BY dataset').all();
        assert.deepEqual(operations.map(row => ({ ...row })), [
            { owner_company_id: owner, dataset: 'rates', actor_user_id: ACTOR }
        ]);
        assert.equal(db.prepare('SELECT COUNT(*) AS total FROM audit_events').get().total, 1);
        assert.equal(db.prepare('SELECT COUNT(*) AS total FROM data_operation_items').get().total, 1);
    } finally {
        db.exec('DROP TRIGGER r180_test_failure');
    }
});

test('records and undoes just the rates operation when there are no source sailings', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(DATE) });
    rate(db, owner, 'only-rate');
    sailing(db, owner, 'future-sailing', '2026-12-21', '2026-12-24');
    const rates = live('rates');
    const sailings = live('sailings');
    const [result] = (await admin(app, 'POST')).body.owners;
    assert.equal(result.status, 'completed');
    assert.equal(result.fillRange, null);
    assert.deepEqual(result.sailings, {
        copied: 0, replaced: 0, reason: 'no_sailings', gapDaysFilled: 0,
        emptyDays: dates('2026-12-01', '2027-01-14').filter(day => day !== '2026-12-21')
    });
    const operations = db.prepare('SELECT id, dataset FROM data_operations').all().map(row => ({ ...row }));
    assert.deepEqual(operations, [{ id: result.rates.operationId, dataset: 'rates' }]);
    const undo = await app.request(`/api/admin/data/operations/${result.rates.operationId}/undo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submissionId: 'undo-no-sailings' })
    });
    assert.equal(undo.status, 200, await undo.text());
    assert.deepEqual(live('rates'), rates);
    assert.deepEqual(live('sailings'), sailings);
});
