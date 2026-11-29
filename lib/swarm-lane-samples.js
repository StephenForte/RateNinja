'use strict';

const { MAX_BOOKING_SLOTS } = require('./limits');
const {
    ManagedAgentError, searchOptions, CONTAINER_TYPES, unit, addDays, customerRates, matchingPrices,
    matchRate, requireSampleActor, resolveSampleRandom
} = require('./managed-agents');

const LANE_COUNT = 25;
const BOOKING_COUNT = 20;
const OVER_COUNT = 6;
const SEARCH_COUNT = 5;
const FLEX_DAYS = [0, 3, 7];
const TOTAL_SLOTS_CAP_MAX = 10000;

const COLUMN_NAMES = [
    'Rate Type',
    'Origin Port',
    'Destination Port',
    'Sailing Date',
    'Container Type',
    'Priority',
    'Allow Alternatives',
    'Date Flex Days',
    'Allow Booking',
    'Min Price',
    'Max Price',
    'Slots',
    'AI Slot Selection'
];

function refuse(message) {
    throw new ManagedAgentError(422, message);
}

function shuffle(random, items) {
    const copy = items.slice();
    for (let index = copy.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(unit(random) * (index + 1));
        const held = copy[index];
        copy[index] = copy[swap];
        copy[swap] = held;
    }
    return copy;
}

function pickOne(random, items) {
    return items[Math.floor(unit(random) * items.length)];
}

function daysIn(lane, today) {
    const days = new Set();
    for (const window of lane.windows) {
        const start = window.start > today ? window.start : today;
        if (start > window.end) continue;
        for (let day = start; day <= window.end; day = addDays(day, 1)) days.add(day);
    }
    return [...days].sort();
}

function collectMatches(rates, spec) {
    const probe = {
        rate_type: spec.lane.rateType,
        origin_port: spec.lane.originPort,
        destination_port: spec.lane.destinationPort,
        sailing_date: spec.sailingDate,
        container_type: spec.containerType
    };
    const matches = [];
    for (const rate of rates) {
        const match = matchRate(probe, rate, spec.lane.destinationPort);
        if (!match || !Number.isFinite(match.price) || match.price < 0) continue;
        matches.push(match);
    }
    return matches;
}

function summarize(matches) {
    const limits = matches.map(match => match.maxSlotsAllowed);
    const unlimited = limits.some(limit => limit == null);
    const numeric = limits.filter(limit => Number.isInteger(limit) && limit >= 0);
    const positive = numeric.filter(limit => limit >= 1);
    const everyLimited = numeric.length === limits.length;
    const laneMaxSlots = !unlimited && positive.length > 0 ? Math.max(...positive) : null;
    return {
        highestPrice: Math.max(...matches.map(match => match.price)),
        laneMaxSlots,
        bookable: unlimited || positive.length > 0,
        overEligible: everyLimited && laneMaxSlots != null && laneMaxSlots + 1 <= MAX_BOOKING_SLOTS
    };
}

function laneRecords(actor, today) {
    const search = searchOptions(actor, actor.company, new Date(`${today}T00:00:00.000Z`));
    const rates = customerRates(actor);
    const records = [];
    const lanes = [...search.lanes.values()].sort((left, right) => (
        left.rateType.localeCompare(right.rateType)
        || left.originPort.localeCompare(right.originPort)
        || left.destinationPort.localeCompare(right.destinationPort)
    ));
    for (const lane of lanes) {
        const specs = [];
        for (const containerType of CONTAINER_TYPES) {
            for (const sailingDate of daysIn(lane, today)) {
                const spec = { lane, containerType, sailingDate };
                const prices = matchingPrices(rates, spec);
                if (prices.length === 0) continue;
                const matches = collectMatches(rates, spec);
                if (matches.length !== prices.length) {
                    throw new ManagedAgentError(500, 'Matching prices and rate limits disagreed.');
                }
                specs.push({ ...spec, ...summarize(matches) });
            }
        }
        if (specs.length === 0) continue;
        specs.sort((left, right) => (
            left.containerType.localeCompare(right.containerType) || left.sailingDate.localeCompare(right.sailingDate)
        ));
        records.push({ lane, specs });
    }
    return records;
}

function coveredContainers(records) {
    const types = new Set();
    for (const record of records) {
        for (const spec of record.specs) types.add(spec.containerType);
    }
    return types;
}

function chooseRecords(random, records) {
    if (records.length < LANE_COUNT) {
        refuse(`Found ${records.length} lanes with a matching customer price; ${LANE_COUNT} are required.`);
    }
    const overCapable = records.filter(record => record.specs.some(spec => spec.overEligible));
    if (overCapable.length < OVER_COUNT) {
        refuse(`Found ${overCapable.length} lanes that qualify for an over-limit slot request; ${OVER_COUNT} are required.`);
    }
    const bookable = records.filter(record => record.specs.some(spec => spec.bookable));
    if (bookable.length < BOOKING_COUNT) {
        refuse(`Found ${bookable.length} lanes with a bookable customer rate; ${BOOKING_COUNT} are required.`);
    }
    const order = shuffle(random, records);
    const used = new Set();
    const over = [];
    const fit = [];
    const search = [];
    for (const record of order) {
        if (over.length >= OVER_COUNT) break;
        if (!record.specs.some(spec => spec.overEligible)) continue;
        over.push(record);
        used.add(record);
    }
    for (const record of order) {
        if (fit.length >= BOOKING_COUNT - OVER_COUNT) break;
        if (used.has(record) || !record.specs.some(spec => spec.bookable)) continue;
        fit.push(record);
        used.add(record);
    }
    for (const record of order) {
        if (search.length >= SEARCH_COUNT) break;
        if (used.has(record)) continue;
        search.push(record);
        used.add(record);
    }
    return { over, fit, search };
}

function assignSpecs(random, chosen) {
    const rows = [
        ...chosen.over.map(record => ({
            record,
            role: 'over_limit',
            spec: pickOne(random, record.specs.filter(spec => spec.overEligible))
        })),
        ...chosen.fit.map(record => ({
            record,
            role: 'booking',
            spec: pickOne(random, record.specs.filter(spec => spec.bookable))
        })),
        ...chosen.search.map(record => ({
            record,
            role: 'search',
            spec: pickOne(random, record.specs)
        }))
    ];
    return rows;
}

function placeSecondContainer(random, rows, records) {
    const covered = coveredContainers(records);
    if (covered.size < 2) return;
    const usedTypes = new Set(rows.map(row => row.spec.containerType));
    if (usedTypes.size >= 2) return;
    const missing = shuffle(random, [...covered].filter(type => !usedTypes.has(type)));
    const indexes = shuffle(random, rows.map((row, index) => index));
    for (const type of missing) {
        for (const index of indexes) {
            const row = rows[index];
            const predicate = row.role === 'over_limit'
                ? spec => spec.overEligible && spec.containerType === type
                : row.role === 'booking'
                    ? spec => spec.bookable && spec.containerType === type
                    : spec => spec.containerType === type;
            const specs = row.record.specs.filter(predicate);
            if (specs.length === 0) continue;
            row.spec = pickOne(random, specs);
            return;
        }
    }
    const used = new Set(rows.map(row => row.record));
    for (const type of missing) {
        const donor = records.find(record => !used.has(record) && record.specs.some(spec => spec.containerType === type));
        const search = rows.find(row => row.role === 'search');
        if (!donor || !search) continue;
        search.record = donor;
        search.spec = donor.specs.find(spec => spec.containerType === type);
        return;
    }
    refuse(`Found priced container types ${[...covered].join(', ')} but could not place two of them in ${LANE_COUNT} lanes.`);
}

function slotsFor(random, row) {
    if (row.role === 'search') return null;
    if (row.role === 'over_limit') {
        const room = Math.min(3, MAX_BOOKING_SLOTS - row.spec.laneMaxSlots);
        return row.spec.laneMaxSlots + 1 + Math.floor(unit(random) * room);
    }
    if (row.spec.laneMaxSlots == null) return 1 + Math.floor(unit(random) * 3);
    return 1 + Math.floor(unit(random) * row.spec.laneMaxSlots);
}

function bookableRow(row) {
    if (row.role === 'search' || row.slots == null) return 0;
    if (row.spec.laneMaxSlots == null) return row.slots;
    return Math.min(row.slots, row.spec.laneMaxSlots);
}

// The policy step accepts a total slots cap through 10000. Over-limit lanes keep
// their extra slots. Fit lanes ask for fewer, still inside 1..laneMaxSlots, when
// the formula bookableSlots - 3 would otherwise be refused.
function keepSlotsCapAcceptable(rows) {
    const bookable = () => rows.reduce((sum, row) => sum + bookableRow(row), 0);
    while (bookable() - 3 > TOTAL_SLOTS_CAP_MAX) {
        const fit = rows.find(row => row.role === 'booking' && row.slots > 1);
        if (!fit) {
            refuse(`The slots these rates can take would put the total slots cap above ${TOTAL_SLOTS_CAP_MAX}.`);
        }
        fit.slots -= 1;
    }
}

function assignVariety(random, rows) {
    const overPriority = shuffle(random, ['high', 'high', 'normal', 'normal', 'low', 'low']);
    const fitPriority = shuffle(random, [
        'high', 'high', 'high',
        'normal', 'normal', 'normal', 'normal', 'normal', 'normal', 'normal', 'normal',
        'low', 'low', 'low'
    ]);
    let overIndex = 0;
    let fitIndex = 0;
    for (const row of rows) {
        row.slots = slotsFor(random, row);
        if (row.role === 'over_limit') row.priority = overPriority[overIndex++];
        else if (row.role === 'booking') row.priority = fitPriority[fitIndex++];
        else row.priority = 'normal';
    }
    const flexPool = FLEX_DAYS.slice();
    while (flexPool.length < rows.length) flexPool.push(pickOne(random, FLEX_DAYS));
    const flexes = shuffle(random, flexPool);
    const alternatives = [true, false];
    while (alternatives.length < rows.length) alternatives.push(unit(random) < 0.5);
    const flags = shuffle(random, alternatives);
    const ordered = shuffle(random, rows);
    ordered.forEach((row, index) => {
        row.dateFlexDays = flexes[index];
        row.allowAlternatives = flags[index];
    });
    return ordered;
}

function csvField(value) {
    const text = value == null ? '' : String(value);
    if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
}

function cellsFor(row) {
    const booking = row.role !== 'search';
    const ceiling = booking ? String(Math.ceil(row.spec.highestPrice * 1.25)) : '';
    return {
        'Rate Type': row.spec.lane.rateType,
        'Origin Port': row.spec.lane.originPort,
        'Destination Port': row.spec.lane.destinationPort,
        'Sailing Date': row.spec.sailingDate,
        'Container Type': row.spec.containerType,
        Priority: row.priority,
        'Allow Alternatives': row.allowAlternatives ? 'yes' : 'no',
        'Date Flex Days': String(row.dateFlexDays),
        'Allow Booking': booking ? 'yes' : 'no',
        'Min Price': booking ? '0' : '',
        'Max Price': ceiling,
        Slots: booking ? String(row.slots) : '',
        'AI Slot Selection': booking ? 'yes' : 'no'
    };
}

function presentLane(row) {
    const cells = cellsFor(row);
    return {
        rateType: cells['Rate Type'],
        originPort: cells['Origin Port'],
        destinationPort: cells['Destination Port'],
        sailingDate: cells['Sailing Date'],
        containerType: cells['Container Type'],
        priority: cells.Priority,
        allowAlternatives: cells['Allow Alternatives'],
        dateFlexDays: cells['Date Flex Days'],
        allowBooking: cells['Allow Booking'],
        priceMin: cells['Min Price'],
        priceMax: cells['Max Price'],
        slots: cells.Slots,
        acceptMaxSlots: cells['AI Slot Selection'],
        kind: row.role,
        laneMaxSlots: row.spec.laneMaxSlots,
        highestPrice: row.spec.highestPrice
    };
}

function bookableOn(lane) {
    if (lane.kind === 'search') return 0;
    const slots = Number(lane.slots);
    if (lane.laneMaxSlots == null) return slots;
    return Math.min(slots, lane.laneMaxSlots);
}

function suggestedCaps(lanes) {
    const booking = lanes.filter(lane => lane.kind !== 'search');
    const requestedSlots = booking.reduce((sum, lane) => sum + Number(lane.slots), 0);
    const bookableSlots = booking.reduce((sum, lane) => sum + bookableOn(lane), 0);
    const bookedCost = booking.reduce((sum, lane) => sum + lane.highestPrice * bookableOn(lane), 0);
    return {
        totalSlotsCap: Math.max(1, bookableSlots - 3),
        totalSpendCap: Math.ceil(bookedCost * 1.25),
        requestedSlots,
        bookableSlots
    };
}

function csvText(lanes) {
    const lines = [COLUMN_NAMES.join(',')];
    for (const lane of lanes) {
        const cells = {
            'Rate Type': lane.rateType,
            'Origin Port': lane.originPort,
            'Destination Port': lane.destinationPort,
            'Sailing Date': lane.sailingDate,
            'Container Type': lane.containerType,
            Priority: lane.priority,
            'Allow Alternatives': lane.allowAlternatives,
            'Date Flex Days': lane.dateFlexDays,
            'Allow Booking': lane.allowBooking,
            'Min Price': lane.priceMin,
            'Max Price': lane.priceMax,
            Slots: lane.slots,
            'AI Slot Selection': lane.acceptMaxSlots
        };
        lines.push(COLUMN_NAMES.map(name => csvField(cells[name])).join(','));
    }
    return `${lines.join('\n')}\n`;
}

function buildLaneSample(userId, options = {}) {
    const actor = requireSampleActor(userId);
    const now = options.now || new Date();
    const today = now.toISOString().slice(0, 10);
    const { seed, random } = resolveSampleRandom(options);
    const records = laneRecords(actor, today);
    const chosen = chooseRecords(random, records);
    const drafted = assignSpecs(random, chosen);
    placeSecondContainer(random, drafted, records);
    const ordered = assignVariety(random, drafted);
    keepSlotsCapAcceptable(ordered);
    const lanes = ordered.map(presentLane);
    return {
        userId: actor.id,
        username: actor.username,
        displayName: actor.displayName || '',
        companyName: actor.company.fields.CompanyName || '',
        seed,
        today,
        lanes,
        suggested: suggestedCaps(lanes),
        csv: csvText(lanes)
    };
}

module.exports = {
    COLUMN_NAMES,
    buildLaneSample
};
