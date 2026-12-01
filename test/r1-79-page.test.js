'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { walk } = require('./helpers/r1-63');
const { browserLikeDom, nodeWithClass, tableRows } = require('./helpers/r1-75');
const { agent, stepsRun } = require('./helpers/r1-77');

async function draw(t, run) {
    const { renderRunDetail } = await import('../public/js/swarm/run-view.js');
    const dom = browserLikeDom(t);
    renderRunDetail(dom.host, run, { time: { timeZone: 'UTC' } });
    return dom.host;
}

function laneBooking(host, position) {
    const row = tableRows(host).find(item => item.children[0].textContent === String(position));
    return row.children[7];
}

function searched(position, rateId = `rate-${position}`) {
    return agent('search', position, 1, 'completed', { rateId });
}

test('notes stay hidden until one exists, and markup is text', async t => {
    const { laneResultsCsv } = await import('../public/js/swarm/run-csv.js');
    const agents = [searched(1), agent('booking', 1, 1, 'completed', { bookingRequestId: 'br-1' })];
    const bare = stepsRun({ laneCount: 1, allow: () => true, agents });
    delete bare.notes;
    delete bare.refusedBookings;
    const hidden = await draw(t, bare);
    assert.equal(nodeWithClass(hidden, 'swarm-run-notes'), undefined);
    assert.equal(walk(hidden).some(node => node.tag === 'b'), false);

    bare.notes = [];
    bare.refusedBookings = [];
    const empty = await draw(t, bare);
    assert.equal(nodeWithClass(empty, 'swarm-run-notes'), undefined);
    assert.equal(laneBooking(empty, 1).textContent, 'Requested, 0 slots Booking requests');

    const marked = '<b>keep</b>\nsecond line';
    bare.notes = [
        { at: '2026-12-01T15:00:00.000Z', note: marked },
        { at: '2026-12-01T16:00:00.000Z', note: 'later' }
    ];
    const shown = await draw(t, bare);
    const section = nodeWithClass(shown, 'swarm-run-notes');
    assert.equal(section.children[0].textContent, 'Master agent notes');
    const items = nodeWithClass(shown, 'swarm-notes-list').children;
    assert.deepEqual(items.map(item => item.children[1].textContent), [marked, 'later']);
    assert.equal(items[0].children[0].attributes.datetime, '2026-12-01T15:00:00.000Z');
    assert.equal(items[0].children[0].attributes.title, '2026-12-01T15:00:00.000Z');
    assert.ok(items[0].children[0].textContent);
    assert.equal(walk(shown).some(node => node.tag === 'b'), false);
    assert.equal(nodeWithClass(shown, 'swarm-agent-table').children
        .find(node => node.tag === 'tbody').children.length, agents.length);
    const csv = laneResultsCsv(bare);
    delete bare.notes;
    delete bare.refusedBookings;
    assert.equal(laneResultsCsv(bare), csv);
});

test('a refusal with no booking agent shows Not booked and plain words', async t => {
    const agents = [1, 2, 3, 4].map(position => searched(position));
    agents.push(agent('booking', 4, 1, 'completed', { report: 'Booked nothing' }));
    const run = stepsRun({
        laneCount: 4,
        allow: () => true,
        agents,
        refusedBookings: [
            { at: '2026-12-01T15:00:00.000Z', lanePosition: 1, rateId: 'rate-1', reason: 'slots_cap' },
            { at: '2026-12-01T15:01:00.000Z', lanePosition: 2, rateId: 'rate-2', reason: 'spend_cap' },
            { at: '2026-12-01T15:02:00.000Z', lanePosition: 3, rateId: 'rate-3', reason: 'price_out_of_range' },
            { at: '2026-12-01T15:03:00.000Z', lanePosition: 3, rateId: null, reason: 'rate_not_reported' },
            { at: '2026-12-01T15:04:00.000Z', lanePosition: 4, rateId: 'rate-4', reason: 'spend_cap' }
        ]
    });
    const host = await draw(t, run);
    const words = position => laneBooking(host, position).textContent;
    assert.equal(words(1), 'Not booked total slots cap reached');
    assert.equal(words(2), 'Not booked total spend cap reached');
    assert.equal(words(3), 'Not booked booking was refused');
    assert.equal(words(4), 'Not booked');
    assert.equal(laneBooking(host, 1).children[0].textContent, 'Not booked');
    assert.equal(laneBooking(host, 1).children[0].className, 'agent-status');
});

test('runSteps counts a refusal as tried and can fill the bar', async () => {
    const { runSteps, laneResultsCsv } = await import('../public/js/swarm/run-csv.js');
    const agents = [1, 2, 3].map(position => searched(position));
    agents.push(agent('booking', 1, 1, 'completed', { bookingRequestId: 'br-1' }));
    const run = stepsRun({
        laneCount: 3,
        allow: () => true,
        agents,
        refusedBookings: [
            { at: '2026-12-01T15:00:00.000Z', lanePosition: 2, rateId: 'rate-2', reason: 'slots_cap' },
            { at: '2026-12-01T15:01:00.000Z', lanePosition: 2, rateId: 'rate-2', reason: 'slots_cap' },
            { at: '2026-12-01T15:02:00.000Z', lanePosition: 3, rateId: 'rate-3', reason: 'spend_cap' },
            { at: '2026-12-01T15:03:00.000Z', lanePosition: 9, rateId: null, reason: 'lane_not_found' }
        ]
    });
    const before = laneResultsCsv(run);
    const view = runSteps(run);
    assert.equal(laneResultsCsv(run), before);
    const bookings = view.steps.find(step => step.label === 'Request bookings');
    assert.equal(bookings.detail, '3 of 3, 2 refused');
    assert.equal(bookings.state, 'done');
    assert.equal(view.bar.label, 'Bookings tried 3 of 3 lanes');
    assert.equal(view.bar.value, 3);
    assert.equal(view.bar.max, 3);

    const open = stepsRun({
        laneCount: 2,
        allow: () => true,
        agents: [searched(1), searched(2), agent('booking', 1, 1, 'running')],
        refusedBookings: [
            { at: '2026-12-01T15:00:00.000Z', lanePosition: 2, rateId: 'rate-2', reason: 'spend_cap' }
        ]
    });
    const underway = runSteps(open);
    const step = underway.steps.find(item => item.label === 'Request bookings');
    assert.equal(step.detail, '1 of 2, 1 refused');
    assert.equal(step.state, 'active');
    assert.equal(underway.bar.value, 1);
    assert.equal(underway.bar.max, 2);

    const booked = stepsRun({
        laneCount: 1,
        allow: () => true,
        agents: [searched(1), agent('booking', 1, 1, 'completed', { bookingRequestId: 'br-1' })],
        refusedBookings: [
            { at: '2026-12-01T15:04:00.000Z', lanePosition: 1, rateId: 'rate-1', reason: 'already_booked' }
        ]
    });
    const retry = runSteps(booked).steps.find(item => item.label === 'Request bookings');
    assert.equal(retry.detail, '1 of 1');
    assert.equal(retry.state, 'done');

    const started = stepsRun({
        laneCount: 1,
        allow: () => true,
        agents: [searched(1), agent('booking', 1, 1, 'running')],
        refusedBookings: [
            { at: '2026-12-01T15:04:00.000Z', lanePosition: 1, rateId: 'rate-1', reason: 'booking_agent_already_started' }
        ]
    });
    const live = runSteps(started);
    const liveStep = live.steps.find(item => item.label === 'Request bookings');
    assert.equal(liveStep.detail, '0 of 1');
    assert.equal(liveStep.state, 'active');
    assert.equal(live.bar.value, 0);
});
