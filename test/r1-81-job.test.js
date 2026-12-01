'use strict';

const { dates } = require('./helpers/r1-82');

process.env.RATE_NINJA_ADMIN_API_KEY = 'r1-81-synthetic-admin-key-000000000000';
process.env.RATE_NINJA_API_KEY = 'r1-81-synthetic-public-key-00000000000000';
process.env.SESSION_SECRET = 'r181-test-session-secret-value-which-is-long';
process.env.OAUTH_SIGNING_SECRET = 'r181-test-oauth-signing-secret-value-long';

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const { resetAdminApiWindowForTests } = require('../lib/admin-api-key');
const { startApp } = require('./helpers/app');
const { ADMIN_KEY, ROUTE, company, rate, benchmark, benchmarkRow, admin } = require('./helpers/r1-81');

const DATE = '2026-12-01T01:23:00.000Z';
const MS_PER_DAY = 86_400_000;

let app;
let db;
let owner;
let autoPullForward;
let autoPullForwardPrices;

before(async () => {
    app = await startApp();
    db = app.db;
    owner = app.company.id;
    ({ autoPullForward, autoPullForwardPrices } = require('../lib/auto-pull-forward'));
});

beforeEach(() => {
    resetAdminApiWindowForTests();
    db.exec('DELETE FROM data_operation_items; DELETE FROM data_operations; DELETE FROM rates; DELETE FROM sailings; DELETE FROM audit_events; DELETE FROM rate_benchmarks');
    db.prepare('DELETE FROM companies WHERE id <> ?').run(owner);
});

after(() => app?.close());

function run(value = DATE, commit = true) {
    return autoPullForward({ clock: () => new Date(value), commit });
}

function live(ownerId = owner) {
    return db.prepare(`
        SELECT * FROM rates WHERE owner_company_id = ? AND deleted_at IS NULL ORDER BY contract_number, rate_effective_date
    `).all(ownerId);
}

function copies(effective, ownerId = owner) {
    return live(ownerId).filter(row => row.rate_effective_date === effective);
}

test('replaces named lanes, keeps the rest, and refuses every invalid row with nothing written', async () => {
    const kept = await admin(app, 'PUT', { rows: [benchmarkRow({ originPort: 'Kept Port', destinationPort: 'Kept Dest', rate20d: 11, rate40d: null, rate40hc: null })] });
    assert.equal(kept.status, 200);
    assert.deepEqual(kept.body, { rowCount: 1 });

    const replaced = await admin(app, 'PUT', { rows: [
        benchmarkRow({ originPort: 'port example', destinationPort: 'PORT SAMPLE', rate20d: 111.5, rate40d: null, rate40hc: 333, source: '' }),
        benchmarkRow({ originPort: 'Zebra Port', destinationPort: 'Yard', rate20d: null, rate40d: 222, rate40hc: null })
    ] });
    assert.equal(replaced.status, 200);
    const listed = await admin(app);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.rows.map(row => [row.originPort, row.destinationPort, row.rate20d, row.rate40d, row.rate40hc, row.source]), [
        ['Kept Port', 'Kept Dest', 11, null, null, 'example-fixture'],
        ['port example', 'PORT SAMPLE', 111.5, null, 333, ''],
        ['Zebra Port', 'Yard', null, 222, null, 'example-fixture']
    ]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM rate_benchmarks WHERE lower(origin_port) = 'port example'").get().n, 1);

    const audits = db.prepare("SELECT detail FROM audit_events WHERE event_type = 'admin_rate_benchmarks_write' ORDER BY created_at").all();
    assert.deepEqual(audits.map(row => JSON.parse(row.detail)), [{ rowCount: 1 }, { rowCount: 2 }]);
    const before = db.prepare('SELECT * FROM rate_benchmarks ORDER BY id').all();
    const auditCount = () => db.prepare('SELECT count(*) AS n FROM audit_events').get().n;
    const eventsBefore = auditCount();

    const cases = [
        [{ rows: [benchmarkRow(), benchmarkRow({ originPort: 'PORT EXAMPLE' })] }, 'duplicate_lane', 2],
        [{ rows: [benchmarkRow({ rate20d: 0 })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ rate40d: -1 })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ rate40hc: 1_000_001 })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ rate20d: '111' })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ rate20d: null, rate40d: null, rate40hc: null })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ originPort: '  ' })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ destinationPort: '' })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ asOf: '2020-02-31' })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ asOf: '2099-01-01' })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow({ source: 'x'.repeat(201) })] }, 'invalid_benchmark_row', 1],
        [{ rows: [benchmarkRow(), benchmarkRow({ rate20d: 0, originPort: 'Other', destinationPort: 'Lane' })] }, 'invalid_benchmark_row', 2],
        [{ rows: Array.from({ length: 5001 }, (_, index) => benchmarkRow({ originPort: `Origin ${index}` })) }, 'too_many_rows', undefined],
        [{}, 'invalid_request', undefined],
        [{ rows: [null] }, 'invalid_benchmark_row', 1]
    ];
    for (const [body, error, row] of cases) {
        const refused = await admin(app, 'PUT', body);
        assert.equal(refused.status, 400, JSON.stringify(body));
        assert.equal(refused.body.error, error);
        assert.equal(refused.body.row, row);
        if (row) assert.match(refused.body.message, new RegExp(`Row ${row}`));
        assert.deepEqual(db.prepare('SELECT * FROM rate_benchmarks ORDER BY id').all(), before);
        assert.equal(auditCount(), eventsBefore);
    }

    const session = await app.request(ROUTE, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"rows":[]}' });
    assert.equal(session.status, 401);
    const demo = await app.request(ROUTE, { cookie: false, headers: { 'X-API-Key': process.env.RATE_NINJA_API_KEY } });
    assert.equal(demo.status, 401);
    assert.deepEqual(db.prepare('SELECT * FROM rate_benchmarks ORDER BY id').all(), before);
});

test('prices each size from the lane mean, keeps ratios, and leaves source rates unchanged', () => {
    rate(db, owner, 'low', { carrier: 'Low', rate20d: 2, rate40d: 0, rate40hc: null });
    rate(db, owner, 'high', { carrier: 'High', rate20d: 3, rate40d: 0, rate40hc: 90 });
    rate(db, owner, 'plain', { origin: 'Other Port', destination: 'Other Dest', rate20d: 10, rate40d: 20, rate40hc: 30 });
    rate(db, owner, 'aged', { origin: 'Old Port', destination: 'Old Dest', rate20d: 10, rate40d: 20, rate40hc: 30 });
    rate(db, owner, 'fresh', { origin: 'Fresh Port', destination: 'Fresh Dest', rate20d: 10, rate40d: null, rate40hc: 30 });
    benchmark(db, { rate20d: 10, rate40d: 40, rate40hc: 50, asOf: '2026-10-17' });
    benchmark(db, { origin: 'old port', destination: 'OLD DEST', asOf: '2026-10-16', rate20d: 999, rate40d: 999, rate40hc: 999 });
    benchmark(db, { origin: 'Fresh Port', destination: 'fresh dest', asOf: '2026-10-17', rate20d: 100, rate40d: 100, rate40hc: null });
    const other = company(db, 'second-owner');
    rate(db, other, 'other-low', { rate20d: 20, rate40d: 40, rate40hc: 60 });
    rate(db, other, 'other-high', { rate20d: 30, rate40d: 60, rate40hc: 90 });

    assert.equal((Date.parse('2026-12-01') - Date.parse('2026-10-17')) / MS_PER_DAY, 45);
    assert.equal((Date.parse('2026-12-01') - Date.parse('2026-10-16')) / MS_PER_DAY, 46);
    const plain = rows => rows.map(row => ({ ...row }));
    const sources = plain(db.prepare('SELECT * FROM rates ORDER BY id').all());
    const preview = run(DATE, false);
    assert.deepEqual(plain(db.prepare('SELECT * FROM rates ORDER BY id').all()), sources);
    assert.equal(db.prepare('SELECT count(*) AS n FROM data_operations').get().n, 0);
    const [planned] = run().owners.filter(row => row.ownerId === owner);
    assert.equal(planned.status, 'completed');
    assert.deepEqual(planned.benchmarks, preview.owners.find(row => row.ownerId === owner).benchmarks);
    assert.deepEqual(planned.benchmarks, {
        lanesPriced: 2,
        lanesKept: { none: 1, tooOld: 1 },
        oldestAsOf: '2026-10-17'
    });
    const detail = JSON.parse(db.prepare("SELECT detail_json FROM data_operations WHERE id = ?").get(planned.rates.operationId).detail_json);
    assert.deepEqual(detail.benchmarks, planned.benchmarks);

    const priced = copies('2026-12-15');
    const byContract = Object.fromEntries(priced.map(row => [row.contract_number, row]));
    assert.equal(byContract.low.rate_20d, 8);
    assert.equal(byContract.high.rate_20d, 12);
    assert.equal((byContract.low.rate_20d + byContract.high.rate_20d) / 2, 10);
    assert.equal(byContract.low.rate_20d / byContract.high.rate_20d, 2 / 3);
    assert.equal(byContract.low.rate_40d, 0);
    assert.equal(byContract.high.rate_40d, 0);
    assert.equal(byContract.low.rate_40hc, null);
    assert.equal(byContract.high.rate_40hc, 50);
    assert.deepEqual(autoPullForwardPrices(
        sources.find(row => row.id === 'low'),
        sources.filter(row => row.id === 'low' || row.id === 'high'),
        { rate_20d: 10, rate_40d: 40, rate_40hc: 50 }
    ), { rate_20d: 8, rate_40d: 0, rate_40hc: null });
    for (const id of ['plain', 'aged']) {
        const source = sources.find(row => row.id === id);
        const copy = byContract[id];
        assert.equal(copy.rate_20d, source.rate_20d);
        assert.equal(copy.rate_40d, source.rate_40d);
        assert.equal(copy.rate_40hc, source.rate_40hc);
    }
    const fresh = byContract.fresh;
    assert.equal(fresh.rate_20d, 100);
    assert.equal(fresh.rate_40d, null);
    assert.equal(fresh.rate_40hc, 30);
    const second = copies('2026-12-15', other);
    assert.deepEqual(second.map(row => [row.contract_number, row.rate_20d, row.rate_40d, row.rate_40hc]), [
        ['other-high', 12, 48, 60],
        ['other-low', 8, 32, 40]
    ]);
    const still = db.prepare('SELECT id, rate_20d, rate_40d, rate_40hc FROM rates WHERE rate_effective_date = ? ORDER BY id').all('2026-11-20')
        .map(row => ({ ...row }));
    assert.deepEqual(still, sources.map(row => ({
        id: row.id, rate_20d: row.rate_20d, rate_40d: row.rate_40d, rate_40hc: row.rate_40hc
    })).sort((left, right) => left.id.localeCompare(right.id)));
});

test('a second month with the same benchmark stays within one dollar and undo restores the copies', async () => {
    rate(db, owner, 'low', { rate20d: 2, rate40d: 20, rate40hc: 30 });
    rate(db, owner, 'high', { rate20d: 3, rate40d: 30, rate40hc: 90 });
    benchmark(db, { rate20d: 10, rate40d: 100, rate40hc: 240, asOf: '2026-12-01' });
    const original = live().map(row => ({ ...row }));
    const first = copies('2026-12-15');
    assert.equal(first.length, 0);
    run();
    const firstCopies = copies('2026-12-15').map(row => ({ ...row }));
    assert.deepEqual(firstCopies.map(row => [row.contract_number, row.rate_20d, row.rate_40d, row.rate_40hc]), [
        ['high', 12, 120, 360],
        ['low', 8, 80, 120]
    ]);
    const second = run('2026-12-15T01:23:00.000Z');
    assert.equal(second.owners[0].status, 'completed');
    const secondCopies = copies('2027-01-15');
    assert.equal(secondCopies.length, firstCopies.length);
    for (const copy of secondCopies) {
        const prior = firstCopies.find(row => row.contract_number === copy.contract_number);
        for (const size of ['rate_20d', 'rate_40d', 'rate_40hc']) {
            assert.ok(Math.abs(copy[size] - prior[size]) <= 1, `${copy.contract_number} ${size}`);
        }
    }
    const sources = live().filter(row => row.rate_effective_date === '2026-11-20');
    assert.deepEqual(sources.map(row => [row.id, row.rate_20d, row.rate_40d, row.rate_40hc]), original.map(row => [row.id, row.rate_20d, row.rate_40d, row.rate_40hc]));

    const operationId = db.prepare("SELECT id FROM data_operations WHERE dataset = 'rates' ORDER BY created_at DESC").get().id;
    const undo = await app.request(`/api/admin/data/operations/${operationId}/undo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ submissionId: 'undo-benchmarks' })
    });
    assert.equal(undo.status, 200, await undo.text());
    assert.equal(copies('2027-01-15').length, 0);
    assert.equal(copies('2026-12-15').length, 2);
});

test('mixed-case port names share one mean, so each spelling keeps its ratio to the benchmark', () => {
    rate(db, owner, 'lower', { origin: 'port example', destination: 'port sample', rate20d: 100, rate40d: 100, rate40hc: 100 });
    rate(db, owner, 'upper', { origin: 'Port Example', destination: 'Port Sample', rate20d: 300, rate40d: 300, rate40hc: 300 });
    benchmark(db, { origin: 'PORT EXAMPLE', destination: 'PORT SAMPLE', rate20d: 400, rate40d: 400, rate40hc: 400, asOf: '2026-12-01' });
    run();
    const priced = Object.fromEntries(copies('2026-12-15').map(row => [row.contract_number, row.rate_20d]));
    assert.deepEqual(priced, { lower: 200, upper: 600 });
    assert.equal(priced.lower / priced.upper, 100 / 300);
});

test('an empty benchmark table adds only the benchmark counts to the R1-80 result', () => {
    rate(db, owner, 'line', { rate20d: 0, rate40d: null, rate40hc: 321.25 });
    const [planned] = run(DATE, false).owners;
    const [completed] = run().owners;
    assert.deepEqual(planned.benchmarks, { lanesPriced: 0, lanesKept: { none: 1, tooOld: 0 }, oldestAsOf: null });
    assert.deepEqual(completed.benchmarks, planned.benchmarks);
    const copy = copies('2026-12-15')[0];
    assert.equal(copy.rate_20d, 0);
    assert.equal(copy.rate_40d, null);
    assert.equal(copy.rate_40hc, 321.25);
    assert.deepEqual(autoPullForwardPrices(copy), { rate_20d: 0, rate_40d: null, rate_40hc: 321.25 });
    const { benchmarks, rates, sailings, status, ...rest } = completed;
    assert.equal(status, 'completed');
    assert.deepEqual(rest, {
        ownerId: owner,
        anchorDate: '2026-12-14',
        window: { start: '2026-12-15', end: '2027-01-14' },
        fillRange: null
    });
    assert.deepEqual(rates, { copied: 1, replaced: 0, operationId: rates.operationId });
    assert.deepEqual(sailings, {
        copied: 0, replaced: 0, reason: 'no_sailings', gapDaysFilled: 0,
        emptyDays: dates('2026-12-01', '2027-01-14')
    });
});
