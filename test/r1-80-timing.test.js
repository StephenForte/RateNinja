'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startApp } = require('./helpers/app');
const { ADMIN_KEY, rate, sailing, admin } = require('./helpers/r1-80');

process.env.RATE_NINJA_ADMIN_API_KEY = ADMIN_KEY;

test('copies 1,554 rates across 182 lanes and 20,000 sailings in one POST under 5 seconds', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T01:23:00Z') });
    const app = await startApp();
    t.after(() => app.close());
    const { transaction } = require('../lib/db');
    const owner = app.company.id;
    transaction(() => {
        for (let index = 0; index < 1554; index += 1) {
            rate(app.db, owner, `rate-${index}`, {
                origin: `Origin ${index % 14}`,
                destination: `Destination ${Math.floor(index / 14) % 13}`
            });
        }
        for (let day = 0; day < 7; day += 1) {
            // The 33-day fill repeats Sunday five times, giving exactly 20,000 copies.
            const count = day === 0 ? 612 : 605;
            const departure = `2026-12-${String(day + 6).padStart(2, '0')}T15:25:00Z`;
            const arrival = `2026-12-${String(day + 9).padStart(2, '0')}T07:30:00Z`;
            for (let index = 0; index < count; index += 1) {
                sailing(app.db, owner, `sailing-${day}-${index}`, departure, arrival);
            }
        }
    });
    assert.equal(app.db.prepare('SELECT COUNT(*) AS total FROM (SELECT DISTINCT origin_port, destination_port FROM rates)').get().total, 182);
    const started = performance.now();
    const response = await admin(app, 'POST');
    const elapsed = performance.now() - started;
    t.diagnostic(`Production-shaped POST: ${elapsed.toFixed(1)} ms`);
    assert.equal(response.status, 200);
    const [result] = response.body.owners;
    assert.equal(result.status, 'completed');
    assert.equal(result.rates.copied, 1554);
    assert.equal(result.sailings.copied, 20_000);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS total FROM data_operation_items').get().total, 21_554);
    assert.ok(elapsed < 5000, `POST took ${elapsed.toFixed(1)} ms`);
});
