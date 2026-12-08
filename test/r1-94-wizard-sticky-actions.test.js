'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { element, install, options, walk } = require('./helpers/r1-63');

const MARKER = '/* R1-94:';

test('the sticky wizard action bar is scoped to .swarm-wizard .swarm-actions', () => {
    const css = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');
    const start = css.indexOf(MARKER);
    assert.ok(start >= 0, 'R1-94 marker');
    assert.equal(css.indexOf(MARKER, start + MARKER.length), -1);
    const next = css.indexOf('/* R1-92 swarm demo */', start);
    assert.ok(next > start, 'R1-94 block stays ahead of the demo-only stylesheet scan');
    const added = rulesIn(css.slice(start, next));
    assert.ok(added.length >= 1);
    const sticky = added.find(rule => rule.selectors.includes('.swarm-wizard .swarm-actions')
        && /position:\s*sticky\s*;/.test(rule.body)
        && /bottom:\s*0\s*;/.test(rule.body));
    assert.ok(sticky, 'scoped sticky rule');
    for (const rule of added) {
        for (const selector of rule.selectors) {
            assert.equal(selector.includes('.swarm-wizard .swarm-actions'), true, selector);
            assert.equal(targetsBare(selector, 'agent-actions'), false, selector);
            assert.equal(targetsBare(selector, 'swarm-actions'), false, selector);
        }
    }
});

test('the wizard action row is still the last child of .swarm-wizard', async t => {
    install(t);
    const { openWizard } = await import('../public/js/swarm/wizard.js');
    for (const demo of [false, true]) {
        const host = element('main');
        openWizard(host, { options, demo, onDone() {}, onCancel() {} });
        const wizard = walk(host).find(node => String(node.className).split(/\s+/).includes('swarm-wizard'));
        assert.ok(wizard, 'wizard');
        const actions = wizard.children.at(-1);
        assert.equal(actions.className, 'agent-actions swarm-actions');
        assert.deepEqual(actions.children.map(node => node.textContent), ['Back', 'Save and run', 'Next', 'Cancel']);
    }
});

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

function targetsBare(selector, className) {
    if (selector.includes('.swarm-wizard')) return false;
    return new RegExp(`(^|[\\s>+~])\\.${className}(?![\\w-])`).test(selector);
}
