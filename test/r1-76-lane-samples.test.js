'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, before, after, it } = require('node:test');
const { startApp } = require('./helpers/app');
const { applyAdminKey } = require('./helpers/r1-25');
const { seedSampleWorld } = require('./helpers/r1-42');
const { ADMIN_KEY, seedLaneWorld, runLaneCli } = require('./helpers/r1-76');

const ROOT = '/api/admin/v1/swarm/lane-samples';
const SAMPLES = '/api/admin/v1/managed-agents/samples';
const SEEDS = ['alpha', 'bravo', 'charlie', 'delta'];

let app;
let world;
let sampleWorld;
let csvModule;

async function admin(urlPath, { key = ADMIN_KEY, cookie = false } = {}) {
    const headers = {};
    if (key !== null) headers['x-admin-api-key'] = key;
    const response = await app.request(urlPath, { headers, cookie, csrf: false });
    const text = await response.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = { raw: text };
    }
    return { status: response.status, json, text };
}

function counts() {
    const tables = ['audit_events', 'swarms', 'swarm_lanes', 'managed_agents', 'rates', 'users', 'companies'];
    return Object.fromEntries(tables.map(table => [table, app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
}

function shift(days) {
    const today = new Date().toISOString().slice(0, 10);
    return new Date(Date.parse(`${today}T00:00:00.000Z`) + days * 86400000).toISOString().slice(0, 10);
}

function lanePlan(userId, seed) {
    const params = new URLSearchParams({ userId });
    if (seed !== undefined) params.set('seed', seed);
    return admin(`${ROOT}?${params}`);
}

describe('R1-76 sample swarm lane CSV', { concurrency: 1 }, () => {
before(async () => {
    app = await startApp();
    world = seedLaneWorld(app.db);
    sampleWorld = seedSampleWorld(app.db);
    applyAdminKey(ADMIN_KEY);
    csvModule = await import('../public/js/swarm/lane-csv.js');
});

after(async () => { await app?.close(); });

function matchesFor(actor, lane) {
    const agents = require('../lib/managed-agents');
    const rates = agents.customerRates(actor);
    const probe = {
        rate_type: lane.rateType,
        origin_port: lane.originPort,
        destination_port: lane.destinationPort,
        sailing_date: lane.sailingDate,
        container_type: lane.containerType
    };
    return rates.map(rate => agents.matchRate(probe, rate, lane.destinationPort))
        .filter(match => match && Number.isFinite(match.price) && match.price >= 0);
}

function assertPlan(body) {
    assert.equal(body.userId, world.users.buyer.id);
    assert.equal(body.username, 'lane buyer');
    assert.equal(body.displayName, 'Lane Buyer');
    assert.equal(body.companyName, 'Comma Freight Co');
    assert.equal(body.today, new Date().toISOString().slice(0, 10));
    assert.equal(body.lanes.length, 25);
    const keys = body.lanes.map(lane => `${lane.rateType}\0${lane.originPort}\0${lane.destinationPort}`);
    assert.equal(new Set(keys).size, 25);
    const booking = body.lanes.filter(lane => lane.kind !== 'search');
    const over = body.lanes.filter(lane => lane.kind === 'over_limit');
    const search = body.lanes.filter(lane => lane.kind === 'search');
    assert.equal(booking.length, 20);
    assert.equal(over.length, 6);
    assert.equal(search.length, 5);
    for (const priority of ['high', 'normal', 'low']) {
        assert.equal(booking.filter(lane => lane.priority === priority).length, priority === 'normal' ? 10 : 5);
        assert.equal(over.filter(lane => lane.priority === priority).length, 2);
    }
    const agents = require('../lib/managed-agents');
    const actor = agents.requireSampleActor(world.users.buyer.id);
    let requested = 0;
    let bookable = 0;
    let cost = 0;
    const containers = new Set();
    const flex = new Set();
    const alternatives = new Set();
    for (const lane of body.lanes) {
        assert.ok(lane.sailingDate >= body.today);
        containers.add(lane.containerType);
        flex.add(lane.dateFlexDays);
        alternatives.add(lane.allowAlternatives);
        const matches = matchesFor(actor, lane);
        assert.ok(matches.length > 0);
        assert.equal(lane.highestPrice, Math.max(...matches.map(match => match.price)));
        if (lane.kind === 'search') {
            assert.equal(lane.allowBooking, 'no');
            assert.equal(lane.acceptMaxSlots, 'no');
            assert.equal(lane.priceMin, '');
            assert.equal(lane.priceMax, '');
            assert.equal(lane.slots, '');
            assert.equal(lane.priority, 'normal');
            continue;
        }
        const slots = Number(lane.slots);
        requested += slots;
        const room = lane.laneMaxSlots == null ? slots : Math.min(slots, lane.laneMaxSlots);
        bookable += room;
        cost += lane.highestPrice * room;
        assert.equal(lane.allowBooking, 'yes');
        assert.equal(lane.acceptMaxSlots, 'yes');
        assert.equal(lane.priceMin, '0');
        assert.equal(Number(lane.priceMax), Math.ceil(lane.highestPrice * 1.25));
        assert.ok(['high', 'normal', 'low'].includes(lane.priority));
        if (lane.kind === 'over_limit') {
            assert.ok(matches.every(match => Number.isInteger(match.maxSlotsAllowed) && match.maxSlotsAllowed < slots));
            assert.equal(lane.laneMaxSlots, Math.max(...matches.map(match => match.maxSlotsAllowed)));
            assert.ok(lane.laneMaxSlots >= 1);
            assert.ok(slots === lane.laneMaxSlots + 1 || slots === lane.laneMaxSlots + 2 || slots === lane.laneMaxSlots + 3);
        } else {
            assert.ok(matches.some(match => match.maxSlotsAllowed == null || match.maxSlotsAllowed >= slots));
            if (matches.some(match => match.maxSlotsAllowed == null)) {
                assert.ok(slots >= 1 && slots <= 3);
                assert.equal(lane.laneMaxSlots, null);
            } else {
                assert.ok(slots >= 1 && slots <= lane.laneMaxSlots);
            }
        }
    }
    assert.equal(alternatives.has('yes') && alternatives.has('no'), true);
    assert.deepEqual([...flex].sort(), ['0', '3', '7']);
    assert.ok(containers.size >= 2);
    assert.equal(body.suggested.requestedSlots, requested);
    assert.equal(body.suggested.bookableSlots, bookable);
    assert.equal(body.suggested.totalSlotsCap, Math.max(1, bookable - 3));
    assert.equal(body.suggested.totalSpendCap, Math.ceil(cost * 1.25));
    assert.ok(body.suggested.requestedSlots > body.suggested.totalSlotsCap);
    assert.ok(body.suggested.totalSpendCap >= cost);
    assert.equal(body.csv.includes('\r'), false);
    assert.equal(body.csv.charCodeAt(0) === 0xFEFF, false);
    assert.equal(body.csv.endsWith('\n'), true);
    assert.equal(body.csv.split('\n')[0], require('../lib/swarm-lane-samples').COLUMN_NAMES.join(','));
    assert.match(body.csv, /"Long Beach, CA"/);
    const parsed = csvModule.parseLaneCsv(body.csv);
    assert.equal(parsed.ok, true, JSON.stringify(parsed.messages));
    assert.equal(parsed.records.length, 25);
    const options = agents.getOptions(actor);
    const built = [];
    for (const [index, record] of parsed.records.entries()) {
        const lane = body.lanes[index];
        assert.equal(record.values.rateType, lane.rateType);
        assert.equal(record.values.originPort, lane.originPort);
        assert.equal(record.values.destinationPort, lane.destinationPort);
        assert.equal(record.values.sailingDate, lane.sailingDate);
        assert.equal(record.values.containerType, lane.containerType);
        assert.equal(record.values.priority, lane.priority);
        assert.equal(record.values.allowAlternatives, lane.allowAlternatives);
        assert.equal(record.values.dateFlexDays, lane.dateFlexDays);
        assert.equal(record.values.allowBooking, lane.allowBooking);
        assert.equal(record.values.priceMin, lane.priceMin);
        assert.equal(record.values.priceMax, lane.priceMax);
        assert.equal(record.values.slots, lane.slots);
        assert.equal(record.values.acceptMaxSlots, lane.acceptMaxSlots);
        const row = csvModule.laneFromRecord(record, options);
        assert.deepEqual(row.messages, []);
        built.push(row.lane);
    }
    return { actor, built };
}

it('pins the server column names to the browser lane CSV', async () => {
    const header = csvModule.templateCsv({ lanes: [] }).replace(/\n$/, '');
    assert.equal(header, require('../lib/swarm-lane-samples').COLUMN_NAMES.join(','));
});

it('builds the same 25-lane file for one seed and a different file for another', async () => {
    const first = await lanePlan(world.users.buyer.id, SEEDS[0]);
    assert.equal(first.status, 200, first.text);
    assertPlan(first.json);
    const again = await lanePlan(world.users.buyer.id, SEEDS[0]);
    assert.deepEqual(again.json, first.json);
    const other = await lanePlan(world.users.buyer.id, SEEDS[1]);
    assert.equal(other.status, 200, other.text);
    assertPlan(other.json);
    assert.notEqual(other.json.csv, first.json.csv);
    for (const seed of SEEDS.slice(2)) {
        const response = await lanePlan(world.users.buyer.id, seed);
        assert.equal(response.status, 200, response.text);
        assertPlan(response.json);
    }
});

it('accepts the file as lanes and as a swarm with the suggested caps', async () => {
    const response = await lanePlan(world.users.buyer.id, 'create-swarm');
    assert.equal(response.status, 200, response.text);
    const { actor, built } = assertPlan(response.json);
    const swarms = require('../lib/swarms');
    app.db.prepare(`
        INSERT INTO company_swarm_settings (company_id, enabled, updated_at, updated_by_user_id)
        VALUES (?, 1, ?, ?)
    `).run(actor.company.id, new Date().toISOString(), actor.id);
    const created = swarms.create(actor, {
        name: 'Sample lane file',
        instructions: 'Synthetic upload check',
        totalSpendCap: response.json.suggested.totalSpendCap,
        totalSlotsCap: response.json.suggested.totalSlotsCap,
        lanes: built.map(lane => ({
            rateType: lane.rateType,
            originPort: lane.originPort,
            destinationPort: lane.destinationPort,
            sailingDate: lane.sailingDate,
            containerType: lane.containerType,
            allowAlternativeRoutes: lane.allowAlternativeRoutes === true,
            allowBookingRequest: lane.allowBookingRequest === true,
            priceMin: lane.allowBookingRequest ? Number(lane.priceMin) : null,
            priceMax: lane.allowBookingRequest ? Number(lane.priceMax) : null,
            bookingSlots: lane.allowBookingRequest ? Number(lane.bookingSlots) : null,
            acceptMaxSlots: lane.allowBookingRequest === true && lane.acceptMaxSlots === true,
            priority: lane.priority,
            dateFlexDays: lane.dateFlexDays
        }))
    });
    assert.equal(created.lanes.length, 25);
    assert.equal(created.totalSlotsCap, response.json.suggested.totalSlotsCap);
    assert.equal(created.totalSpendCap, response.json.suggested.totalSpendCap);
});

it('keeps a high slot draw inside the policy cap of 10000', async () => {
    const response = await lanePlan(world.users.wide.id, 'wide-cap');
    assert.equal(response.status, 200, response.text);
    const suggested = response.json.suggested;
    assert.equal(suggested.totalSlotsCap, Math.max(1, suggested.bookableSlots - 3));
    assert.ok(suggested.totalSlotsCap <= 10000);
    assert.ok(suggested.requestedSlots > suggested.totalSlotsCap);
    const over = response.json.lanes.filter(lane => lane.kind === 'over_limit');
    assert.equal(over.length, 6);
    for (const lane of over) assert.ok(Number(lane.slots) > lane.laneMaxSlots);
    const agents = require('../lib/managed-agents');
    const swarms = require('../lib/swarms');
    const actor = agents.requireSampleActor(world.users.wide.id);
    app.db.prepare(`
        INSERT INTO company_swarm_settings (company_id, enabled, updated_at, updated_by_user_id)
        VALUES (?, 1, ?, ?)
    `).run(actor.company.id, new Date().toISOString(), actor.id);
    const parsed = csvModule.parseLaneCsv(response.json.csv);
    assert.equal(parsed.ok, true);
    const options = agents.getOptions(actor);
    const lanes = parsed.records.map(record => {
        const row = csvModule.laneFromRecord(record, options);
        assert.deepEqual(row.messages, []);
        const lane = row.lane;
        const booking = lane.allowBookingRequest === true;
        return {
            rateType: lane.rateType,
            originPort: lane.originPort,
            destinationPort: lane.destinationPort,
            sailingDate: lane.sailingDate,
            containerType: lane.containerType,
            allowAlternativeRoutes: lane.allowAlternativeRoutes === true,
            allowBookingRequest: booking,
            priceMin: booking ? Number(lane.priceMin) : null,
            priceMax: booking ? Number(lane.priceMax) : null,
            bookingSlots: booking ? Number(lane.bookingSlots) : null,
            acceptMaxSlots: booking && lane.acceptMaxSlots === true,
            priority: lane.priority,
            dateFlexDays: lane.dateFlexDays
        };
    });
    const created = swarms.create(actor, {
        name: 'Wide slot sample',
        instructions: 'Synthetic cap check',
        totalSpendCap: suggested.totalSpendCap,
        totalSlotsCap: suggested.totalSlotsCap,
        lanes
    });
    assert.equal(created.totalSlotsCap, suggested.totalSlotsCap);
    assert.equal(created.lanes.length, 25);
});

it('writes one audit row and no other rows', async () => {
    const before = counts();
    const response = await lanePlan(world.users.buyer.id, 'audit-seed');
    assert.equal(response.status, 200, response.text);
    const after = counts();
    assert.equal(after.audit_events, before.audit_events + 1);
    for (const table of Object.keys(before)) {
        if (table === 'audit_events') continue;
        assert.equal(after[table], before[table], table);
    }
    const detail = JSON.parse(app.db.prepare(`
        SELECT detail FROM audit_events WHERE event_type = 'admin_managed_agents_read' ORDER BY rowid DESC LIMIT 1
    `).get().detail);
    assert.equal(detail.userId, world.users.buyer.id);
    assert.equal(detail.laneSamples, true);
});

it('refuses a short catalog, a thin over-limit catalog, and the same users option 13 refuses', async () => {
    const short = await lanePlan(world.users.short.id, 'short');
    assert.equal(short.status, 422);
    assert.match(short.json.error, /24/);
    const thin = await lanePlan(world.users.thin.id, 'thin');
    assert.equal(thin.status, 422);
    assert.match(thin.json.error, /Found 5 lanes/);
    const disabled = await lanePlan(world.users.disabled.id, 'disabled');
    const disabledSamples = await admin(`${SAMPLES}?userId=${encodeURIComponent(world.users.disabled.id)}`);
    assert.equal(disabled.status, 422);
    assert.equal(disabled.json.error, disabledSamples.json.error);
    const owner = await lanePlan(world.users.owner.id, 'owner');
    const ownerSamples = await admin(`${SAMPLES}?userId=${encodeURIComponent(world.users.owner.id)}`);
    assert.equal(owner.status, 422);
    assert.equal(owner.json.error, ownerSamples.json.error);
    const missing = await lanePlan('missing-user', 'missing');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'No such user.');
    const blank = await admin(ROOT);
    assert.equal(blank.status, 400);
    assert.equal(blank.json.error, 'userId is required.');
    const session = await admin(`${ROOT}?userId=${encodeURIComponent(world.users.buyer.id)}`, { key: null, cookie: true });
    assert.equal(session.status, 401);
    const wrong = await admin(`${ROOT}?userId=${encodeURIComponent(world.users.buyer.id)}`, { key: 'wrong-key' });
    assert.equal(wrong.status, 401);
    applyAdminKey('');
    const disabledKey = await lanePlan(world.users.buyer.id, 'no-key');
    assert.equal(disabledKey.status, 503);
    applyAdminKey(ADMIN_KEY);
});

it('keeps option 13 preview for a fixed seed', () => {
    const agents = require('../lib/managed-agents');
    const preview = agents.previewSampleAgents(sampleWorld.users.alan.id, { seed: 'r1-76-option13' });
    const dates = preview.agents.map(agent => agent.sailingDate);
    assert.deepEqual(dates, [shift(10), shift(0), shift(9), shift(13), shift(13)]);
    const withoutDates = preview.agents.map(agent => ({ ...agent, sailingDate: 'DAY' }));
    assert.deepEqual(withoutDates, [
        {
            sampleKind: 'lowball', rateType: 'Port to Port', originPort: 'SHA', destinationPort: 'LAX',
            sailingDate: 'DAY', containerType: '40D', allowAlternativeRoutes: false, allowBookingRequest: true,
            priceMin: 0, priceMax: 3396, bookingSlots: 1
        },
        {
            sampleKind: 'regular', rateType: 'Port to Port', originPort: 'SIN', destinationPort: 'NYC',
            sailingDate: 'DAY', containerType: '40D', allowAlternativeRoutes: false, allowBookingRequest: true,
            priceMin: 0, priceMax: 10467, bookingSlots: 1
        },
        {
            sampleKind: 'no_booking', rateType: 'Port to Port', originPort: 'SIN', destinationPort: 'NYC',
            sailingDate: 'DAY', containerType: '20D', allowAlternativeRoutes: false, allowBookingRequest: false,
            priceMin: null, priceMax: null, bookingSlots: null
        },
        {
            sampleKind: 'slots_over_skip', rateType: 'Port to Port', originPort: 'SHA', destinationPort: 'OAK',
            sailingDate: 'DAY', containerType: '40D', allowAlternativeRoutes: false, allowBookingRequest: true,
            priceMin: 0, priceMax: 10467, bookingSlots: 12, acceptMaxSlots: false
        },
        {
            sampleKind: 'slots_over_accept', rateType: 'Port to Port', originPort: 'SHA', destinationPort: 'OAK',
            sailingDate: 'DAY', containerType: '40D', allowAlternativeRoutes: false, allowBookingRequest: true,
            priceMin: 0, priceMax: 10467, bookingSlots: 12, acceptMaxSlots: true
        }
    ]);
    assert.equal(preview.seed, 'r1-76-option13');
    assert.equal(preview.userId, sampleWorld.users.alan.id);
});

it('writes the CSV from the menu and from one-shot commands without printing the key', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r176-cli-'));
    const cli = (args, input = '') => runLaneCli(args, {
        input,
        cwd: directory,
        baseUrl: app.baseUrl,
        dbPath: app.dbPath,
        env: { RATE_NINJA_ADMIN_API_KEY: ADMIN_KEY, HOME: directory, USERPROFILE: directory }
    });
    try {
        const listed = await cli(['list']);
        assert.equal(listed.status, 0, listed.stderr);
        assert.match(listed.stdout, /^14\. Create sample swarm lane CSV$/m);
        assert.match(listed.stdout, /^13\. Queue sample managed agents$/m);
        assert.match(listed.stdout, /^8\. quit$/m);
        assert.equal(`${listed.stdout}${listed.stderr}`.includes(ADMIN_KEY), false);

        const customers = await admin('/api/admin/v1/managed-agents/customers');
        const index = customers.json.customers.findIndex(user => user.id === world.users.buyer.id);
        assert.ok(index >= 0);
        const menu = await cli([], `14\n${index + 1}\n8\n`);
        assert.equal(menu.status, 0, menu.stderr + menu.stdout);
        const seed = menu.stdout.match(/seed (\S+)/)[1];
        const menuFile = fs.readdirSync(directory).find(name => name.startsWith('swarm-lanes-'));
        assert.ok(menuFile);
        const repeated = await lanePlan(world.users.buyer.id, seed);
        assert.equal(fs.readFileSync(path.join(directory, menuFile), 'utf8'), repeated.json.csv);
        assert.match(menu.stdout, /Total slots cap:/);
        assert.match(menu.stdout, /Total spend cap \(USD\):/);
        assert.equal(`${menu.stdout}${menu.stderr}`.includes(ADMIN_KEY), false);

        const cancelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r176-cancel-'));
        const cancel = await runLaneCli([], {
            input: '14\n\n8\n',
            cwd: cancelDir,
            baseUrl: app.baseUrl,
            dbPath: app.dbPath,
            env: { RATE_NINJA_ADMIN_API_KEY: ADMIN_KEY, HOME: cancelDir, USERPROFILE: cancelDir }
        });
        assert.equal(cancel.status, 0, cancel.stderr + cancel.stdout);
        assert.deepEqual(fs.readdirSync(cancelDir).filter(name => name.endsWith('.csv')), []);
        fs.rmSync(cancelDir, { recursive: true, force: true });

        const out = path.join(directory, 'chosen.csv');
        const once = await cli(['swarm-lane-csv', '--user', world.users.buyer.id, '--seed', 'alpha', '--out', out]);
        assert.equal(once.status, 0, once.stderr + once.stdout);
        const alpha = await lanePlan(world.users.buyer.id, 'alpha');
        assert.equal(fs.readFileSync(out, 'utf8'), alpha.json.csv);

        const named = await cli(['swarm-lane-csv', '--user', world.users.buyer.id, '--seed', 'bravo']);
        assert.equal(named.status, 0, named.stderr + named.stdout);
        const today = new Date().toISOString().slice(0, 10);
        const defaultName = `swarm-lanes-lanebuyer-${today}.csv`;
        const bravo = await lanePlan(world.users.buyer.id, 'bravo');
        assert.equal(fs.readFileSync(path.join(directory, defaultName), 'utf8'), bravo.json.csv);

        const jsonOut = path.join(directory, 'json.csv');
        const json = await cli(['swarm-lane-csv', '--user', world.users.buyer.id, '--seed', 'charlie', '--out', jsonOut, '--json']);
        assert.equal(json.status, 0, json.stderr + json.stdout);
        const printed = JSON.parse(json.stdout);
        assert.equal(Object.hasOwn(printed, 'csv'), false);
        assert.equal(printed.path, jsonOut);
        assert.equal(printed.seed, 'charlie');
        const charlie = await lanePlan(world.users.buyer.id, 'charlie');
        assert.equal(fs.readFileSync(jsonOut, 'utf8'), charlie.json.csv);
        assert.equal(`${json.stdout}${json.stderr}`.includes(ADMIN_KEY), false);

        const refused = path.join(directory, 'refused.csv');
        const failure = await cli(['swarm-lane-csv', '--user', world.users.short.id, '--out', refused]);
        assert.equal(failure.status, 1);
        assert.equal(fs.existsSync(refused), false);
        assert.match(failure.stderr, /24/);
        assert.equal(`${failure.stdout}${failure.stderr}`.includes(ADMIN_KEY), false);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
});
