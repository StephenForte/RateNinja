'use strict';

const { randomUUID } = require('node:crypto');
const { db, transaction } = require('./db');
const { getAllCompanies } = require('./store');
const { COMPANY_TYPE_CONTRACT_OWNER } = require('./constants');
const { parseDateOnly, shiftDateOnly, shiftDateTime } = require('./domain');
const { insertOperation } = require('./data-ops');
const { selectLive, softDelete } = require('./pull-forward');
const { recordAudit, EVENT_ADMIN_AUTO_PULL_FORWARD } = require('./audit');

const ACTOR_ID = 'system:auto-pull-forward';
const MS_PER_DAY = 86_400_000;
const RATE_COLUMNS = [
    'rate_type', 'origin_port', 'destination_port', 'inland_delivery_location',
    'commodity_type', 'carrier', 'contract_owner', 'contract_number',
    'rate_20d', 'rate_40d', 'rate_40hc', 'rate_effective_date', 'rate_expiration_date',
    'notes_1', 'rate_view', 'owner_company_id', 'max_slots_allowed'
];
const SAILING_COLUMNS = [
    'departure', 'arrival', 'transit_time', 'vessel', 'voyage', 'service',
    'carrier', 'departure_port', 'arrival_port', 'owner_company_id'
];

const BENCHMARK_MAX_AGE_DAYS = 45;
const PRICE_SIZES = ['rate_20d', 'rate_40d', 'rate_40hc'];

function laneKey(origin, destination) {
    return `${String(origin).toLowerCase()}\0${String(destination).toLowerCase()}`;
}

function loadBenchmarkIndex() {
    const index = new Map();
    for (const row of db.prepare(`
        SELECT origin_port, destination_port, rate_20d, rate_40d, rate_40hc, as_of
        FROM rate_benchmarks
    `).all()) {
        index.set(laneKey(row.origin_port, row.destination_port), row);
    }
    return index;
}

function benchmarkForLane(index, origin, destination, today) {
    const row = index.get(laneKey(origin, destination));
    if (!row) return { status: 'none', row: null };
    const asOf = parseDateOnly(row.as_of);
    const age = asOf ? (Date.parse(today) - asOf.getTime()) / MS_PER_DAY : BENCHMARK_MAX_AGE_DAYS + 1;
    if (age < 0 || age > BENCHMARK_MAX_AGE_DAYS) return { status: 'tooOld', row };
    return { status: 'priced', row };
}

// Each size is scaled by benchmark / mean of that size. The same benchmark
// applied to those copies stays put, because the new mean is the benchmark.
function autoPullForwardPrices(rate, laneRates, benchmark) {
    const prices = { rate_20d: rate.rate_20d, rate_40d: rate.rate_40d, rate_40hc: rate.rate_40hc };
    if (!benchmark) return prices;
    const lane = Array.isArray(laneRates) && laneRates.length ? laneRates : [rate];
    for (const size of PRICE_SIZES) {
        const target = benchmark[size];
        if (target == null || prices[size] == null) continue;
        const priced = lane.map(row => row[size]).filter(value => value != null);
        if (!priced.length) continue;
        const mean = priced.reduce((sum, value) => sum + value, 0) / priced.length;
        if (mean === 0) continue;
        prices[size] = Math.round(target * prices[size] / mean);
    }
    return prices;
}

function priceLanes(lanes, today) {
    const index = loadBenchmarkIndex();
    const summary = { lanesPriced: 0, lanesKept: { none: 0, tooOld: 0 }, oldestAsOf: null };
    const folded = new Map();
    for (const lane of lanes) {
        const [sample] = lane;
        const key = laneKey(sample.origin_port, sample.destination_port);
        const rates = folded.get(key) ?? [];
        rates.push(...lane);
        folded.set(key, rates);
    }
    const copies = [];
    for (const lane of lanes) {
        const [sample] = lane;
        const key = laneKey(sample.origin_port, sample.destination_port);
        const match = benchmarkForLane(index, sample.origin_port, sample.destination_port, today);
        const benchmark = match.status === 'priced' ? match.row : null;
        if (benchmark) {
            summary.lanesPriced += 1;
            if (!summary.oldestAsOf || benchmark.as_of < summary.oldestAsOf) summary.oldestAsOf = benchmark.as_of;
        } else {
            summary.lanesKept[match.status] += 1;
        }
        // The copy groups stay case-sensitive, as R1-80 grouped them. The mean
        // uses every copied rate on the same ports so mixed case does not
        // scale each spelling to the benchmark on its own.
        const meanLane = benchmark ? folded.get(key) : lane;
        for (const rate of lane) copies.push({ rate, lane: meanLane, benchmark });
    }
    return { copies, benchmarks: summary };
}

function windowForAnchor(anchorDate, today) {
    const afterAnchor = shiftDateOnly(anchorDate, 1);
    const start = afterAnchor > today ? afterAnchor : today;
    const nextMonth = parseDateOnly(start);
    const day = nextMonth.getUTCDate();
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 1);
    const monthEnd = new Date(nextMonth);
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
    // Clamp the anniversary to the last day of the next month, then subtract a day.
    nextMonth.setUTCDate(Math.min(day, monthEnd.getUTCDate()) - 1);
    return { start, end: nextMonth.toISOString().slice(0, 10) };
}

function latestRatesByLane(ownerId) {
    const rows = db.prepare(`
        SELECT * FROM rates
        WHERE owner_company_id = ? AND deleted_at IS NULL AND rate_expiration_date IS NOT NULL
        ORDER BY rate_expiration_date DESC, id
    `).all(ownerId);
    const lanes = new Map();
    for (const rate of rows) {
        const expiration = rate.rate_expiration_date;
        if (!parseDateOnly(expiration)) continue;
        const key = JSON.stringify([rate.origin_port, rate.destination_port]);
        const latest = lanes.get(key);
        if (!latest) lanes.set(key, [rate]);
        else if (latest[0].rate_expiration_date === expiration) latest.push(rate);
    }
    return Array.from(lanes.values());
}

function anchorForLanes(lanes) {
    const counts = new Map();
    for (const [rate] of lanes) {
        const date = rate.rate_expiration_date;
        counts.set(date, (counts.get(date) ?? 0) + 1);
    }
    const [anchor] = [...counts].sort(([leftDate, leftCount], [rightDate, rightCount]) => (
        rightCount - leftCount || rightDate.localeCompare(leftDate)
    ))[0];
    return anchor;
}

function recentRun(ownerId, recentAfter) {
    return db.prepare(`
        SELECT 1 FROM data_operations
        WHERE owner_company_id = ? AND created_at > ? AND actor_user_id = ?
        LIMIT 1
    `).get(ownerId, recentAfter, ACTOR_ID);
}

function sailingPlan(ownerId, window, today) {
    const firstSource = shiftDateOnly(today, -56);
    const rows = selectLive('sailings', { companyId: ownerId, start: firstSource, end: window.end, filter: {} });
    let lastDeparture;
    for (const row of rows) {
        const day = row.departure.slice(0, 10);
        if (day < window.start && (!lastDeparture || day > lastDeparture) && parseDateOnly(day)) {
            lastDeparture = day;
        }
    }
    // An older departure still establishes the D-079 replacement range, even
    // though it cannot supply copies. Probe only history outside the loaded span.
    if (!lastDeparture) {
        const history = db.prepare(`
            SELECT departure FROM sailings
            WHERE owner_company_id = ? AND deleted_at IS NULL AND departure < ?
            ORDER BY departure DESC
        `).iterate(ownerId, firstSource);
        for (const { departure } of history) {
            const day = departure.slice(0, 10);
            if (parseDateOnly(day)) {
                lastDeparture = day;
                break;
            }
        }
    }
    const afterDeparture = lastDeparture && shiftDateOnly(lastDeparture, 1);
    const range = lastDeparture
        ? { start: afterDeparture > today ? afterDeparture : today, end: window.end }
        : null;
    const days = new Map();
    const replaced = [];
    for (const row of rows) {
        const day = row.departure.slice(0, 10);
        if (range && day >= range.start) {
            replaced.push(row);
            continue;
        }
        if (!days.has(day)) days.set(day, { rows: [], originalDay: day });
        days.get(day).rows.push(row);
    }

    const copies = [];
    const emptyDays = [];
    let gapDaysFilled = 0;
    for (let day = today; day <= window.end; day = shiftDateOnly(day, 1)) {
        if (days.has(day)) continue;
        let source;
        if (range) {
            for (let back = 7; back <= 56 && !source; back += 7) {
                source = days.get(shiftDateOnly(day, -back));
            }
        }
        if (!source) {
            emptyDays.push(day);
            continue;
        }
        // Keep the new date eligible for later days without materializing shifted rows twice.
        days.set(day, source);
        const offsetDays = (Date.parse(day) - Date.parse(source.originalDay)) / MS_PER_DAY;
        for (const row of source.rows) copies.push({ row, offsetDays });
        if (day < range.start) gapDaysFilled += 1;
    }
    return { range, copies, replaced, gapDaysFilled, emptyDays, ...(!range && { reason: 'no_sailings' }) };
}

function countsFor(plan) {
    return { copied: plan.copies.length, replaced: plan.replaced.length };
}

function planOwner(ownerId, today, recentAfter) {
    if (recentRun(ownerId, recentAfter)) return { ownerId, status: 'skipped', reason: 'recent_run' };
    const lanes = latestRatesByLane(ownerId);
    if (!lanes.length) return { ownerId, status: 'skipped', reason: 'no_rates' };
    const anchorDate = anchorForLanes(lanes);
    const window = windowForAnchor(anchorDate, today);
    if (window.end > shiftDateOnly(today, 90)) {
        return { ownerId, status: 'skipped', reason: 'beyond_limit', anchorDate, window };
    }
    const priced = priceLanes(lanes, today);
    const rates = {
        range: window,
        copies: priced.copies,
        replaced: selectLive('rates', { companyId: ownerId, ...window, filter: {} }),
        benchmarks: priced.benchmarks
    };
    const sailings = sailingPlan(ownerId, window, today);
    return { ownerId, anchorDate, window, rates, sailings };
}

function summarizePlan(plan) {
    const { ownerId, anchorDate, window, rates, sailings } = plan;
    return {
        ownerId,
        anchorDate,
        window,
        fillRange: sailings.range,
        rates: countsFor(rates),
        sailings: {
            ...countsFor(sailings),
            gapDaysFilled: sailings.gapDaysFilled,
            emptyDays: sailings.emptyDays,
            ...(sailings.reason && { reason: sailings.reason })
        },
        benchmarks: rates.benchmarks
    };
}

function copyRate(source, range) {
    const row = source.rate ?? source;
    return {
        ...row,
        ...autoPullForwardPrices(row, source.lane, source.benchmark),
        rate_effective_date: range.start,
        rate_expiration_date: range.end
    };
}

function copySailing({ row, offsetDays }) {
    return {
        ...row,
        departure: shiftDateTime(row.departure, offsetDays),
        arrival: shiftDateTime(row.arrival, offsetDays)
    };
}

function recordDataset({ dataset, plan, ownerId, companyName, now, counts }) {
    const operationId = randomUUID();
    const affectedCount = counts.copied + counts.replaced;
    insertOperation({
        operationId,
        type: 'pull-forward',
        dataset,
        companyId: ownerId,
        actorUserId: ACTOR_ID,
        affectedCount,
        submissionId: null,
        now,
        detail: {
            ok: true,
            operationId,
            dataset,
            affectedCount,
            ...counts,
            status: 'completed',
            company: { id: ownerId, name: companyName },
            conflict: 'replace',
            targetStart: plan.range?.start ?? null,
            targetEnd: plan.range?.end ?? null,
            ...(dataset === 'rates' && plan.benchmarks ? { benchmarks: plan.benchmarks } : {})
        }
    });
    softDelete(dataset, plan.replaced, operationId, now, ownerId);
    const insertItem = db.prepare(`
        INSERT INTO data_operation_items (operation_id, dataset, record_id, action, prior_json)
        VALUES (?, ?, ?, ?, ?)
    `);
    for (const row of plan.replaced) {
        insertItem.run(operationId, dataset, row.id, 'replace', JSON.stringify(row));
    }
    if (!plan.copies.length) return operationId;

    const columns = dataset === 'rates' ? RATE_COLUMNS : SAILING_COLUMNS;
    const insert = db.prepare(`
        INSERT INTO ${dataset} (id, ${columns.join(', ')})
        VALUES (?, ${columns.map(() => '?').join(', ')})
    `);
    const read = db.prepare(`SELECT * FROM ${dataset} WHERE id = ?`);
    const preserveNullSlots = dataset === 'rates'
        ? db.prepare('UPDATE rates SET max_slots_allowed = NULL WHERE id = ?')
        : null;
    for (const source of plan.copies) {
        const id = randomUUID();
        const row = dataset === 'rates' ? copyRate(source, plan.range) : copySailing(source);
        insert.run(id, ...columns.map(column => row[column]));
        // The insert trigger supplies a default for NULL. Retain a legacy source's NULL.
        if (preserveNullSlots && row.max_slots_allowed === null) preserveNullSlots.run(id);
        insertItem.run(operationId, dataset, id, 'create', JSON.stringify(read.get(id)));
    }
    return operationId;
}

function commitOwner(plan, companyName, now) {
    const result = summarizePlan(plan);
    for (const dataset of ['rates', 'sailings']) {
        const counts = result[dataset];
        if (counts.copied + counts.replaced === 0) continue;
        result[dataset].operationId = recordDataset({
            dataset, plan: plan[dataset], ownerId: plan.ownerId, companyName, now, counts
        });
    }
    recordAudit(EVENT_ADMIN_AUTO_PULL_FORWARD, {
        actorUserId: ACTOR_ID,
        detail: {
            ownerId: result.ownerId,
            anchorDate: result.anchorDate,
            windowStart: result.window.start,
            windowEnd: result.window.end,
            fillStart: result.fillRange?.start ?? null,
            fillEnd: result.fillRange?.end ?? null,
            ratesCopied: result.rates.copied,
            ratesReplaced: result.rates.replaced,
            sailingsCopied: result.sailings.copied,
            sailingsReplaced: result.sailings.replaced
        }
    });
    return { ...result, status: 'completed' };
}

function autoPullForward({ commit = false, clock = () => new Date() } = {}) {
    const instant = clock();
    const now = instant.toISOString();
    const today = now.slice(0, 10);
    const recentAfter = new Date(instant.getTime() - MS_PER_DAY).toISOString();
    const owners = getAllCompanies().filter(company => company.fields.CompanyType === COMPANY_TYPE_CONTRACT_OWNER);
    return {
        today,
        owners: owners.map(owner => {
            const processOwner = () => {
                const plan = planOwner(owner.id, today, recentAfter);
                if (plan.status === 'skipped') return plan;
                if (!commit) return { ...summarizePlan(plan), status: 'planned' };
                return commitOwner(plan, owner.fields.CompanyName || '', now);
            };
            try {
                return commit ? transaction(processOwner) : processOwner();
            } catch (error) {
                console.error('Automatic pull-forward failed for owner %s (%s)', owner.id, error.code || error.name);
                return { ownerId: owner.id, status: 'failed', reason: 'owner_failed' };
            }
        })
    };
}

module.exports = { autoPullForward, autoPullForwardPrices, windowForAnchor };
