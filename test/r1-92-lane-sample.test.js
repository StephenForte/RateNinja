'use strict';

const assert = require('node:assert/strict');
const { before, after, describe, it } = require('node:test');
const { startApp, DEFAULT_PASSWORD } = require('./helpers/app');
const { login } = require('./helpers/r1-19');
const { seedLaneWorld } = require('./helpers/r1-76');

const PATH = '/api/swarm/demo/lane-sample';

let app;
let world;
let buyer;
let short;

function enable(companyId, userId) {
    app.db.prepare(`
        INSERT INTO company_swarm_settings (company_id, enabled, updated_at, updated_by_user_id)
        VALUES (?, 1, ?, ?)
    `).run(companyId, new Date().toISOString(), userId);
}

async function as(session, urlPath) {
    const headers = {};
    if (session) headers.cookie = session.cookie;
    const response = await app.request(urlPath, { headers, cookie: false, csrf: false });
    const text = await response.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = { raw: text };
    }
    return { status: response.status, json, text };
}

describe('R1-92 demo lane sample', { concurrency: false }, () => {
    before(async () => {
        app = await startApp();
        world = seedLaneWorld(app.db);
        const { setPasswordByUsername } = require('../lib/accounts');
        assert.equal(setPasswordByUsername(world.users.buyer.username, DEFAULT_PASSWORD).ok, true);
        assert.equal(setPasswordByUsername(world.users.short.username, DEFAULT_PASSWORD).ok, true);
        app.db.prepare('UPDATE users SET is_system_admin = 1 WHERE username = ?').run(app.username);
        buyer = await login(app.baseUrl, world.users.buyer.username, DEFAULT_PASSWORD);
        short = await login(app.baseUrl, world.users.short.username, DEFAULT_PASSWORD);
    });

    after(async () => { await app?.close(); });

    it('serves the app shell for /swarm/demo only', async () => {
        const demo = await app.request('/swarm/demo');
        const rates = await app.request('/rates');
        const demoBody = await demo.text();
        const ratesBody = await rates.text();
        assert.equal(demo.status, 200);
        assert.equal(rates.status, 200);
        assert.equal(demoBody, ratesBody);
        assert.match(demoBody, /<div id="app"/);
        const extra = await app.request('/swarm/demo/extra');
        assert.notEqual(extra.status, 200);
        assert.notEqual(await extra.text(), demoBody);
    });

    it('refuses signed-out, admin, and swarm-off callers', async () => {
        const signedOut = await as(null, PATH);
        assert.equal(signedOut.status, 401);
        assert.equal(signedOut.json.error, 'Please sign in to continue.');

        const admin = await app.request(PATH);
        const adminBody = await admin.json();
        assert.equal(admin.status, 403);
        assert.equal(adminBody.code, 'swarm_not_enabled');

        const off = await as(buyer, PATH);
        assert.equal(off.status, 403);
        assert.equal(off.json.code, 'swarm_not_enabled');
    });

    it('returns the signed-in customer sample and ignores userId and seed', async () => {
        enable(world.users.buyer.companyId, world.users.buyer.id);
        const response = await as(buyer, `${PATH}?userId=${encodeURIComponent(world.users.short.id)}&seed=not-used`);
        assert.equal(response.status, 200, response.text);
        assert.deepEqual(Object.keys(response.json).sort(), ['csv', 'lanes', 'suggested']);
        assert.equal(response.json.lanes.length, 25);
        assert.equal(response.json.userId, undefined);
        assert.equal(response.json.username, undefined);
        assert.equal(typeof response.json.suggested.totalSpendCap, 'number');
        assert.equal(typeof response.json.suggested.totalSlotsCap, 'number');
        assert.equal(response.json.suggested.totalSpendCap > 0, true);
        assert.equal(response.json.suggested.totalSlotsCap >= 1, true);
        assert.equal(response.json.csv.split('\n')[0], require('../lib/swarm-lane-samples').COLUMN_NAMES.join(','));
        const parsed = (await import('../public/js/swarm/lane-csv.js')).parseLaneCsv(response.json.csv);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.records.length, 25);
        assert.equal(response.text.includes(world.users.short.id), false);
        assert.equal(response.text.includes('not-used'), false);
    });

    it('passes a builder refusal through with its status and message', async () => {
        enable(world.users.short.companyId, world.users.short.id);
        let refusal;
        try {
            require('../lib/swarm-lane-samples').buildLaneSample(world.users.short.id);
        } catch (error) {
            refusal = error;
        }
        assert.ok(refusal);
        const response = await as(short, `${PATH}?userId=${encodeURIComponent(world.users.buyer.id)}&seed=alpha`);
        assert.equal(response.status, refusal.status);
        assert.equal(response.json.error, refusal.message);
        assert.match(response.json.error, /25 are required/);
    });
});
