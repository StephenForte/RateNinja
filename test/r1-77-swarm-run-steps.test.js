'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { progressRun, browserLikeDom, nodeWithClass } = require('./helpers/r1-75');
const { agent, countedFromTables, readSteps, stepsRun } = require('./helpers/r1-77');

async function view(t) {
    const { renderRunDetail } = await import('../public/js/swarm/run-view.js');
    const dom = browserLikeDom(t);
    return { ...dom, draw: (run, options) => renderRunDetail(dom.host, run, options) };
}

async function stepsOf(run) {
    const { runSteps } = await import('../public/js/swarm/run-csv.js');
    return runSteps(run);
}

function byLabel(steps, label) {
    return steps.find(step => step.label === label);
}

function assertState(step, state) {
    assert.equal(step.state, state);
    assert.equal(step.stateWord, {
        waiting: 'waiting', active: 'in progress', done: 'done', stopped: 'stopped'
    }[state]);
}

function assertBar(bar, label, value, max) {
    assert.equal(bar.label, label);
    assert.equal(bar.value, value);
    assert.equal(bar.max, max);
    assert.ok(bar.max > 0);
    assert.ok(bar.value <= bar.max);
}

test('mid search shows the first-search step, a waiting booking step and the search bar', async () => {
    const agents = [];
    for (let position = 1; position <= 12; position += 1) {
        const status = position <= 9 ? 'completed' : 'running';
        agents.push(agent('search', position, 1, status, { rateId: position <= 4 ? `rate-${position}` : null }));
    }
    const run = stepsRun({ laneCount: 25, allow: () => true, agents });
    const viewModel = await stepsOf(run);
    assert.equal(viewModel.steps.map(step => step.label).join('|'), 'Search lanes|Request bookings|Summary');
    const search = byLabel(viewModel.steps, 'Search lanes');
    assertState(search, 'active');
    assert.equal(search.detail, '9 of 25');
    const bookings = byLabel(viewModel.steps, 'Request bookings');
    assertState(bookings, 'waiting');
    assert.equal(bookings.detail, '0 of 4');
    assertState(byLabel(viewModel.steps, 'Summary'), 'waiting');
    assert.equal(viewModel.now, 'Searching 3 lanes');
    assertBar(viewModel.bar, 'Searched 9 of 25 lanes', 9, 25);
});

test('a finished search with no booking yet restarts the bar at zero bookings', async () => {
    const agents = [];
    for (let position = 1; position <= 25; position += 1) {
        agents.push(agent('search', position, 1, 'completed', {
            rateId: position <= 12 ? `rate-${position}` : null
        }));
    }
    const run = stepsRun({ laneCount: 25, allow: index => index < 12, agents });
    const idle = await stepsOf(run);
    assertState(byLabel(idle.steps, 'Search lanes'), 'done');
    assert.equal(byLabel(idle.steps, 'Search lanes').detail, '25 of 25');
    assert.equal(idle.steps.some(step => step.label === 'Second searches'), false);
    const bookings = byLabel(idle.steps, 'Request bookings');
    assertState(bookings, 'active');
    assert.equal(bookings.detail, '0 of 12');
    assert.equal(idle.now, 'Master agent is deciding the next step');
    assertBar(idle.bar, 'Bookings tried 0 of 12 lanes', 0, 12);

    for (let position = 1; position <= 3; position += 1) {
        agents.push(agent('booking', position, 1, 'completed', { bookingRequestId: `br-${position}` }));
    }
    agents.push(agent('booking', 4, 1, 'running'));
    const underway = await stepsOf(run);
    assert.equal(byLabel(underway.steps, 'Request bookings').detail, '3 of 12');
    assertState(byLabel(underway.steps, 'Request bookings'), 'active');
    assert.equal(underway.now, 'Booking 1 lane');
    assertBar(underway.bar, 'Bookings tried 3 of 12 lanes', 3, 12);
});

test('a second search does not send finished first searches back to the search bar', async () => {
    const agents = [];
    for (let position = 1; position <= 25; position += 1) {
        agents.push(agent('search', position, 1, 'completed', {
            rateId: position <= 12 ? `rate-${position}` : null
        }));
    }
    agents.push(agent('search', 20, 2, 'running'));
    const run = stepsRun({ laneCount: 25, allow: index => index < 12, agents });
    const viewModel = await stepsOf(run);
    const search = byLabel(viewModel.steps, 'Search lanes');
    assertState(search, 'done');
    assert.equal(search.detail, '25 of 25');
    const second = byLabel(viewModel.steps, 'Second searches');
    assertState(second, 'active');
    assert.equal(second.detail, '0 of 1');
    assert.equal(viewModel.now, 'Searching 1 lane');
    assertBar(viewModel.bar, 'Bookings tried 0 of 12 lanes', 0, 12);
});

test('a booking can be in progress while first searches are still running', async () => {
    const agents = [
        agent('search', 1, 1, 'completed', { rateId: 'rate-1' }),
        agent('search', 2, 1, 'completed', { rateId: 'rate-2' }),
        agent('search', 3, 1, 'completed'),
        agent('search', 4, 1, 'running'),
        agent('search', 5, 1, 'running'),
        agent('booking', 1, 1, 'running')
    ];
    const run = stepsRun({ laneCount: 5, allow: () => true, agents });
    const viewModel = await stepsOf(run);
    assertState(byLabel(viewModel.steps, 'Search lanes'), 'active');
    assert.equal(byLabel(viewModel.steps, 'Search lanes').detail, '3 of 5');
    assertState(byLabel(viewModel.steps, 'Request bookings'), 'active');
    assert.equal(viewModel.now, 'Searching 2 lanes, Booking 1 lane');
    assertBar(viewModel.bar, 'Searched 3 of 5 lanes', 3, 5);
});

test('a completed run can finish booking short of every rate and still mark every step done', async () => {
    const agents = [];
    for (let position = 1; position <= 12; position += 1) {
        agents.push(agent('search', position, 1, 'completed', { rateId: `rate-${position}` }));
        if (position <= 7) agents.push(agent('booking', position, 1, 'completed', { bookingRequestId: `br-${position}` }));
    }
    agents.push(agent('search', 3, 2, 'completed', { rateId: 'rate-3b' }));
    const run = stepsRun({ status: 'completed', laneCount: 12, allow: () => true, agents });
    const viewModel = await stepsOf(run);
    assert.deepEqual(viewModel.steps.map(step => step.label), [
        'Search lanes', 'Second searches', 'Request bookings', 'Summary'
    ]);
    for (const step of viewModel.steps) assertState(step, 'done');
    assert.equal(byLabel(viewModel.steps, 'Request bookings').detail, '7 of 12');
    assert.equal(viewModel.now, null);
    assertBar(viewModel.bar, 'Bookings tried 7 of 12 lanes', 7, 12);
});

test('a completed run with no booking lanes keeps the search bar full and omits booking', async () => {
    const agents = [1, 2, 3, 4].map(position => agent('search', position, 1, 'completed', { rateId: `rate-${position}` }));
    const run = stepsRun({ status: 'completed', laneCount: 4, allow: () => false, agents });
    const viewModel = await stepsOf(run);
    assert.equal(viewModel.steps.some(step => step.label === 'Request bookings'), false);
    assertState(byLabel(viewModel.steps, 'Search lanes'), 'done');
    assert.equal(byLabel(viewModel.steps, 'Search lanes').detail, '4 of 4');
    assertState(byLabel(viewModel.steps, 'Summary'), 'done');
    assert.equal(viewModel.now, null);
    assertBar(viewModel.bar, 'Searched 4 of 4 lanes', 4, 4);
});

test('booking lanes with no rate say so and leave the bar on the search', async t => {
    const agents = [1, 2, 3].map(position => agent('search', position, 1, 'completed'));
    const noneYet = stepsRun({ laneCount: 3, allow: () => true, agents });
    const open = await stepsOf(noneYet);
    assert.equal(byLabel(open.steps, 'Request bookings').detail, 'no lane has a rate to book');
    assertState(byLabel(open.steps, 'Request bookings'), 'active');
    assertBar(open.bar, 'Searched 3 of 3 lanes', 3, 3);
    const { draw, host } = await view(t);
    draw(noneYet);
    assert.equal(
        readSteps(host).find(step => step.words.startsWith('Request bookings')).words,
        'Request bookings no lane has a rate to book'
    );
    const meter = nodeWithClass(host, 'swarm-run-progress').children.find(node => node.tag === 'progress');
    assert.equal(meter.attributes['aria-label'], 'Searched 3 of 3 lanes');
    assert.equal(meter.value, 3);
    assert.equal(meter.max, 3);

    agents[0].rateId = 'rate-1';
    const grown = await stepsOf(noneYet);
    assert.equal(byLabel(grown.steps, 'Request bookings').detail, '0 of 1');
    assertBar(grown.bar, 'Bookings tried 0 of 1 lanes', 0, 1);
});

test('cancelling mid search and failing mid booking stop only the step in progress', async () => {
    const searching = [];
    for (let position = 1; position <= 9; position += 1) searching.push(agent('search', position, 1, 'completed'));
    for (let position = 10; position <= 12; position += 1) searching.push(agent('search', position, 1, 'running'));
    const cancelled = await stepsOf(stepsRun({ status: 'cancelled', laneCount: 25, allow: () => true, agents: searching }));
    assertState(byLabel(cancelled.steps, 'Search lanes'), 'stopped');
    assert.equal(byLabel(cancelled.steps, 'Search lanes').detail, '9 of 25');
    assert.equal(cancelled.steps.some(step => step.label === 'Second searches'), false);
    assertState(byLabel(cancelled.steps, 'Request bookings'), 'waiting');
    assertState(byLabel(cancelled.steps, 'Summary'), 'waiting');
    assert.equal(cancelled.now, null);
    assertBar(cancelled.bar, 'Searched 9 of 25 lanes', 9, 25);

    const booking = [];
    for (let position = 1; position <= 12; position += 1) {
        booking.push(agent('search', position, 1, 'completed', { rateId: `rate-${position}` }));
    }
    for (let position = 1; position <= 3; position += 1) {
        booking.push(agent('booking', position, 1, 'completed', { bookingRequestId: `br-${position}` }));
    }
    booking.push(agent('booking', 4, 1, 'running'));
    const failed = await stepsOf(stepsRun({
        status: 'failed', laneCount: 12, allow: () => true, agents: booking, failureReason: 'Synthetic failure.'
    }));
    assertState(byLabel(failed.steps, 'Search lanes'), 'done');
    assertState(byLabel(failed.steps, 'Request bookings'), 'stopped');
    assert.equal(byLabel(failed.steps, 'Request bookings').detail, '3 of 12');
    assertState(byLabel(failed.steps, 'Summary'), 'waiting');
    assert.equal(failed.now, null);
    assertBar(failed.bar, 'Bookings tried 3 of 12 lanes', 3, 12);
});

test('agents closed with the run leave the step that was underway stopped', async () => {
    const ended = '2026-11-30T09:20:00.000Z';
    const earlier = '2026-11-30T09:10:00.000Z';
    const cancelAgents = [1, 2, 3, 4].map(position => agent('search', position, 1, 'cancelled', { finishedAt: ended }));
    const cancelled = await stepsOf(stepsRun({
        status: 'cancelled', laneCount: 4, allow: () => true, agents: cancelAgents, finishedAt: ended
    }));
    assertState(byLabel(cancelled.steps, 'Search lanes'), 'stopped');
    assert.equal(byLabel(cancelled.steps, 'Search lanes').detail, '4 of 4');
    assertState(byLabel(cancelled.steps, 'Request bookings'), 'waiting');
    assert.equal(cancelled.now, null);
    assertBar(cancelled.bar, 'Searched 4 of 4 lanes', 4, 4);

    const failAgents = [
        agent('search', 1, 1, 'completed', { rateId: 'rate-1', finishedAt: earlier }),
        agent('search', 1, 2, 'failed', { finishedAt: ended }),
        agent('booking', 1, 1, 'failed', { finishedAt: ended })
    ];
    const failed = await stepsOf(stepsRun({
        status: 'failed', laneCount: 1, allow: () => true, agents: failAgents, finishedAt: ended
    }));
    assertState(byLabel(failed.steps, 'Search lanes'), 'done');
    assertState(byLabel(failed.steps, 'Second searches'), 'stopped');
    assert.equal(byLabel(failed.steps, 'Second searches').detail, '1 of 1');
    assertState(byLabel(failed.steps, 'Request bookings'), 'stopped');
    assertState(byLabel(failed.steps, 'Summary'), 'waiting');

    const lastBooking = [
        agent('search', 1, 1, 'completed', { rateId: 'rate-1', finishedAt: earlier }),
        agent('booking', 1, 1, 'failed', { finishedAt: ended })
    ];
    const closedBooking = await stepsOf(stepsRun({
        status: 'failed', laneCount: 1, allow: () => true, agents: lastBooking, finishedAt: ended
    }));
    assertState(byLabel(closedBooking.steps, 'Request bookings'), 'stopped');
    assert.equal(byLabel(closedBooking.steps, 'Request bookings').detail, '1 of 1');

    const earlierBooking = [
        agent('search', 1, 1, 'completed', { rateId: 'rate-1', finishedAt: earlier }),
        agent('booking', 1, 1, 'failed', { finishedAt: earlier })
    ];
    const alreadyFinished = await stepsOf(stepsRun({
        status: 'failed', laneCount: 1, allow: () => true, agents: earlierBooking, finishedAt: ended
    }));
    assertState(byLabel(alreadyFinished.steps, 'Request bookings'), 'done');

    const interrupted = await stepsOf(stepsRun({
        status: 'interrupted',
        laneCount: 2,
        allow: () => false,
        agents: [agent('search', 1, 1, 'failed', { finishedAt: ended })],
        finishedAt: ended
    }));
    assertState(byLabel(interrupted.steps, 'Search lanes'), 'stopped');
    assert.equal(byLabel(interrupted.steps, 'Search lanes').detail, '1 of 2');
    assert.equal(interrupted.steps.some(step => step.state === 'active'), false);
    assert.equal(interrupted.now, null);
});

test('a rate on a lane that cannot book is outside Y, and a second search can bring a lane in', async () => {
    const agents = [
        agent('search', 1, 1, 'completed', { rateId: 'kept-out' }),
        agent('search', 2, 1, 'completed'),
        agent('search', 2, 2, 'completed', { rateId: 'found-later' }),
        agent('booking', 2, 1, 'failed')
    ];
    const run = stepsRun({
        laneCount: 2,
        allow: index => index === 1,
        agents
    });
    const viewModel = await stepsOf(run);
    assert.equal(byLabel(viewModel.steps, 'Request bookings').detail, '1 of 1');
    assert.equal(byLabel(viewModel.steps, 'Second searches').detail, '1 of 1');
    assertState(byLabel(viewModel.steps, 'Second searches'), 'done');
    assertState(byLabel(viewModel.steps, 'Search lanes'), 'done');
});

test('rendered step numbers match the lane table and the agent table', async t => {
    const { draw, host } = await view(t);
    const mid = [];
    for (let position = 1; position <= 12; position += 1) {
        mid.push(agent('search', position, 1, position <= 9 ? 'completed' : 'running', {
            rateId: position <= 4 ? `rate-${position}` : null
        }));
    }
    const trap = [];
    for (let position = 1; position <= 25; position += 1) {
        trap.push(agent('search', position, 1, 'completed', { rateId: position <= 12 ? `rate-${position}` : null }));
    }
    trap.push(agent('search', 20, 2, 'running'));
    const mixed = [
        agent('search', 1, 1, 'completed', { rateId: 'kept-out' }),
        agent('search', 2, 1, 'completed'),
        agent('search', 2, 2, 'completed', { rateId: 'found-later' }),
        agent('booking', 2, 1, 'failed')
    ];
    const runs = [
        stepsRun({ laneCount: 25, allow: () => true, agents: mid }),
        stepsRun({ laneCount: 25, allow: index => index < 12, agents: trap }),
        stepsRun({ laneCount: 2, allow: index => index === 1, agents: mixed })
    ];
    for (const run of runs) {
        draw(run);
        const steps = readSteps(host);
        const counted = countedFromTables(host);
        const search = steps.find(step => step.words.startsWith('Search lanes'));
        assert.equal(search.words, `Search lanes ${counted.S} of ${counted.N}`);
        const second = steps.find(step => step.words.startsWith('Second searches'));
        if (counted.R >= 1) assert.equal(second.words, `Second searches ${counted.Rf} of ${counted.R}`);
        else assert.equal(second, undefined);
        const bookings = steps.find(step => step.words.startsWith('Request bookings'));
        if (counted.bookingStep) {
            const detail = counted.Y === 0 && counted.S === counted.N
                ? 'no lane has a rate to book'
                : `${counted.X} of ${counted.Y}`;
            assert.equal(bookings.words, `Request bookings ${detail}`);
        } else {
            assert.equal(bookings, undefined);
        }
    }
});

test('each rendered step carries its state as a class and as a word', async t => {
    const { draw, host } = await view(t);
    const agents = [agent('search', 1, 1, 'running'), agent('search', 2, 2, 'running')];
    const check = (present) => {
        const steps = readSteps(host);
        for (const state of present) assert.ok(steps.some(step => step.state === state));
        for (const step of steps) {
            assert.ok(step.className.split(/\s+/).includes(`swarm-run-step-${step.state}`));
            assert.ok(step.text.includes(step.word));
        }
        for (const item of nodeWithClass(host, 'swarm-run-steps').children) {
            const mark = item.children.find(node => String(node.className).includes('swarm-run-step-mark'));
            assert.equal(mark.attributes['aria-hidden'], 'true');
            assert.equal(mark.textContent, '');
        }
    };
    draw(stepsRun({ laneCount: 4, allow: () => true, agents }));
    check(['active', 'waiting']);
    draw(stepsRun({ status: 'cancelled', laneCount: 4, allow: () => true, agents }));
    check(['stopped', 'waiting']);
    draw(stepsRun({
        status: 'completed',
        laneCount: 1,
        allow: () => false,
        agents: [agent('search', 1, 1, 'completed')]
    }));
    check(['done']);
    assert.ok(readSteps(host).every(step => step.state === 'done'));
});

test('the R1-75 count lines stay the same for the running and completed fixtures', async t => {
    const { draw, host } = await view(t);
    const countsOf = () => nodeWithClass(host, 'swarm-run-progress-counts').children.map(node => node.textContent);
    draw(progressRun());
    assert.deepEqual(countsOf(), ['Searching 3', 'Waiting 13', 'Rate found 6', 'No rate 2', 'Failed 1', 'Bookings requested 2']);
    const run = progressRun();
    run.status = 'completed';
    run.agents = run.agents.filter(item => item.status !== 'running');
    run.agents.push({ role: 'search', lanePosition: 10, attempt: 1, status: 'cancelled' });
    draw(run);
    assert.deepEqual(countsOf(), ['Searching 0', 'Waiting 0', 'Rate found 6', 'No rate 2', 'Failed 1', 'Bookings requested 2']);
});

test('customer and admin detail options both render the steps', async t => {
    const { draw, host } = await view(t);
    const run = stepsRun({
        laneCount: 2,
        allow: () => true,
        agents: [agent('search', 1, 1, 'running')]
    });
    draw(run, { showSwarmName: true, onCancel() {} });
    assert.ok(nodeWithClass(host, 'swarm-run-steps'));
    assert.equal(nodeWithClass(host, 'swarm-input-tokens'), undefined);
    assert.equal(nodeWithClass(host, 'swarm-run-now').textContent, 'Searching 1 lane');
    draw(run, { showTokens: true });
    assert.ok(nodeWithClass(host, 'swarm-run-steps'));
    assert.equal(nodeWithClass(host, 'swarm-input-tokens').textContent, '111');
    assert.equal(nodeWithClass(host, 'swarm-output-tokens').textContent, '222');
    assert.equal(host.children[1].className, 'swarm-run-progress');
    assert.equal(host.children[2].tag, 'dl');
});

test('building the steps leaves the CSV bytes alone', async () => {
    const { laneResultsCsv, runSteps } = await import('../public/js/swarm/run-csv.js');
    const run = progressRun();
    const before = laneResultsCsv(run);
    runSteps(run);
    assert.equal(laneResultsCsv(run), before);
});
