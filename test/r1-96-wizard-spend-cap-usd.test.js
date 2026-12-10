'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const {
    click, control, element, hiddenDeep, install, lane, mountSwarm, options, walk
} = require('./helpers/r1-63');
const { clickToolbarAdd } = require('./helpers/r1-71');

const MARKER = '/* R1-96:';
const DEMO_MARKER = '/* R1-92 swarm demo */';
const customer = { signedIn: true, systemAdmin: false };

function spendField(root) {
    const field = walk(root).find(node => node.tag === 'label'
        && !hiddenDeep(node)
        && node.children.some(child => child.tag === '#text' && child.textContent === 'Total spend cap (USD)'));
    assert.ok(field, 'Total spend cap (USD)');
    return field;
}

function spendReadout(root) {
    const field = spendField(root);
    const wrap = field.parent;
    assert.equal(String(wrap.className).split(/\s+/).includes('swarm-spend-cap'), true);
    const readout = wrap.children.find(node => String(node.className).split(/\s+/).includes('swarm-spend-readout'));
    assert.ok(readout, 'spend readout');
    assert.equal(readout.parent, wrap);
    assert.notEqual(readout.parent, field);
    return readout;
}

function fact(root, term) {
    const label = walk(root).find(node => node.tag === 'dt' && node.textContent === term && !hiddenDeep(node));
    assert.ok(label, term);
    return label.parent.children[label.parent.children.indexOf(label) + 1].textContent;
}

function customerFetch(swarms, onWrite) {
    return call => {
        if (call.path === '/api/swarm/access') return Response.json({ enabled: true });
        if (call.path === '/api/swarms' && call.method === 'GET') return Response.json({ swarms });
        if (call.path === '/api/managed-agents/options' && call.method === 'GET') return Response.json(options);
        if (call.path === '/api/swarm-runs' && call.method === 'GET') return Response.json({ runs: [] });
        if (onWrite) return onWrite(call);
        return Response.json({ error: `unexpected ${call.method} ${call.path}` }, { status: 500 });
    };
}

async function openStep2(t, swarm) {
    install(t);
    const host = element('main');
    const { openWizard } = await import('../public/js/swarm/wizard.js');
    openWizard(host, { options, swarm, onDone() {}, onCancel() {} });
    if (!swarm) {
        control(host, 'Name').value = 'Spend cap';
        control(host, 'Instructions').value = 'Hold course';
    }
    await click(host, 'Next');
    return host;
}

function spendBoxAnywhere(root) {
    const field = walk(root).find(node => node.tag === 'label'
        && node.children.some(child => child.tag === '#text' && child.textContent === 'Total spend cap (USD)'));
    assert.ok(field, 'Total spend cap (USD)');
    const wrap = field.parent;
    const box = field.children.find(node => node.tag === 'input');
    const readout = wrap.children.find(node => String(node.className).split(/\s+/).includes('swarm-spend-readout'));
    assert.ok(box);
    assert.ok(readout);
    return { field, box, readout };
}

function matchingBrace(css, open) {
    let depth = 0;
    for (let index = open; index < css.length; index += 1) {
        if (css.startsWith('/*', index)) {
            const end = css.indexOf('*/', index);
            index = end === -1 ? css.length : end + 1;
            continue;
        }
        if (css[index] === '{') depth += 1;
        else if (css[index] === '}') {
            depth -= 1;
            if (depth === 0) return index;
        }
    }
    throw new Error('Unclosed CSS block.');
}

function rulesIn(css) {
    const rules = [];
    let index = 0;
    while (index < css.length) {
        if (css.startsWith('/*', index)) {
            const end = css.indexOf('*/', index);
            index = end === -1 ? css.length : end + 2;
            continue;
        }
        const open = css.indexOf('{', index);
        if (open === -1) break;
        const prelude = css.slice(index, open).trim();
        const close = matchingBrace(css, open);
        const body = css.slice(open + 1, close);
        if (prelude.startsWith('@media')) rules.push(...rulesIn(body));
        else if (prelude && !prelude.startsWith('@')) {
            rules.push({
                selectors: prelude.split(',').map(part => part.trim()).filter(Boolean),
                body
            });
        }
        index = close + 1;
    }
    return rules;
}

test('R1-96 CSS sits ahead of the demo block and every selector is under .swarm-wizard', () => {
    const css = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');
    const start = css.indexOf(MARKER);
    assert.ok(start >= 0, 'R1-96 marker');
    assert.equal(css.indexOf(MARKER, start + MARKER.length), -1);
    const demo = css.indexOf(DEMO_MARKER, start);
    assert.ok(demo > start, 'R1-96 block stays ahead of the demo-only stylesheet scan');
    // Own rules end at the next section comment (R1-94); r1-94 owns the slice through the demo marker.
    const nextSection = css.indexOf('\n/* ', start + MARKER.length);
    assert.ok(nextSection > start && nextSection < demo, 'R1-96 precedes R1-94 and the demo marker');
    const added = rulesIn(css.slice(start, nextSection));
    assert.ok(added.length >= 1);
    for (const rule of added) {
        for (const selector of rule.selectors) {
            assert.equal(selector.startsWith('.swarm-wizard'), true, selector);
        }
    }
});

test('Step 2 shows $ before and USD after the spend box, both aria-hidden', async t => {
    const host = await openStep2(t);
    const field = spendField(host);
    const box = control(host, 'Total spend cap (USD)');
    assert.equal(box.type, 'number');
    const prefix = walk(field).find(node => String(node.className).split(/\s+/).includes('swarm-spend-prefix'));
    const suffix = walk(field).find(node => String(node.className).split(/\s+/).includes('swarm-spend-suffix'));
    assert.ok(prefix);
    assert.ok(suffix);
    assert.equal(prefix.textContent, '$');
    assert.equal(suffix.textContent, 'USD');
    assert.equal(prefix.attributes['aria-hidden'], 'true');
    assert.equal(suffix.attributes['aria-hidden'], 'true');
    const kids = field.children.filter(node => node === prefix || node === box || node === suffix);
    assert.deepEqual(kids, [prefix, box, suffix]);
    const readout = spendReadout(host);
    assert.equal(readout.attributes['aria-live'], 'polite');
    assert.equal(walk(field).some(node => String(node.className).split(/\s+/).includes('swarm-spend-readout')), false);
});

test('typing updates the readout and the saved body keeps the exact number', async t => {
    const writes = [];
    const { container } = await mountSwarm(t, {
        permissions: customer,
        respond: customerFetch([], call => {
            writes.push(call);
            return Response.json({
                swarm: { id: 'swarm-new', canEdit: true, updatedAt: '2026-12-09T00:00:00.000Z', ...call.body }
            });
        })
    });
    await click(container, 'New swarm');
    control(container, 'Name').value = 'Cap format';
    control(container, 'Instructions').value = 'Hold course';
    await click(container, 'Next');

    const box = control(container, 'Total spend cap (USD)');
    box.value = '1250';
    box.events.input();
    assert.equal(spendReadout(container).textContent, '$1,250 USD');
    assert.equal(box.value, '1250');

    box.value = '1250.6';
    box.events.input();
    assert.equal(spendReadout(container).textContent, '$1,251 USD');
    assert.equal(box.value, '1250.6');

    control(container, 'Total slots cap').value = '4';
    await click(container, 'Next');
    await clickToolbarAdd(container);
    await click(container, 'Next');
    const row = walk(container).find(node => node.tag === 'fieldset'
        && String(node.className).split(/\s+/).includes('swarm-lane')
        && !hiddenDeep(node));
    const booking = control(row, 'Allow booking');
    booking.checked = true;
    booking.events.change();
    control(row, 'Min price (USD)').value = '1';
    control(row, 'Max price (USD)').value = '2';
    control(row, 'Slots').value = '1';
    await click(container, 'Next');
    assert.equal(fact(container, 'Total spend cap'), '$1,251');
    assert.equal(String(fact(container, 'Total spend cap')).includes(' USD'), false);
    await click(container, 'Save');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.totalSpendCap, 1250.6);
});

test('empty and unparseable spend input leave the readout blank', async t => {
    const host = await openStep2(t);
    const box = control(host, 'Total spend cap (USD)');
    const readout = spendReadout(host);
    assert.equal(readout.textContent, '');

    box.value = '1250';
    box.events.input();
    assert.equal(readout.textContent, '$1,250 USD');

    box.value = '';
    box.events.input();
    assert.equal(readout.textContent, '');
    assert.equal(readout.textContent.includes('$0'), false);
    assert.equal(readout.textContent.includes('NaN'), false);
    assert.equal(readout.textContent.includes('None'), false);

    box.value = 'abc';
    box.events.input();
    assert.equal(readout.textContent, '');
    assert.equal(readout.textContent.includes('$0'), false);
    assert.equal(readout.textContent.includes('NaN'), false);
    assert.equal(readout.textContent.includes('None'), false);
});

test('demo build refreshes the readout without an input event', async t => {
    install(t);
    const host = element('main');
    const { openWizard } = await import('../public/js/swarm/wizard.js');
    let resolveSample;
    const sample = new Promise(resolve => { resolveSample = resolve; });
    t.mock.method(global, 'fetch', async path => {
        if (String(path) === '/api/swarm/demo/lane-sample') {
            await sample;
            return Response.json({
                csv: [
                    'Rate Type,Origin Port,Destination Port,Sailing Date,Container Type,Priority,Allow Alternatives,Date Flex Days,Allow Booking,Min Price,Max Price,Slots,AI Slot Selection',
                    'Port,SHA,LAX,2026-11-22,40HC,normal,no,0,no,,,,'
                ].join('\n'),
                suggested: { totalSpendCap: 1800, totalSlotsCap: 40 }
            });
        }
        return Response.json({ error: `unexpected ${path}` }, { status: 500 });
    });
    openWizard(host, { options, demo: true, onDone() {}, onCancel() {} });
    control(host, 'Name').value = 'Demo';
    control(host, 'Instructions').value = 'Demo text';
    await click(host, 'Next');
    const { formatDollars } = await import('../public/js/money.js');
    const pending = click(host, 'Build 25 demo lanes');
    resolveSample();
    await pending;
    // Demo advances off Step 2; read the hidden panel so paint() is not what refreshed the readout.
    const { box, readout } = spendBoxAnywhere(host);
    assert.equal(box.value, '1800');
    assert.equal(readout.textContent, `${formatDollars(1800)} USD`);
});

test('editing an existing swarm shows the Step 2 readout for its spend cap', async t => {
    const host = await openStep2(t, {
        id: 'swarm-edit',
        name: 'Saved',
        instructions: 'Keep going',
        totalSpendCap: 900,
        totalSlotsCap: 3,
        lanes: [lane()]
    });
    assert.equal(control(host, 'Total spend cap (USD)').value, '900');
    assert.equal(spendReadout(host).textContent, '$900 USD');
});

test('Back from Step 3 to Step 2 keeps the readout in step with the box', async t => {
    const host = await openStep2(t);
    const box = control(host, 'Total spend cap (USD)');
    box.value = '1250';
    box.events.input();
    control(host, 'Total slots cap').value = '4';
    await click(host, 'Next');
    await click(host, 'Back');
    assert.equal(control(host, 'Total spend cap (USD)').value, '1250');
    assert.equal(spendReadout(host).textContent, '$1,250 USD');
});
