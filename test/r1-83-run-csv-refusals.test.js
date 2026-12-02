'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseRunCsv } = require('./helpers/r1-73');
const { browserLikeDom, tableRows } = require('./helpers/r1-75');

const started = '2026-11-23T15:04:17.000Z';

// Byte-for-byte file from the R1-73 lane table fixture, captured on 6f94558
// before this task. A run with no refusedBookings must keep producing it.
const R1_73_CSV = '\uFEFF#,Rate Type,Origin,Destination,Sailing Date,Container,Priority,Search,Price USD,Booking,Slots Requested,Booking Request Id,Result\r\n'
    + '1,Port,SHA,LAX,2026-12-01,40HC,normal,Rate found,12574.25,"Requested, 2 slots",2,br-1,"found 12574.25\nbooked it"\r\n'
    + '2,Port,SHA,LAX,2026-12-01,40HC,normal,Rate found,100,Not booked,,,"second rate\nleft open"\r\n'
    + '3,Port,SHA,LAX,2026-12-01,40HC,normal,Failed,,Not allowed,,,search broke\r\n'
    + '4,Port,SHA,LAX,2026-12-01,40HC,normal,No rate,,Not attempted,,,nothing\r\n'
    + '5,Port,SHA,LAX,2026-12-01,40HC,normal,Not searched,,Not attempted,,,\r\n';

function lane(position, overrides = {}) {
    return {
        position,
        rateType: 'Port',
        originPort: 'SHA',
        destinationPort: 'LAX',
        sailingDate: '2026-12-01',
        containerType: '40HC',
        priority: 'normal',
        allowBookingRequest: true,
        ...overrides
    };
}

function agent(overrides) {
    return {
        role: 'search',
        lanePosition: 1,
        attempt: 1,
        status: 'completed',
        report: '',
        rateId: null,
        price: null,
        slots: null,
        bookingRequestId: null,
        ...overrides
    };
}

function run(overrides = {}) {
    return {
        id: 'run-1',
        swarmName: 'North',
        status: 'completed',
        startedAt: started,
        agents: [],
        lanes: [lane(1)],
        ...overrides
    };
}

function r173Record() {
    const lanes = [
        lane(1, { allowBookingRequest: true }),
        lane(2, { allowBookingRequest: true }),
        lane(3, { allowBookingRequest: false }),
        lane(4, { allowBookingRequest: true }),
        lane(5, { allowBookingRequest: true })
    ];
    const agents = [
        agent({ lanePosition: 1, rateId: 'rate-1', price: 12574.25, report: 'found 12574.25' }),
        agent({ role: 'booking', lanePosition: 1, bookingRequestId: 'br-1', slots: 2, report: 'booked it' }),
        agent({ lanePosition: 2, rateId: 'rate-2', price: 100, report: 'second rate' }),
        agent({ role: 'booking', lanePosition: 2, status: 'completed', report: 'left open' }),
        agent({ lanePosition: 3, status: 'failed', report: 'search broke' }),
        agent({ lanePosition: 4, report: 'nothing' })
    ];
    return run({ lanes, agents });
}

function refusal(position, reason, at) {
    return {
        at,
        lanePosition: position,
        rateId: `rate-${position}`,
        reason
    };
}

function dataRows(text) {
    const rows = parseRunCsv(text);
    assert.equal(rows[0].length, 13);
    for (const row of rows) assert.equal(row.length, 13);
    return rows.slice(1);
}

function bookingOf(text, position) {
    const row = dataRows(text).find(item => item[0] === String(position));
    return row[9];
}

test('a refused lane names the latest reason, and other lanes stay put', async () => {
    const { bookingLabel, laneResultsCsv, laneResultsFilename, refusalWords } = await import('../public/js/swarm/run-csv.js');
    const lanes = [1, 2, 3, 4, 5, 6, 7].map(position => lane(position, {
        allowBookingRequest: position !== 6
    }));
    const agents = [1, 2, 3, 4, 5, 6, 7].map(position => agent({
        lanePosition: position,
        rateId: `rate-${position}`,
        price: 100 + position,
        report: `found ${position}`
    }));
    agents.push(agent({
        role: 'booking',
        lanePosition: 5,
        bookingRequestId: 'br-5',
        slots: 2,
        report: 'booked 5'
    }));
    const bare = run({ lanes, agents });
    const before = laneResultsCsv(bare);
    const refused = run({
        lanes,
        agents,
        refusedBookings: [
            refusal(1, 'slots_cap', '2026-12-01T15:00:00.000Z'),
            refusal(2, 'spend_cap', '2026-12-01T15:01:00.000Z'),
            refusal(3, 'slots_cap', '2026-12-01T15:02:00.000Z'),
            refusal(3, 'price_out_of_range', '2026-12-01T15:03:00.000Z'),
            refusal(4, 'price_out_of_range', '2026-12-01T15:04:00.000Z'),
            refusal(4, 'rate_not_reported', '2026-12-01T15:05:00.000Z'),
            refusal(4, '=HYPERLINK("http://example.test"), "quoted"', '2026-12-01T15:06:00.000Z'),
            refusal(5, 'slots_cap', '2026-12-01T15:07:00.000Z'),
            refusal(6, 'spend_cap', '2026-12-01T15:08:00.000Z'),
            refusal(9, 'slots_cap', '2026-12-01T15:09:00.000Z')
        ]
    });
    const text = laneResultsCsv(refused);
    assert.equal(bookingOf(text, 1), `Not booked: ${refusalWords('slots_cap')}`);
    assert.equal(bookingOf(text, 2), 'Not booked: total spend cap reached');
    assert.equal(bookingOf(text, 3), 'Not booked: price outside your range');
    assert.equal(bookingOf(text, 4), 'Not booked: booking was refused');
    assert.equal(bookingOf(text, 5), 'Requested, 2 slots');
    assert.equal(bookingOf(text, 6), 'Not allowed');
    assert.equal(bookingOf(text, 7), 'Not attempted');
    assert.equal(text.includes('=HYPERLINK'), false);
    assert.equal(text.includes('rate_not_reported'), false);
    assert.equal(text.includes(',Not booked: booking was refused,'), true);
    assert.equal(text.charCodeAt(0), 0xFEFF);
    assert.equal(text.includes('\r\n'), true);
    assert.equal(laneResultsFilename(refused), laneResultsFilename(bare));

    const previous = dataRows(before);
    const next = dataRows(text);
    next.forEach((row, index) => {
        row.forEach((cell, column) => {
            if (column === 9 && [1, 2, 3, 4].includes(index + 1)) return;
            assert.equal(cell, previous[index][column]);
        });
    });

    assert.deepEqual(bookingLabel(lanes[0], null), { text: 'Not attempted', link: false });
    assert.equal(bookingLabel(lanes[4], agents.at(-1)).text, 'Requested, 2 slots');
    assert.equal(bookingLabel(lanes[5], null).text, 'Not allowed');
});

test('a run with no refused bookings matches the R1-73 file byte for byte', async () => {
    const { laneResultsCsv } = await import('../public/js/swarm/run-csv.js');
    const record = r173Record();
    assert.equal(Object.hasOwn(record, 'refusedBookings'), false);
    assert.equal(laneResultsCsv(record), R1_73_CSV);

    const empty = { ...record, refusedBookings: [] };
    assert.equal(laneResultsCsv(empty), R1_73_CSV);

    const absent = { ...empty };
    delete absent.refusedBookings;
    assert.equal(laneResultsCsv(absent), laneResultsCsv(empty));
    assert.equal(laneResultsCsv(absent), R1_73_CSV);
});

test('the page and the CSV use one set of words for the same refusal', async t => {
    const { renderRunDetail } = await import('../public/js/swarm/run-view.js');
    const { laneResultsCsv, refusalWords } = await import('../public/js/swarm/run-csv.js');
    const record = run({
        lanes: [lane(1), lane(2), lane(3)],
        agents: [1, 2, 3].map(position => agent({ lanePosition: position, rateId: `rate-${position}` })),
        refusedBookings: [
            refusal(1, 'slots_cap', '2026-12-01T15:00:00.000Z'),
            refusal(2, 'spend_cap', '2026-12-01T15:00:00.000Z'),
            refusal(2, 'slots_cap', '2026-12-01T16:00:00.000Z'),
            refusal(3, 'price_out_of_range', '2026-12-01T15:00:00.000Z')
        ]
    });
    const dom = browserLikeDom(t);
    renderRunDetail(dom.host, record, { time: { timeZone: 'UTC' } });
    const text = laneResultsCsv(record);
    for (const [position, reason] of [[1, 'slots_cap'], [2, 'slots_cap'], [3, 'price_out_of_range']]) {
        const row = tableRows(dom.host).find(item => item.children[0].textContent === String(position));
        const cell = row.children[7];
        const words = cell.children.find(node => node.className === 'swarm-refusal-reason').textContent;
        assert.equal(words, refusalWords(reason));
        assert.equal(cell.children[0].textContent, 'Not booked');
        assert.equal(cell.textContent, `Not booked ${words}`);
        assert.equal(bookingOf(text, position), `Not booked: ${words}`);
    }
});
