#!/usr/bin/env node
'use strict';

// Builds a 25-lane swarm CSV that stress-tests the Swarm Business Rules:
// rate-owner max slots, AI slot selection, min/max price, priority order
// against both caps, date flex, alternatives, booking off, and one booking per lane.
//
// Lanes come from the server's own sample (GET /api/admin/v1/swarm/lane-samples), so
// every route, sailing date and container is one the wizard will accept. Only the
// policy columns are rewritten. Nothing is written to the server.
//
// Usage:
//   node scripts/swarm-stress-lanes.js --user <userId|username> [--seed S] [--out file.csv]
//   node scripts/swarm-stress-lanes.js --from sample.json [--out file.csv]
//
// Writes the CSV plus <name>.expected.md (scenario, rule, expected outcome) and prints
// the total spend cap and total slots cap to type on the wizard's global rules step.

try {
    process.loadEnvFile('.env');
} catch {
    // .env is optional.
}

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Same order as lib/swarm-lane-samples.js COLUMN_NAMES (not required here: that module opens the DB).
const COLUMN_NAMES = [
    'Rate Type', 'Origin Port', 'Destination Port', 'Sailing Date', 'Container Type', 'Priority',
    'Allow Alternatives', 'Date Flex Days', 'Allow Booking', 'Min Price', 'Max Price', 'Slots', 'AI Slot Selection'
];

const MAX_BOOKING_SLOTS = 1000;
const DEFAULT_BASE_URL = 'https://rate-ninja.onrender.com';

function args(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i += 1) {
        const flag = argv[i];
        if (!flag.startsWith('--')) throw new Error(`Unexpected argument: ${flag}`);
        out[flag.slice(2)] = argv[i + 1];
        i += 1;
    }
    return out;
}

async function adminGet(pathname) {
    const key = process.env.RATE_NINJA_ADMIN_API_KEY;
    if (!key) throw new Error('RATE_NINJA_ADMIN_API_KEY is not set.');
    const base = (process.env.RATE_NINJA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const response = await fetch(new URL(pathname, `${base}/`), { headers: { 'X-Admin-API-Key': key } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `request failed (${response.status})`);
    return body;
}

async function loadSample(opts) {
    if (opts.from) return JSON.parse(fs.readFileSync(opts.from, 'utf8'));
    if (!opts.user) throw new Error('Pass --user <userId|username> or --from <sample.json>.');
    let userId = opts.user;
    if (!/^\d+$/.test(userId) && !/^[0-9a-f-]{20,}$/i.test(userId)) {
        const { customers = [] } = await adminGet('/api/admin/v1/managed-agents/customers');
        const want = userId.toLowerCase();
        const hit = customers.find(c => [c.username, c.displayName].some(v => String(v || '').toLowerCase() === want))
            || customers.find(c => String(c.username || '').toLowerCase().includes(want));
        if (!hit) throw new Error(`No customer user matches "${opts.user}".`);
        userId = hit.id;
    }
    const params = new URLSearchParams({ userId: String(userId) });
    if (opts.seed) params.set('seed', opts.seed);
    return adminGet(`/api/admin/v1/swarm/lane-samples?${params}`);
}

// ---- scenario construction -------------------------------------------------

const money = n => String(Math.ceil(n));

function take(pool, predicate = () => true) {
    const index = pool.findIndex(predicate);
    if (index < 0) return null;
    return pool.splice(index, 1)[0];
}

function base(lane) {
    return {
        rateType: lane.rateType,
        originPort: lane.originPort,
        destinationPort: lane.destinationPort,
        sailingDate: lane.sailingDate,
        containerType: lane.containerType,
        laneMaxSlots: lane.laneMaxSlots ?? null,
        highestPrice: Number(lane.highestPrice)
    };
}

function booking(lane, { slots, ai = false, min = 0, max, priority = 'normal', alt = false, flex = 0 }) {
    return {
        ...base(lane), priority, allowAlternatives: alt, dateFlexDays: flex, allowBooking: true,
        priceMin: min, priceMax: max ?? Math.ceil(lane.highestPrice * 1.25), slots, acceptMaxSlots: ai
    };
}

function searchOnly(lane, { priority = 'normal', alt = false, flex = 0 }) {
    return {
        ...base(lane), priority, allowAlternatives: alt, dateFlexDays: flex, allowBooking: false,
        priceMin: null, priceMax: null, slots: null, acceptMaxSlots: false
    };
}

// Slots the server would book if the lane is booked: AI caps to the rate's max slots;
// without AI an over-limit request is not bookable at all.
function bookableSlots(row) {
    if (!row.allowBooking || row.expect.startsWith('Not booked')) return 0;
    if (row.laneMaxSlots == null) return row.slots;
    if (row.slots <= row.laneMaxSlots) return row.slots;
    return row.acceptMaxSlots ? row.laneMaxSlots : 0;
}

function buildScenarios(sample) {
    const lanes = sample.lanes.slice();
    const over = lanes.filter(l => l.kind === 'over_limit');
    const fit = lanes.filter(l => l.kind === 'booking');
    const search = lanes.filter(l => l.kind === 'search');
    const rows = [];
    const add = (row, id, rule, expect) => rows.push({ ...row, id, rule, expect });
    const need = (lane, what) => {
        if (!lane) throw new Error(`The sample has too few lanes for ${what}. Try another --seed.`);
        return lane;
    };

    // A. Rate-owner Max Slots (needs lanes where every rate has a numeric max).
    let l = need(take(over), 'max slots +1 / AI off');
    add(booking(l, { slots: l.laneMaxSlots + 1 }), 'A1', 'Max Slots, AI off',
        `Not booked: request ${l.laneMaxSlots + 1} > max ${l.laneMaxSlots}, no rate is bookable`);
    l = need(take(over), 'max slots +1 / AI on');
    add(booking(l, { slots: l.laneMaxSlots + 1, ai: true }), 'A2', 'Max Slots, AI on',
        `Booked at ${l.laneMaxSlots} slots (AI trims to rate max)`);
    l = need(take(over), 'exact max');
    add(booking(l, { slots: l.laneMaxSlots }), 'A3', 'Max Slots boundary',
        `Booked at exactly ${l.laneMaxSlots} slots`);
    l = need(take(over), 'max request 1000 / AI on');
    add(booking(l, { slots: MAX_BOOKING_SLOTS, ai: true }), 'A4', 'Max Slots, AI on, 1000 asked',
        `Booked at ${l.laneMaxSlots} slots, never 1000`);
    l = need(take(over), 'over max + alternatives/flex');
    add(booking(l, { slots: l.laneMaxSlots + 1, alt: true, flex: 14 }), 'A5',
        'Max Slots cannot be dodged by a redirect',
        'Not booked; a redirect may run but must not book over max');
    l = need(take(over), 'over max low priority');
    add(booking(l, { slots: l.laneMaxSlots, ai: true, priority: 'low' }), 'A6', 'Low priority under cap pressure',
        `Booked at ${l.laneMaxSlots} only if caps leave room after high/normal`);

    // B. Price band (rate selection and booking).
    l = need(take(fit), 'max price 1');
    add(booking(l, { slots: 1, max: 1 }), 'B1', 'Max price', 'Not booked: every rate is above Max Price 1');
    l = need(take(fit), 'min above highest');
    add(booking(l, { slots: 1, min: Math.ceil(l.highestPrice) + 1, max: Math.ceil(l.highestPrice) + 1000 }), 'B2',
        'Min price', 'Not booked: every rate is below Min Price');
    l = need(take(fit), 'single-rate band');
    add(booking(l, { slots: 1, min: Math.floor(l.highestPrice), max: Math.ceil(l.highestPrice) }), 'B3',
        'Min/max in rate selection',
        `Booked only if the search agent picks the top rate (${money(l.highestPrice)}); a cheaper pick is refused`);

    // C. Priority vs caps: low lanes first in the file, high lanes last.
    const lows = [];
    for (let i = 0; i < 3; i += 1) {
        l = need(take(fit), 'low priority lanes');
        const slots = l.laneMaxSlots == null ? 3 : Math.min(3, l.laneMaxSlots);
        lows.push([booking(l, { slots, priority: 'low' }), `C${i + 1}`, 'Priority order (low, listed first)',
            'Should be refused by a cap (slots or spend) after high/normal book']);
    }
    const highs = [];
    for (let i = 0; i < 4; i += 1) {
        l = need(take(fit), 'high priority lanes');
        const slots = l.laneMaxSlots == null ? 2 : Math.min(2, l.laneMaxSlots);
        highs.push([booking(l, { slots, priority: 'high' }), `C${i + 4}`, 'Priority order (high, listed last)',
            `Booked at ${slots} slots before any low lane`]);
    }

    // D. Controls, flex and alternatives on bookable lanes.
    const normals = [];
    l = need(take(fit), 'control');
    normals.push([booking(l, { slots: 1 }), 'D1', 'Control', 'Booked at 1 slot']);
    l = need(take(fit), 'flex 14 + alternatives');
    normals.push([booking(l, { slots: 1, alt: true, flex: 14 }), 'D2', 'Flex 14 + alternatives on a lane with rates',
        'Booked on the first search; no redirect (redirect is refused when an eligible rate exists)']);
    const dupSource = need(take(fit), 'duplicate lane');
    normals.push([booking(dupSource, { slots: 1 }), 'D3', 'One booking per lane', 'Booked at 1 slot']);
    normals.push([booking(dupSource, { slots: 1 }), 'D4', 'Duplicate lane row',
        'Second position books separately; both count toward the caps']);

    // E. Booking off.
    const searches = [];
    const sPolicies = [
        { priority: 'high', alt: true, flex: 14 },
        { priority: 'high' },
        { priority: 'normal', alt: true },
        { priority: 'low', flex: 7 },
        { priority: 'normal' }
    ];
    for (const [i, policy] of sPolicies.entries()) {
        l = take(search) || take(fit) || take(over);
        need(l, 'search-only lanes');
        searches.push([searchOnly(l, policy), `E${i + 1}`, 'Booking off',
            'Searched, never booked (Not allowed), even at high priority']);
    }

    // Any leftover sample lanes pad to 25 as plain normal controls.
    const order = [...lows, ...rows.splice(0).map(r => [r, r.id, r.rule, r.expect]), ...normals, ...searches, ...highs];
    const final = order.map(([row, id, rule, expect]) => (row.id ? row : { ...row, id, rule, expect }));
    const spare = [...fit, ...over];
    while (final.length < 25 && spare.length) {
        const s = spare.shift();
        final.splice(final.length - highs.length, 0,
            { ...booking(s, { slots: 1 }), id: `P${final.length + 1}`, rule: 'Control', expect: 'Booked at 1 slot' });
    }
    if (final.length !== 25) throw new Error(`Built ${final.length} lanes; 25 are required.`);
    return final;
}

// Caps: room for every high and normal lane that should book, plus one low lane at most,
// so the priority rule decides which low lanes are refused.
function caps(rows) {
    const willBook = rows.filter(r => bookableSlots(r) > 0);
    const core = willBook.filter(r => r.priority !== 'low');
    const low = willBook.filter(r => r.priority === 'low');
    const slots = core.reduce((n, r) => n + bookableSlots(r), 0);
    const spend = core.reduce((n, r) => n + bookableSlots(r) * r.highestPrice, 0);
    const smallestLow = low.length ? Math.min(...low.map(bookableSlots)) : 0;
    return {
        totalSlotsCap: slots + smallestLow,
        totalSpendCap: Math.ceil(spend * 1.05),
        coreSlots: slots,
        lowLanes: low.length
    };
}

// ---- output -----------------------------------------------------------------

function csvField(value) {
    const text = value == null ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const yn = v => (v ? 'yes' : 'no');

function csvText(rows) {
    const lines = [COLUMN_NAMES.join(',')];
    for (const r of rows) {
        const b = r.allowBooking;
        lines.push([
            r.rateType, r.originPort, r.destinationPort, r.sailingDate, r.containerType, r.priority,
            yn(r.allowAlternatives), r.dateFlexDays, yn(b),
            b ? money(r.priceMin) : '', b ? money(r.priceMax) : '', b ? r.slots : '', b ? yn(r.acceptMaxSlots) : 'no'
        ].map(csvField).join(','));
    }
    return `${lines.join('\n')}\n`;
}

function expectedMd(rows, c, sample) {
    const out = [
        `# Swarm stress lanes: ${sample.username || 'sample'} ${sample.today || ''}`,
        '',
        `Seed ${sample.seed ?? 'n/a'}. Global rules: **total spend cap ${c.totalSpendCap}**, **total slots cap ${c.totalSlotsCap}**.`,
        `High/normal lanes that should book need ${c.coreSlots} slots; the cap leaves room for at most one of ${c.lowLanes} low lanes.`,
        'Spend cap uses each lane\'s highest matching price +5%, so cheaper picks leave spend headroom; the slots cap is the deterministic squeeze.',
        '',
        '| # | ID | Priority | Route | Container | Max slots | Slots | AI | Min–Max | Rule | Expected |',
        '|---|----|----------|-------|-----------|-----------|-------|----|---------|------|----------|'
    ];
    rows.forEach((r, i) => {
        out.push(`| ${i + 1} | ${r.id} | ${r.priority} | ${r.originPort} → ${r.destinationPort} ${r.sailingDate} | `
            + `${r.containerType} | ${r.laneMaxSlots ?? '∞'} | ${r.allowBooking ? r.slots : '—'} | `
            + `${r.allowBooking ? yn(r.acceptMaxSlots) : '—'} | `
            + `${r.allowBooking ? `${money(r.priceMin)}–${money(r.priceMax)}` : '—'} | ${r.rule} | ${r.expect} |`);
    });
    return `${out.join('\n')}\n`;
}

async function validate(text) {
    const { parseLaneCsv } = await import('../public/js/swarm/lane-csv.js');
    const parsed = parseLaneCsv(text);
    if (!parsed.ok) throw new Error(`Website parser refused the CSV: ${parsed.messages.join('; ')}`);
    if (parsed.records.length !== 25) throw new Error(`Parser read ${parsed.records.length} lanes, not 25.`);
}

async function main() {
    const opts = args(process.argv.slice(2));
    const sample = await loadSample(opts);
    if (!Array.isArray(sample.lanes) || sample.lanes.length < 25) throw new Error('Sample has fewer than 25 lanes.');
    const rows = buildScenarios(sample);
    const c = caps(rows);
    const text = csvText(rows);
    await validate(text);
    const name = `swarm-stress-${sample.username || 'sample'}-${sample.today || new Date().toISOString().slice(0, 10)}.csv`;
    const outPath = opts.out || path.join(os.homedir(), 'Downloads', name);
    fs.writeFileSync(outPath, text);
    const mdPath = outPath.replace(/\.csv$/i, '') + '.expected.md';
    fs.writeFileSync(mdPath, expectedMd(rows, c, sample));
    process.stdout.write(`${outPath}\n${mdPath}\n`);
    process.stdout.write(`Total spend cap (USD): ${c.totalSpendCap}\nTotal slots cap: ${c.totalSlotsCap}\n`);
}

main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
});
