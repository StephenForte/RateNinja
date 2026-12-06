'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('node:test');

const oauthNext = '/oauth/authorize?client_id=abc';
const evil = 'https://evil.example/phish';

function useLocation({ pathname = '/', search = '' } = {}) {
    const location = {
        pathname,
        search,
        href: `http://localhost${pathname}${search}`,
        replaced: null,
        replace(url) { this.replaced = url; }
    };
    global.location = location;
    global.history = {
        pushState() {},
        replaceState(_state, _title, next) {
            location.pathname = next;
            location.search = '';
        }
    };
    return location;
}

function shellNode(id) {
    const node = {
        id,
        hidden: false,
        className: '',
        textContent: '',
        value: '',
        attributes: {},
        addEventListener() {},
        setAttribute(name, value) { this.attributes[name] = String(value); },
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
        removeAttribute(name) { delete this.attributes[name]; },
        querySelectorAll() { return []; },
        append() {},
        replaceChildren() {},
        focus() {},
        contains() { return false; }
    };
    node.classList = {
        toggle(name, on) {
            const parts = new Set(node.className.split(/\s+/).filter(Boolean));
            if (on) parts.add(name);
            else parts.delete(name);
            node.className = [...parts].join(' ');
        },
        add(name) { this.toggle(name, true); },
        remove(name) { this.toggle(name, false); }
    };
    return node;
}

function installShellDom() {
    const nodes = new Map();
    global.document = {
        getElementById(id) {
            if (!nodes.has(id)) nodes.set(id, shellNode(id));
            return nodes.get(id);
        },
        addEventListener() {},
        createElement(tag) { return shellNode(tag); }
    };
    global.window = { addEventListener() {}, confirm() { return true; } };
    return nodes;
}

function sessionResponse(ok, body = {}) {
    return ok
        ? Response.json(body)
        : Response.json({ error: 'Please sign in to continue.' }, { status: 401 });
}

function matchingBrace(css, open) {
    let depth = 0;
    for (let index = open; index < css.length; index += 1) {
        if (css[index] === '{') depth += 1;
        else if (css[index] === '}') {
            depth -= 1;
            if (depth === 0) return index;
        }
    }
    throw new Error('Unclosed CSS block.');
}

function selectorsIn(css) {
    const selectors = [];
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
        if (prelude.startsWith('@media')) selectors.push(...selectorsIn(css.slice(open + 1, close)));
        else if (prelude && !prelude.startsWith('@')) {
            for (const part of prelude.split(',')) {
                const selector = part.trim();
                if (selector) selectors.push(selector);
            }
        }
        index = close + 1;
    }
    return selectors;
}

function scopedToDemo(selector) {
    return selector === '.swarm-demo'
        || selector.startsWith('.swarm-demo ')
        || selector.startsWith('.swarm-demo.')
        || selector.startsWith('.swarm-demo#')
        || selector.startsWith('.swarm-demo[');
}

describe('R1-92 demo entry', { concurrency: false }, () => {
    it('keeps the flag through the signed-out shell and drops every query value', async () => {
        installShellDom();
        const location = useLocation({ pathname: '/', search: `?agentswarm=${encodeURIComponent(evil)}` });
        global.fetch = async () => sessionResponse(false);
        const { boot } = await import('../public/js/shell.js');
        await boot();
        assert.equal(location.replaced, '/login?agentswarm');
        assert.equal(location.replaced.includes('evil'), false);
        assert.equal(location.replaced.includes(encodeURIComponent(evil)), false);
    });

    it('sends a signed-in visit to /?agentswarm to the fixed demo path', async () => {
        installShellDom();
        const location = useLocation({ pathname: '/', search: '?agentswarm=' });
        global.fetch = async () => sessionResponse(true, {
            csrfToken: 'csrf',
            user: { username: 'buyer', companyType: 'Freight Forwarder/Customer' }
        });
        const { boot } = await import('../public/js/shell.js');
        await boot();
        assert.equal(location.replaced, '/swarm/demo');
    });

    it('lets an OAuth next win over the flag on the signed-in shell', async () => {
        installShellDom();
        const location = useLocation({
            pathname: '/',
            search: `?agentswarm=${encodeURIComponent(evil)}&next=${encodeURIComponent(oauthNext)}`
        });
        global.fetch = async () => sessionResponse(true, {
            csrfToken: 'csrf',
            user: { username: 'buyer' }
        });
        const { boot } = await import('../public/js/shell.js');
        await boot();
        assert.equal(location.replaced, oauthNext);
        assert.equal(location.replaced.includes('evil'), false);
        assert.equal(location.replaced.includes('agentswarm'), false);
    });

    it('still sends a signed-out visit without the flag to /login', async () => {
        installShellDom();
        const location = useLocation({ pathname: '/rates', search: '' });
        global.fetch = async () => sessionResponse(false);
        const { boot } = await import('../public/js/shell.js');
        await boot();
        assert.equal(location.replaced, '/login');
    });

    it('does not turn a flag on another page into a demo login', async () => {
        useLocation({ pathname: '/rates', search: '?agentswarm=1' });
        const { showLoginPage } = await import('../public/js/api.js');
        showLoginPage();
        assert.equal(location.replaced, '/login');
    });

    it('carries the flag from the app root into login and nowhere else', async () => {
        const { loginLocation, postLoginPath, signedInDemoPath } = await import('../public/js/demo-entry.js');
        assert.equal(loginLocation('/', '?agentswarm'), '/login?agentswarm');
        assert.equal(loginLocation('/index.html', '?agentswarm'), '/login?agentswarm');
        assert.equal(loginLocation('/login', '?agentswarm'), '/login?agentswarm');
        assert.equal(loginLocation('/', `?agentswarm=${encodeURIComponent('../admin')}`), '/login?agentswarm');
        assert.equal(postLoginPath('?agentswarm'), '/swarm/demo');
        assert.equal(postLoginPath(`?agentswarm=${encodeURIComponent(evil)}`), '/swarm/demo');
        assert.equal(postLoginPath(''), '/');
        assert.equal(signedInDemoPath('/', '?agentswarm'), '/swarm/demo');
        assert.equal(signedInDemoPath('/login', '?agentswarm'), null);
        assert.equal(signedInDemoPath('/rates', '?agentswarm'), null);
        const both = `?next=${encodeURIComponent(oauthNext)}&agentswarm=${encodeURIComponent(evil)}`;
        assert.equal(loginLocation('/', both), `/login?next=${encodeURIComponent(oauthNext)}`);
        assert.equal(postLoginPath(both), oauthNext);
        assert.equal(signedInDemoPath('/', both), null);
    });

    it('resolves only the exact demo route and leaves it out of the menu', async () => {
        const { isClientRoute, resolveRoute } = await import('../public/js/router.js');
        const { sections, swarmDemoSection } = await import('../public/js/registry.js');
        const { menuFor } = await import('../public/js/menu.js');
        const signedIn = { signedIn: true };
        assert.equal(sections.some(section => section.path === '/swarm/demo'), false);
        assert.equal(swarmDemoSection.path, '/swarm/demo');
        assert.equal(swarmDemoSection.demo, true);
        assert.equal(isClientRoute('/swarm/demo'), true);
        assert.equal(isClientRoute('/swarm/demo/'), true);
        assert.equal(isClientRoute('/swarm/demo/extra'), false);
        assert.equal(isClientRoute('/swarm/x'), false);
        const decision = resolveRoute('/swarm/demo', signedIn);
        assert.equal(decision.kind, 'section');
        assert.equal(decision.section.id, 'swarm-demo');
        assert.equal(decision.section.demo, true);
        assert.equal(resolveRoute('/swarm/demo/', signedIn).section.id, 'swarm-demo');
        assert.equal(resolveRoute('/swarm/demo', { signedIn: false }).kind, 'access-denied');
        assert.equal(resolveRoute('/swarm/demo/extra', signedIn).kind, 'not-found');
        assert.equal(resolveRoute('/', signedIn).path, '/rates');
        assert.equal(menuFor(signedIn).some(item => item.path === '/swarm/demo'), false);
        const shell = fs.readFileSync(path.join(__dirname, '../public/js/shell.js'), 'utf8');
        assert.match(shell, /if \(followSwarmDemo\(\)\) return;/);
        assert.match(shell, /const fallback = swarmDemoFallback\(outcome\);/);
        assert.match(shell, /clearSection\(\);\s*history\.replaceState\(\{\}, '', fallback\);/);
        const { swarmDemoFallback } = await import('../public/js/shell.js');
        assert.equal(swarmDemoFallback({ unavailable: true }), '/rates');
        assert.equal(swarmDemoFallback(undefined), '');
        assert.equal(swarmDemoFallback({ unavailable: ' /admin' }), '');
    });

    it('scopes every new stylesheet selector under the demo class', () => {
        const css = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');
        const marker = '/* R1-92 swarm demo */';
        const start = css.indexOf(marker);
        assert.ok(start >= 0);
        const selectors = selectorsIn(css.slice(start));
        assert.ok(selectors.length > 10);
        for (const selector of selectors) assert.equal(scopedToDemo(selector), true, selector);
        assert.ok(selectors.some(selector => selector.includes('swarm-demo-progress')));
        assert.ok(selectors.some(selector => selector.includes('swarm-demo-build')));
        assert.ok(selectors.some(selector => selector.includes('swarm-demo-steps')));
    });
});

function loginElement(id) {
    return {
        id,
        hidden: id === 'mfaForm' || id === 'forgotForm' || id === 'resetForm',
        value: '',
        textContent: '',
        fields: {},
        events: {},
        addEventListener(name, handler) { this.events[name] = handler; },
        focus() {}
    };
}

class LoginFormData {
    constructor(form) { this.form = form; }
    get(name) {
        const field = this.form.fields && this.form.fields[name];
        return field ? field.value : '';
    }
}

async function flush() {
    for (let turn = 0; turn < 6; turn += 1) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

function bootLogin(search, fetchImpl) {
    const ids = new Map();
    const document = {
        getElementById(id) {
            if (!ids.has(id)) ids.set(id, loginElement(id));
            return ids.get(id);
        }
    };
    const username = document.getElementById('username');
    const password = document.getElementById('password');
    document.getElementById('loginForm').fields = { username, password };
    const location = {
        search,
        href: `http://localhost/login${search}`,
        replaced: null,
        replace(url) { this.replaced = url; }
    };
    const previous = {
        document: global.document,
        location: global.location,
        history: global.history,
        fetch: global.fetch,
        FormData: global.FormData
    };
    global.document = document;
    global.location = location;
    global.history = { replaceState() {} };
    global.fetch = fetchImpl;
    global.FormData = LoginFormData;
    const source = fs.readFileSync(path.join(__dirname, '../public/login.js'), 'utf8');
    vm.runInThisContext(`(function () {\n${source}\n})();`);
    return {
        location,
        document,
        async restore() {
            await flush();
            global.document = previous.document;
            global.location = previous.location;
            global.history = previous.history;
            global.fetch = previous.fetch;
            global.FormData = previous.FormData;
        }
    };
}

describe('R1-92 login.js carries the flag', { concurrency: false }, () => {
    it('signs in with a password, through 2FA, and when already signed in', async () => {
        const calls = [];
        const page = bootLogin('?agentswarm', async (url, init) => {
            calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
            if (url === '/api/session') return { ok: false, json: async () => ({}) };
            if (url === '/api/auth/login') return { ok: true, json: async () => ({ mfaRequired: true, challenge: 'ch-92' }) };
            if (url === '/api/auth/login/mfa') return { ok: true, json: async () => ({}) };
            throw new Error(`unexpected ${url}`);
        });
        await flush();
        assert.equal(page.location.replaced, null);
        page.document.getElementById('username').value = 'buyer';
        page.document.getElementById('password').value = 'sail-the-ocean';
        await page.document.getElementById('loginForm').events.submit({ preventDefault() {} });
        assert.equal(page.document.getElementById('mfaForm').hidden, false);
        assert.equal(page.location.replaced, null);
        page.document.getElementById('mfaCode').value = '123456';
        await page.document.getElementById('mfaForm').events.submit({ preventDefault() {} });
        assert.equal(page.location.replaced, '/swarm/demo');
        assert.equal(calls.some(call => call.body && call.body.challenge === 'ch-92' && call.body.code === '123456'), true);
        await page.restore();

        const direct = bootLogin(`?agentswarm=${encodeURIComponent(evil)}`, async url => {
            if (url === '/api/session') return { ok: false, json: async () => ({}) };
            if (url === '/api/auth/login') return { ok: true, json: async () => ({}) };
            throw new Error(`unexpected ${url}`);
        });
        await flush();
        direct.document.getElementById('username').value = 'buyer';
        direct.document.getElementById('password').value = 'sail-the-ocean';
        await direct.document.getElementById('loginForm').events.submit({ preventDefault() {} });
        assert.equal(direct.location.replaced, '/swarm/demo');
        assert.equal(String(direct.location.replaced).includes('evil'), false);
        await direct.restore();

        const present = bootLogin('?agentswarm', async url => {
            if (url === '/api/session') return { ok: true, json: async () => ({}) };
            throw new Error(`unexpected ${url}`);
        });
        await flush();
        assert.equal(present.location.replaced, '/swarm/demo');
        await present.restore();
    });

    it('keeps the old landing page, the OAuth target, and the reset form', async () => {
        const home = bootLogin('', async url => {
            if (url === '/api/session') return { ok: true, json: async () => ({}) };
            throw new Error(`unexpected ${url}`);
        });
        await flush();
        assert.equal(home.location.replaced, '/');
        await home.restore();

        const oauth = bootLogin(`?agentswarm=1&next=${encodeURIComponent(oauthNext)}`, async url => {
            if (url === '/api/session') return { ok: true, json: async () => ({}) };
            throw new Error(`unexpected ${url}`);
        });
        await flush();
        assert.equal(oauth.location.replaced, oauthNext);
        await oauth.restore();

        let called = false;
        const reset = bootLogin(`?reset=token-92&agentswarm=${encodeURIComponent(evil)}`, async () => {
            called = true;
            return { ok: false, json: async () => ({}) };
        });
        await flush();
        assert.equal(called, false);
        assert.equal(reset.location.replaced, null);
        assert.equal(reset.document.getElementById('resetForm').hidden, false);
        assert.equal(reset.document.getElementById('loginForm').hidden, true);
        await reset.restore();
    });
});
