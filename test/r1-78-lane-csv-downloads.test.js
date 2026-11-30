'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, it } = require('node:test');
const { startApp } = require('./helpers/app');
const { applyAdminKey } = require('./helpers/r1-25');
const { ADMIN_KEY, seedLaneWorld, runLaneCli } = require('./helpers/r1-76');

const laneSamples = '/api/admin/v1/swarm/lane-samples';
const seed = 'r1-78';
let app;
let world;

before(async () => {
    app = await startApp();
    world = seedLaneWorld(app.db);
    applyAdminKey(ADMIN_KEY);
});

after(async () => { await app?.close(); });

function admin(route) {
    return app.request(route, {
        headers: { 'x-admin-api-key': ADMIN_KEY },
        cookie: false,
        csrf: false
    });
}

async function sample(userId, sampleSeed) {
    const params = new URLSearchParams({ userId, seed: sampleSeed });
    const response = await admin(`${laneSamples}?${params}`);
    assert.equal(response.status, 200);
    return response.json();
}

function workspace(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r178-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'home');
    const cwd = path.join(root, 'cwd');
    const downloads = path.join(home, 'Downloads');
    fs.mkdirSync(home);
    fs.mkdirSync(cwd);
    const cli = (args, input = '') => runLaneCli(args, {
        input,
        cwd,
        baseUrl: app.baseUrl,
        dbPath: app.dbPath,
        env: { RATE_NINJA_ADMIN_API_KEY: ADMIN_KEY, HOME: home, USERPROFILE: home }
    });
    const oneShot = (...flags) => cli([
        'swarm-lane-csv', '--user', world.users.buyer.id, '--seed', seed, ...flags
    ]);
    return { root, cwd, downloads, cli, oneShot };
}

function assertCsv(outputPath, body) {
    assert.deepEqual(fs.readFileSync(outputPath), Buffer.from(body.csv));
}

it('saves the one-shot CSV to Downloads and prints its absolute path first', async t => {
    const { cwd, downloads, oneShot } = workspace(t);
    fs.mkdirSync(downloads);
    const body = await sample(world.users.buyer.id, seed);
    const outputPath = path.join(downloads, `swarm-lanes-lanebuyer-${body.today}.csv`);

    const result = await oneShot();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split(/\r?\n/)[0], outputPath);
    assertCsv(outputPath, body);
    assert.deepEqual(fs.readdirSync(cwd), []);
});

it('saves the menu option 14 CSV to Downloads and prints its absolute path', async t => {
    const { cwd, downloads, cli } = workspace(t);
    fs.mkdirSync(downloads);
    const response = await admin('/api/admin/v1/managed-agents/customers');
    assert.equal(response.status, 200);
    const { customers } = await response.json();
    const index = customers.findIndex(user => user.id === world.users.buyer.id);
    assert.ok(index >= 0);

    const result = await cli([], `14\n${index + 1}\n8\n`);

    assert.equal(result.status, 0, result.stderr);
    const seedLine = result.stdout.match(/^seed (\S+)$/m);
    assert.ok(seedLine, result.stdout);
    const body = await sample(world.users.buyer.id, seedLine[1]);
    const outputPath = path.join(downloads, `swarm-lanes-lanebuyer-${body.today}.csv`);
    assert.ok(result.stdout.includes(`${outputPath}\n${seedLine[0]}\n`), result.stdout);
    assertCsv(outputPath, body);
    assert.deepEqual(fs.readdirSync(cwd), []);
});

it('falls back to the working directory when Downloads is missing', async t => {
    const { cwd, downloads, oneShot } = workspace(t);
    const body = await sample(world.users.buyer.id, seed);
    const name = `swarm-lanes-lanebuyer-${body.today}.csv`;

    const result = await oneShot();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split(/\r?\n/)[0], name);
    assertCsv(path.join(cwd, name), body);
    assert.equal(fs.existsSync(downloads), false);
});

it('falls back to the working directory when Downloads is a file', async t => {
    const { cwd, downloads, oneShot } = workspace(t);
    fs.writeFileSync(downloads, 'existing file');
    const body = await sample(world.users.buyer.id, seed);
    const name = `swarm-lanes-lanebuyer-${body.today}.csv`;

    const result = await oneShot();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split(/\r?\n/)[0], name);
    assertCsv(path.join(cwd, name), body);
    assert.equal(fs.readFileSync(downloads, 'utf8'), 'existing file');
});

it('uses an explicit --out path exactly as given', async t => {
    const { root, cwd, downloads, oneShot } = workspace(t);
    fs.mkdirSync(downloads);
    const out = path.join('..', 'chosen.csv');
    const body = await sample(world.users.buyer.id, seed);

    const result = await oneShot('--out', out);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split(/\r?\n/)[0], out);
    assertCsv(path.join(root, 'chosen.csv'), body);
    assert.deepEqual(fs.readdirSync(downloads), []);
    assert.deepEqual(fs.readdirSync(cwd), []);
});

it('reports the written Downloads path in JSON output', async t => {
    const { cwd, downloads, oneShot } = workspace(t);
    fs.mkdirSync(downloads);
    const body = await sample(world.users.buyer.id, seed);
    const outputPath = path.join(downloads, `swarm-lanes-lanebuyer-${body.today}.csv`);

    const result = await oneShot('--json');

    assert.equal(result.status, 0, result.stderr);
    const printed = JSON.parse(result.stdout);
    assert.equal(printed.path, outputPath);
    assert.equal(Object.hasOwn(printed, 'csv'), false);
    assertCsv(outputPath, body);
    assert.deepEqual(fs.readdirSync(cwd), []);
});

it('writes no CSV when the server refuses the sample with 422', async t => {
    const { cwd, downloads, cli } = workspace(t);
    fs.mkdirSync(downloads);
    const userId = world.users.short.id;
    const response = await admin(`${laneSamples}?${new URLSearchParams({ userId, seed })}`);
    assert.equal(response.status, 422);

    const result = await cli(['swarm-lane-csv', '--user', userId, '--seed', seed]);

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /24/);
    assert.deepEqual(fs.readdirSync(downloads), []);
    assert.deepEqual(fs.readdirSync(cwd), []);
});
