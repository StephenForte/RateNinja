'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { click, control, element, hiddenDeep, install, lanes, options, walk } = require('./helpers/r1-63');
const { clickToolbarAdd } = require('./helpers/r1-71');

const customer = { signedIn: true, systemAdmin: false };
const admin = { signedIn: true, systemAdmin: true };
const HEADER = [
    'Rate Type', 'Origin Port', 'Destination Port', 'Sailing Date', 'Container Type',
    'Priority', 'Allow Alternatives', 'Date Flex Days', 'Allow Booking',
    'Min Price', 'Max Price', 'Slots', 'AI Slot Selection'
];

function csvRow(booking) {
    if (!booking) return ['Port', 'SHA', 'LAX', '2026-11-22', '40HC', 'normal', 'no', '0', 'no', '', '', '', ''].join(',');
    return ['Port', 'SHA', 'LAX', '2026-11-22', '40HC', 'high', 'yes', '3', 'yes', '0', '120', '3', 'yes'].join(',');
}

function sampleCsv() {
    const rows = [];
    for (let index = 0; index < 20; index += 1) rows.push(csvRow(true));
    for (let index = 0; index < 5; index += 1) rows.push(csvRow(false));
    return `${HEADER.join(',')}\n${rows.join('\n')}\n`;
}

function samplePayload(csv = sampleCsv()) {
    return {
        csv,
        lanes: [],
        suggested: { totalSpendCap: 1800, totalSlotsCap: 40, requestedSlots: 60, bookableSlots: 40 }
    };
}

function priceValue(value) {
    if (typeof value === 'string' && value.trim() === '') return null;
    if (value == null) return null;
    const price = Number(value);
    return Number.isFinite(price) ? price : null;
}

function laneBody(lane) {
    const booking = lane.allowBookingRequest === true;
    return {
        rateType: lane.rateType,
        originPort: lane.originPort,
        destinationPort: lane.destinationPort,
        sailingDate: lane.sailingDate,
        containerType: lane.containerType,
        allowAlternativeRoutes: lane.allowAlternativeRoutes === true,
        allowBookingRequest: booking,
        priceMin: booking ? priceValue(lane.priceMin) : null,
        priceMax: booking ? priceValue(lane.priceMax) : null,
        bookingSlots: booking ? Number(lane.bookingSlots) : null,
        acceptMaxSlots: booking && lane.acceptMaxSlots === true,
        priority: lane.priority,
        dateFlexDays: lane.dateFlexDays
    };
}

function fact(root, term) {
    const label = walk(root).find(node => node.tag === 'dt' && node.textContent === term && !hiddenDeep(node));
    assert.ok(label, term);
    return label.parent.children[label.parent.children.indexOf(label) + 1].textContent;
}

function visibleStep(root) {
    const panel = walk(root).find(node => String(node.className).startsWith('swarm-step swarm-step-') && !node.hidden);
    return panel ? panel.className : '';
}

async function mountDemo(t, { permissions = customer, demo = true, respond, sample } = {}) {
    install(t);
    const calls = [];
    const plan = { release: null, ...(sample || { mode: 'ok', status: 200, payload: samplePayload() }) };
    t.mock.method(global, 'fetch', async (path, init) => {
        const method = init?.method || 'GET';
        const body = init?.body ? JSON.parse(init.body) : undefined;
        const call = { path: String(path), method, body };
        calls.push(call);
        if (call.path === '/api/swarm/demo/lane-sample') {
            if (plan.mode === 'hold') {
                return new Promise(resolve => {
                    plan.release = () => resolve(Response.json(plan.payload));
                });
            }
            if (plan.status !== 200) return Response.json({ error: plan.error }, { status: plan.status });
            return Response.json(plan.payload);
        }
        return respond(call);
    });
    const container = element('main');
    const { mount, unmount } = await import('../public/js/swarm/page.js');
    const outcome = await mount(container, { permissions, ...(demo ? { demo: true } : {}) });
    t.after(unmount);
    return { calls, container, outcome, plan };
}

function enabledRespond(extra) {
    return call => {
        if (call.path === '/api/swarm/access') return Response.json({ enabled: true });
        if (call.path === '/api/swarms' && call.method === 'GET') return Response.json({ swarms: [] });
        if (call.path === '/api/managed-agents/options') return Response.json(options);
        if (call.path === '/api/swarm-runs') return Response.json({ runs: [] });
        if (extra) return extra(call);
        return Response.json({ error: `unexpected ${call.method} ${call.path}` }, { status: 500 });
    };
}

async function openStep2(container, name = 'North demo', instructions = 'Hold the demo') {
    await click(container, 'New swarm');
    control(container, 'Name').value = name;
    control(container, 'Instructions').value = instructions;
    await click(container, 'Next');
}

function buttonText(root, text) {
    return walk(root).some(node => node.tag === 'button' && node.textContent === text);
}

async function settle(pending) {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    pending.catch(() => {});
}

describe('R1-92 demo wizard', { concurrency: false }, () => {
    test('refuses the demo screen for an admin, a disabled company, and a failed access read', async t => {
        const adminUi = await mountDemo(t, {
            permissions: admin,
            respond() { throw new Error('admin should not read'); }
        });
        assert.deepEqual(adminUi.outcome, { unavailable: true });
        assert.equal(adminUi.container.children.length, 0);
        assert.equal(buttonText(adminUi.container, 'New swarm'), false);
        assert.equal(adminUi.calls.length, 0);

        const locked = await mountDemo(t, {
            respond: () => Response.json({ enabled: false })
        });
        assert.deepEqual(locked.outcome, { unavailable: true });
        assert.equal(locked.container.children.length, 0);
        assert.equal(walk(locked.container).some(node => node.textContent === 'Premium feature. Contact Kings to enable Managed Agent Swarm.'), false);
        assert.deepEqual(locked.calls.map(call => call.path), ['/api/swarm/access']);

        const failed = await mountDemo(t, {
            respond: () => Response.json({ error: 'access broke' }, { status: 500 })
        });
        assert.deepEqual(failed.outcome, { unavailable: true });
        assert.equal(failed.container.children.length, 0);
        assert.equal(walk(failed.container).some(node => String(node.textContent).includes('access broke')), false);
    });

    test('shows the customer swarm on the demo screen and no build button on the normal wizard', async t => {
        const demo = await mountDemo(t, { respond: enabledRespond() });
        assert.equal(demo.outcome, undefined);
        assert.equal(demo.container.className.includes('swarm-demo'), true);
        assert.equal(buttonText(demo.container, 'New swarm'), true);
        assert.equal(walk(demo.container).some(node => node.className === 'swarm-demo-lead'), true);
        await openStep2(demo.container);
        assert.equal(buttonText(demo.container, 'Build 25 demo lanes'), true);
        assert.equal(visibleStep(demo.container), 'swarm-step swarm-step-2');

        const normal = await mountDemo(t, { demo: false, respond: enabledRespond() });
        assert.equal(normal.container.className, 'managed-agents swarm-page');
        assert.equal(walk(normal.container).some(node => node.className === 'swarm-demo-lead'), false);
        await openStep2(normal.container);
        assert.equal(buttonText(normal.container, 'Build 25 demo lanes'), false);
        assert.equal(walk(normal.container).some(node => String(node.className).includes('swarm-demo')), false);
    });

    test('builds 25 lanes, lands on step 5, and saves the normal wizard body', async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
        const csv = sampleCsv();
        const writes = [];
        const ui = await mountDemo(t, {
            respond: enabledRespond(call => {
                if (call.method === 'POST' && call.path === '/api/swarms') {
                    writes.push(call);
                    return Response.json({
                        swarm: { id: 'swarm-demo', canEdit: true, updatedAt: '2026-12-05T00:00:00.000Z', ...call.body }
                    });
                }
                return Response.json({ error: `unexpected ${call.method} ${call.path}` }, { status: 500 });
            }),
            sample: { mode: 'hold', status: 200, payload: samplePayload(csv) }
        });
        await openStep2(ui.container);
        const pending = click(ui.container, 'Build 25 demo lanes');
        const progress = walk(ui.container).find(node => node.className === 'swarm-demo-progress');
        const progressText = walk(ui.container).find(node => node.className === 'swarm-demo-progress-text');
        assert.equal(progress.hidden, false);
        assert.match(progressText.textContent, /Finding rate windows/);
        assert.equal(ui.calls.filter(call => call.path === '/api/swarm/demo/lane-sample').length, 1);
        ui.plan.release();
        await settle(pending);
        t.mock.timers.tick(2100);
        await pending;
        assert.equal(ui.calls.filter(call => call.path === '/api/swarm/demo/lane-sample').length, 1);
        assert.equal(visibleStep(ui.container), 'swarm-step swarm-step-5');
        assert.equal(walk(ui.container).find(node => node.className === 'swarm-step-label').textContent, 'Step 5 of 5');
        assert.equal(fact(ui.container, 'Lanes'), '25');
        assert.equal(fact(ui.container, 'Total spend cap'), '$1,800');
        assert.equal(fact(ui.container, 'Total slots cap'), '40');
        assert.equal(progress.hidden, true);

        await click(ui.container, 'Back');
        assert.equal(visibleStep(ui.container), 'swarm-step swarm-step-4');
        const policy = lanes(ui.container);
        assert.equal(policy.length, 25);
        assert.equal(control(policy[0], 'Slots').value, '3');
        assert.equal(control(policy[0], 'Use AI for slot selection').checked, true);
        assert.equal(control(policy[0], 'Min price (USD)').value, '0');
        assert.equal(control(policy[0], 'Max price (USD)').value, '120');
        assert.equal(control(policy[24], 'Slots').value, '');
        await click(ui.container, 'Back');
        assert.equal(visibleStep(ui.container), 'swarm-step swarm-step-3');
        assert.equal(lanes(ui.container).length, 25);
        await click(ui.container, 'Back');
        assert.equal(control(ui.container, 'Total spend cap (USD)').value, '1800');
        assert.equal(control(ui.container, 'Total slots cap').value, '40');
        await click(ui.container, 'Next');
        await click(ui.container, 'Next');
        await click(ui.container, 'Next');
        await click(ui.container, 'Save');

        const { parseLaneCsv, laneFromRecord } = await import('../public/js/swarm/lane-csv.js');
        const parsed = parseLaneCsv(csv);
        assert.equal(parsed.ok, true);
        const expectedLanes = parsed.records.map(record => laneBody(laneFromRecord(record, options).lane));
        assert.equal(writes.length, 1);
        assert.equal(writes[0].method, 'POST');
        assert.equal(writes[0].path, '/api/swarms');
        assert.deepEqual(writes[0].body, {
            name: 'North demo',
            instructions: 'Hold the demo',
            totalSpendCap: 1800,
            totalSlotsCap: 40,
            lanes: expectedLanes
        });
    });

    test('stays on step 2 when the builder refuses and re-enables the controls', async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
        const message = 'Found 24 lanes with a matching customer price; 25 are required.';
        const ui = await mountDemo(t, {
            respond: enabledRespond(),
            sample: { mode: 'error', status: 422, error: message }
        });
        await openStep2(ui.container);
        const pending = click(ui.container, 'Build 25 demo lanes');
        const progress = walk(ui.container).find(node => node.className === 'swarm-demo-progress');
        assert.equal(progress.hidden, false);
        await settle(pending);
        t.mock.timers.tick(2100);
        await pending;
        assert.equal(visibleStep(ui.container), 'swarm-step swarm-step-2');
        const error = walk(ui.container).find(node => node.className === 'swarm-step-error' && !hiddenDeep(node));
        assert.equal(error.textContent, message);
        const build = walk(ui.container).find(node => node.tag === 'button' && node.textContent === 'Build 25 demo lanes');
        assert.equal(build.disabled, false);
        assert.equal(control(ui.container, 'Total spend cap (USD)').disabled, false);
        assert.equal(progress.hidden, true);
        assert.equal(ui.calls.filter(call => call.path === '/api/swarm/demo/lane-sample').length, 1);
    });

    test('stops on the step whose lanes fail validation', async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
        const bad = `${HEADER.join(',')}\nPort,SHA,NOWHERE,2026-11-22,40HC,normal,no,0,no,,,,\n`;
        const ui = await mountDemo(t, {
            respond: enabledRespond(),
            sample: { mode: 'ok', status: 200, payload: samplePayload(bad) }
        });
        await openStep2(ui.container);
        const pending = click(ui.container, 'Build 25 demo lanes');
        await settle(pending);
        t.mock.timers.tick(2100);
        await pending;
        assert.equal(visibleStep(ui.container), 'swarm-step swarm-step-3');
        const error = walk(ui.container).find(node => node.className === 'swarm-step-error' && !hiddenDeep(node));
        assert.match(error.textContent, /visible lane|Select a rate type/);
        assert.equal(walk(ui.container).find(node => node.textContent === 'Build 25 demo lanes').disabled, false);
    });

    test('asks before replacing lanes and leaves them when the answer is no', async t => {
        const ui = await mountDemo(t, {
            respond: enabledRespond(),
            sample: { mode: 'hold', status: 200, payload: samplePayload() }
        });
        await openStep2(ui.container);
        await click(ui.container, 'Next');
        await clickToolbarAdd(ui.container);
        await click(ui.container, 'Back');
        window.confirm = () => false;
        await click(ui.container, 'Build 25 demo lanes');
        assert.equal(ui.calls.some(call => call.path === '/api/swarm/demo/lane-sample'), false);
        assert.equal(visibleStep(ui.container), 'swarm-step swarm-step-2');
        await click(ui.container, 'Next');
        assert.equal(lanes(ui.container).length, 1);
    });
});
