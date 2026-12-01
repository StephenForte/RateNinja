'use strict';

const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const { startApp } = require('./helpers/app');
const { ADMIN_KEY, rate, sailing, admin, company } = require('./helpers/r1-80');
const { dates, seedDepartures } = require('./helpers/r1-82');

process.env.RATE_NINJA_ADMIN_API_KEY = ADMIN_KEY;
let app, db, owner;

before(async () => {
    app = await startApp();
    db = app.db;
    owner = app.company.id;
});
after(() => app?.close());
beforeEach(() => {
    db.exec('DELETE FROM data_operation_items; DELETE FROM data_operations; DELETE FROM sailings; DELETE FROM rates');
    rate(db, owner, 'test-line');
});

function live() {
    return db.prepare('SELECT * FROM sailings WHERE owner_company_id = ? AND deleted_at IS NULL ORDER BY id').all(owner).map(row => ({ ...row }));
}

function productionFixture() {
    seedDepartures(db, owner);
    sailing(db, owner, 'replace', '2026-12-22', '2026-12-25');
}

test('preview, commit and Undo include Thursday gaps in one operation and preserve occupied days', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T01:23Z') });
    productionFixture();
    const prior = live();
    const writes = () => db.prepare('SELECT total_changes() AS writes').get().writes;
    const before = writes();
    const preview = await admin(app);
    assert.equal(writes(), before);
    const expected = { gapDaysFilled: 1, emptyDays: ['2026-12-01', '2026-12-02', '2026-12-04'], copied: 40, replaced: 1 };
    assert.deepEqual(preview.body.owners[0].sailings, expected);
    const result = (await admin(app, 'POST')).body.owners[0];
    const { operationId, ...summary } = result.sailings;
    assert.deepEqual(summary, expected);
    const rows = live();
    const originals = prior.filter(row => row.id !== 'replace');
    const occupiedDates = new Set(originals.map(row => row.departure.slice(0, 10)));
    assert.deepEqual(rows.filter(row => occupiedDates.has(row.departure.slice(0, 10))), originals);
    const sources = ['06', '07', '08', '09', '03', '11', '12'];
    for (const date of ['2026-12-10', ...dates('2026-12-13', '2027-01-14')]) {
        const source = sources[new Date(date).getUTCDay()];
        const voyages = rows.filter(row => row.departure.startsWith(date));
        const hours = source === '03' ? ['07', '19'] : ['13'];
        assert.deepEqual(voyages.map(row => row.voyage).sort(), hours.map(hour => `voyage-${source}-${hour}`), date);
        for (const row of voyages) {
            const hour = row.voyage.slice(-2);
            assert.equal(row.departure, `${date}T${hour}:25:01.125Z`);
            const arrival = new Date(Date.parse(date) + 2 * 86_400_000).toISOString().slice(0, 10);
            assert.equal(row.arrival, `${arrival} ${hour}:05:59`);
            assert.equal(row.row_version, 1);
        }
    }
    const undo = await app.request(`/api/admin/data/operations/${operationId}/undo`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ submissionId: 'undo-r182' })
    });
    assert.equal(undo.status, 200, await undo.text());
    assert.deepEqual(live(), prior.map(row => row.id === 'replace' ? { ...row, row_version: row.row_version + 2 } : row));
});

test('runs after 24 hours and on the next scheduled date preserve every previous live row', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T01:23Z') });
    productionFixture();
    for (const day of ['01', '02', '15']) {
        t.mock.timers.setTime(Date.parse(`2026-12-${day}T01:23Z`));
        const prior = live();
        const result = (await admin(app, 'POST')).body.owners[0];
        assert.equal(result.status, 'completed');
        if (day === '01') continue;
        assert.equal(result.sailings.gapDaysFilled, 0);
        assert.equal(result.sailings.replaced, 0);
        assert.deepEqual(live().filter(row => row.departure.slice(0, 10) < result.fillRange.start), prior);
    }
});

test('56-day sources chain beyond their original horizon and Friday holes use only eligible live owner rows', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T01:23Z') });
    sailing(db, owner, 'at-limit', '2026-10-06', '2026-10-07'); // Tuesday, 56 days before today.
    sailing(db, owner, '57-back', '2026-10-08', '2026-10-09'); // Thursday, 57 days before Friday 4th.
    sailing(db, owner, '63-back', '2026-10-02', '2026-10-03'); // Same weekday, outside limit.
    sailing(db, owner, 'removed', '2026-11-27', '2026-11-28', { deletedAt: '2026-11-28' });
    sailing(db, company(db, 'another-owner'), 'foreign', '2026-11-27', '2026-11-28');
    const result = (await admin(app, 'POST')).body.owners.find(entry => entry.ownerId === owner);
    assert.ok(result.sailings.emptyDays.includes('2026-12-04'));
    for (const day of ['2026-12-01', '2026-12-08', '2027-01-12']) {
        assert.deepEqual(live().filter(row => row.departure === day).map(row => row.voyage), ['at-limit']);
    }
});

test('a 15 December run reaches across the missing Thursday and propagates it on the 24th', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T01:23Z') });
    seedDepartures(db, owner);
    const result = (await admin(app, 'POST')).body.owners[0];
    assert.equal(result.status, 'completed');
    for (const date of ['2026-12-17', '2026-12-24']) {
        assert.deepEqual(live().filter(row => row.departure.startsWith(date)).map(row => row.voyage).sort(),
            ['voyage-03-07', 'voyage-03-19']);
    }
});

test('history older than the look-back preserves the replacement range without supplying copies', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T01:23Z') });
    sailing(db, owner, 'old', '2026-09-01', '2026-09-04');
    sailing(db, owner, 'in-window', '2026-12-16', '2026-12-19');
    const result = (await admin(app, 'POST')).body.owners[0];
    assert.deepEqual(result.fillRange, { start: '2026-12-01', end: '2027-01-14' });
    const { operationId, ...counts } = result.sailings;
    assert.ok(operationId);
    assert.deepEqual(counts, {
        copied: 0, replaced: 1, gapDaysFilled: 0, emptyDays: dates('2026-12-01', '2027-01-14')
    });
    assert.deepEqual(live().map(row => row.id), ['old']);
});
