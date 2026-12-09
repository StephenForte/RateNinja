'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { mountSwarm, tags, walk } = require('./helpers/r1-63');

const admin = { signedIn: true, systemAdmin: true };
const hostile = '<script>alert(1)</script>"quoted"';
const stamped = '2026-11-22T01:00:00.000Z';
const savedAt = '2026-12-08T16:30:00.000Z';

function company(overrides = {}) {
    return {
        companyId: 'alpha',
        name: 'Alpha Co',
        enabled: true,
        bbsProject: 'alpha.proj',
        hasBbsToken: true,
        updatedAt: stamped,
        ...overrides
    };
}

function mountAdmin(t, companies, onWrite) {
    return mountSwarm(t, {
        permissions: admin,
        respond: call => {
            if (call.method === 'GET') {
                assert.equal(call.path, '/api/admin/swarm/companies');
                return Response.json({ companies });
            }
            if (onWrite) return onWrite(call);
            return Response.json({ error: `unexpected ${call.method} ${call.path}` }, { status: 500 });
        }
    });
}

function onlyTable(container) {
    const tables = walk(container).filter(node => node.tag === 'table'
        && String(node.className).split(/\s+/).includes('agent-grid'));
    assert.equal(tables.length, 1);
    return tables[0];
}

function companyRows(container) {
    const body = onlyTable(container).children.find(node => node.tag === 'tbody');
    assert.ok(body, 'tbody');
    return body.children.filter(node => node.tag === 'tr' && Object.hasOwn(node.attributes, 'data-company-id'));
}

function noteFor(row) {
    const next = row.parent.children[row.parent.children.indexOf(row) + 1];
    assert.equal(String(next.className).split(/\s+/).includes('swarm-admin-note'), true);
    return next;
}

function named(root, tag, text) {
    const matches = walk(root).filter(node => node.tag === tag && node.textContent === text);
    assert.equal(matches.length, 1, `${tag} ${text}`);
    return matches[0];
}

function rowForm(row) {
    const form = walk(row).find(node => node.tag === 'form');
    assert.ok(form, 'row form');
    return form;
}

async function submit(row) {
    await rowForm(row).events.submit({ preventDefault() {} });
}

test('a system admin sees one table, in API order, with accessible names and formatted dates', async t => {
    const { formatWhen } = await import('../public/js/swarm/time.js');
    const companies = [
        company({ companyId: 'zeta"id', name: 'Zeta Freight', enabled: false, bbsProject: null, hasBbsToken: false, updatedAt: null }),
        company({ companyId: 'alpha/1', name: hostile, bbsProject: 'alpha.proj', hasBbsToken: true, updatedAt: stamped }),
        company({ companyId: 'mid', name: 'Mid Co', enabled: true, bbsProject: 'mid.proj', hasBbsToken: false, updatedAt: '2026-12-01T15:04:00.000Z' })
    ];
    const { container } = await mountAdmin(t, companies);
    const table = onlyTable(container);
    assert.equal(String(table.className).split(/\s+/).includes('swarm-admin-grid'), true);
    const headers = walk(table).filter(node => node.tag === 'th').map(node => node.textContent);
    assert.deepEqual(headers, ['Company', 'Enabled', 'CloudBBS project', 'Token', 'Updated', '']);
    assert.equal(walk(container).some(node => node.tag === 'label'), false);

    const rows = companyRows(container);
    assert.equal(rows.length, companies.length);
    for (let index = 0; index < companies.length; index += 1) {
        const source = companies[index];
        const row = rows[index];
        assert.equal(walk(row).find(node => node.className === 'swarm-company-name').textContent, source.name);
        const labels = walk(row).filter(node => node.tag === 'input').map(node => node.attributes['aria-label']);
        assert.deepEqual(labels, [
            `Enabled for ${source.name}`,
            `CloudBBS project for ${source.name}`,
            `Token for ${source.name}`
        ]);
        const when = walk(row).find(node => node.className === 'swarm-updated');
        const formatted = formatWhen(source.updatedAt);
        assert.equal(when.textContent, formatted.text || '—');
        if (source.updatedAt == null) assert.equal(when.attributes.title, undefined);
        else assert.equal(when.attributes.title, formatted.title);
        const form = rowForm(row);
        assert.match(form.attributes.id, /^swarm-admin-form-\d+$/);
        assert.equal(form.attributes.id.includes(String(source.companyId)), false);
        assert.equal(form.id, form.attributes.id);
        for (const control of walk(row).filter(node => node.tag === 'input')) {
            assert.equal(control.attributes.form, form.attributes.id);
        }
        const save = named(row, 'button', 'Save');
        assert.equal(save.type, 'submit');
        assert.equal(save.attributes.form, form.attributes.id);
        const clear = named(row, 'button', 'Clear token');
        assert.equal(clear.type, 'button');
        assert.equal(clear.attributes.form, undefined);
        const note = noteFor(row);
        assert.equal(note.hidden, true);
        assert.equal(note.children[0].attributes.colspan, '6');
        const token = walk(row).find(node => node.className === 'swarm-token');
        assert.equal(token.className, 'swarm-token');
        assert.equal(token.type, 'password');
        assert.equal(token.value, '');
    }
    assert.equal(tags(container).includes('script'), false);
    assert.equal(tags(container).includes('img'), false);
    assert.equal(walk(container).some(node => node.textContent === 'Token set'), true);
    assert.equal(walk(container).some(node => node.textContent === 'No token'), true);
    assert.equal(walk(container).some(node => node.textContent === hostile), true);
});

test('an empty company list keeps the empty state and renders no table', async t => {
    const { container } = await mountAdmin(t, []);
    assert.equal(walk(container).some(node => node.textContent === 'No customer companies.'), true);
    assert.equal(walk(container).some(node => node.textContent === 'Managed Agent Swarm (Premium)'), true);
    assert.equal(walk(container).filter(node => node.tag === 'table').length, 0);
});

test('saving one row sends one PUT with the documented body and paints the response', async t => {
    const { formatWhen } = await import('../public/js/swarm/time.js');
    const puts = [];
    const { container, calls } = await mountAdmin(t, [company({ companyId: 'alpha/1', name: 'Alpha Co' })], call => {
        puts.push(call);
        const body = call.body;
        const kept = !Object.hasOwn(body, 'bbsToken');
        return Response.json({
            company: {
                companyId: 'alpha/1',
                name: 'Alpha Saved',
                enabled: body.enabled,
                bbsProject: body.bbsProject,
                hasBbsToken: body.bbsToken === null ? false : true,
                updatedAt: savedAt,
                bbsToken: kept ? 'stored-secret' : body.bbsToken
            }
        });
    });
    const row = companyRows(container)[0];
    const token = walk(row).find(node => node.className === 'swarm-token');
    const project = walk(row).find(node => node.attributes['aria-label'] === 'CloudBBS project for Alpha Co'
        || node.attributes['aria-label'] === 'CloudBBS project for Alpha Saved');
    const enabled = walk(row).find(node => String(node.attributes['aria-label'] || '').startsWith('Enabled for '));

    token.value = 'typed-token';
    await submit(row);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].path, '/api/admin/swarm/companies/alpha%2F1');
    assert.equal(puts[0].method, 'PUT');
    assert.deepEqual(puts[0].body, { enabled: true, bbsProject: 'alpha.proj', bbsToken: 'typed-token' });
    assert.equal(token.value, '');
    assert.equal(walk(row).find(node => node.className === 'swarm-company-name').textContent, 'Alpha Saved');
    assert.equal(enabled.checked, true);
    assert.equal(project.value, 'alpha.proj');
    assert.equal(walk(row).some(node => node.textContent === 'Token set'), true);
    assert.equal(walk(container).some(node => node.textContent === 'stored-secret' || node.textContent === 'typed-token' || node.value === 'stored-secret' || node.value === 'typed-token'), false);
    const when = walk(row).find(node => node.className === 'swarm-updated');
    assert.equal(when.textContent, formatWhen(savedAt).text);
    assert.equal(when.attributes.title, savedAt);
    assert.equal(enabled.getAttribute ? enabled.attributes['aria-label'] : enabled.attributes['aria-label'], 'Enabled for Alpha Saved');

    await submit(row);
    assert.equal(puts.length, 2);
    assert.equal(Object.hasOwn(puts[1].body, 'bbsToken'), false);
    assert.deepEqual(puts[1].body, { enabled: true, bbsProject: 'alpha.proj' });
    assert.equal(calls.filter(call => call.method === 'PUT').length, 2);

    project.value = '   ';
    await submit(row);
    assert.equal(puts.length, 3);
    assert.equal(puts[2].body.bbsProject, null);
    assert.equal(Object.hasOwn(puts[2].body, 'bbsToken'), false);
    assert.equal(project.value, '');

    project.value = 'alpha.proj';
    await named(row, 'button', 'Clear token').events.click();
    const note = walk(noteFor(row)).find(node => String(node.className).split(/\s+/).includes('swarm-clear-note'));
    assert.equal(note.hidden, false);
    assert.equal(note.textContent, 'The token will be cleared when you save.');
    await submit(row);
    assert.equal(puts.length, 4);
    assert.equal(puts[3].body.bbsToken, null);
    assert.equal(puts[3].body.bbsProject, 'alpha.proj');
    assert.equal(walk(row).some(node => node.textContent === 'No token'), true);
    assert.equal(note.hidden, true);
    assert.equal(note.textContent, '');
    assert.equal(token.value, '');
});

test('an error on one row stays on that row', async t => {
    const companies = [
        company({ companyId: 'alpha', name: 'Alpha Co', bbsProject: 'alpha.proj' }),
        company({ companyId: 'beta', name: 'Beta Co', enabled: false, bbsProject: 'beta.proj', hasBbsToken: false, updatedAt: null })
    ];
    const puts = [];
    const { container } = await mountAdmin(t, companies, call => {
        puts.push(call);
        if (call.path.endsWith('/alpha')) {
            return Response.json({ error: 'Provide bbsProject as a project name or null.', code: 'bad_project' }, { status: 400 });
        }
        return Response.json({ error: 'Beta must stay untouched.' }, { status: 500 });
    });
    const [alpha, beta] = companyRows(container);
    const alphaProject = walk(alpha).find(node => node.attributes['aria-label'] === 'CloudBBS project for Alpha Co');
    const betaProject = walk(beta).find(node => node.attributes['aria-label'] === 'CloudBBS project for Beta Co');
    const betaEnabled = walk(beta).find(node => node.attributes['aria-label'] === 'Enabled for Beta Co');
    betaProject.value = 'beta.custom';
    alphaProject.value = 'Missing Project';
    await submit(alpha);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].path, '/api/admin/swarm/companies/alpha');
    assert.equal(puts[0].body.bbsProject, 'Missing Project');
    const alphaNote = noteFor(alpha);
    const betaNote = noteFor(beta);
    const alphaError = walk(alphaNote).find(node => String(node.className).split(/\s+/).includes('swarm-row-error'));
    const betaError = walk(betaNote).find(node => String(node.className).split(/\s+/).includes('swarm-row-error'));
    assert.equal(alphaNote.hidden, false);
    assert.equal(alphaError.hidden, false);
    assert.equal(alphaError.textContent, 'Provide bbsProject as a project name or null.');
    assert.equal(betaNote.hidden, true);
    assert.equal(betaError.hidden, true);
    assert.equal(betaError.textContent, '');
    assert.equal(betaProject.value, 'beta.custom');
    assert.equal(betaEnabled.checked, false);
    assert.equal(walk(beta).find(node => node.className === 'swarm-company-name').textContent, 'Beta Co');
    assert.equal(walk(beta).some(node => node.textContent === 'No token'), true);
    assert.equal(alphaProject.value, 'Missing Project');
});

test('a second submit while a row is busy does not send another PUT', async t => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    let puts = 0;
    const { container } = await mountAdmin(t, [company()], call => {
        puts += 1;
        return pending.then(() => Response.json({
            company: company({ updatedAt: savedAt })
        }));
    });
    const row = companyRows(container)[0];
    const save = named(row, 'button', 'Save');
    const form = rowForm(row);
    const first = form.events.submit({ preventDefault() {} });
    assert.equal(save.disabled, true);
    await form.events.submit({ preventDefault() {} });
    assert.equal(puts, 1);
    release();
    await first;
    assert.equal(save.disabled, false);
    assert.equal(puts, 1);
});

test('the admin table rules come before the demo stylesheet scan', () => {
    const css = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');
    const marker = '/* R1-92 swarm demo */';
    const start = css.indexOf(marker);
    assert.ok(start > 0);
    for (const selector of ['.swarm-admin-host', '.swarm-admin-grid', '.swarm-admin-token', '.swarm-admin-form']) {
        const at = css.indexOf(selector);
        assert.ok(at > 0 && at < start, selector);
    }
    assert.equal(css.slice(start).includes('.swarm-admin'), false);
    assert.equal(css.includes('.swarm-premium, .swarm-admin-row,'), false);
});
