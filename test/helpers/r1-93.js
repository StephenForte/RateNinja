'use strict';

function classNames(node) {
    return String(node && node.className || '').split(/\s+/).filter(Boolean);
}

function hasClass(node, name) {
    return classNames(node).includes(name);
}

function addListener(node, type, handler) {
    node.listeners[type] = node.listeners[type] || [];
    node.listeners[type].push(handler);
}

function removeListener(node, type, handler) {
    const list = node.listeners[type] || [];
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
}

function walk(node) {
    if (!node || !node.children) return node ? [node] : [];
    return [node, ...node.children.flatMap(walk)];
}

function hiddenDeep(node) {
    for (let item = node; item && item.tag; item = item.parent) {
        if (item.hidden) return true;
    }
    return false;
}

function matches(node, selector) {
    if (selector.startsWith('.')) return hasClass(node, selector.slice(1));
    const compound = /^([a-z]+)?\[([A-Za-z0-9-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (compound) {
        if (compound[1] && node.tag !== compound[1]) return false;
        const value = node.getAttribute(compound[2]);
        if (value == null) return false;
        if (compound[3] !== undefined && value !== compound[3]) return false;
        return true;
    }
    return node.tag === selector;
}

function queryAll(node, selector) {
    const found = [];
    for (const child of node.children || []) {
        if (matches(child, selector)) found.push(child);
        found.push(...queryAll(child, selector));
    }
    return found;
}

function installDemoDocument(t) {
    const ids = new Map();
    const document = {
        listeners: {},
        activeElement: null,
        createElement(tag) { return create(tag); },
        createTextNode(text) {
            const node = create('#text');
            node.textContent = text;
            return node;
        },
        getElementById(id) { return ids.get(id) || null; },
        addEventListener(type, handler) { addListener(document, type, handler); },
        removeEventListener(type, handler) { removeListener(document, type, handler); }
    };

    function create(tag) {
        const node = {
            tag,
            children: [],
            parent: null,
            textContent: '',
            className: '',
            id: '',
            value: '',
            hidden: false,
            disabled: false,
            attributes: {},
            listeners: {},
            scrollLeft: 0,
            append(...children) {
                for (const value of children) {
                    const child = typeof value === 'string' ? Object.assign(create('#text'), { textContent: value }) : value;
                    if (!child || typeof child.remove !== 'function') continue;
                    child.remove();
                    child.parent = node;
                    node.children.push(child);
                }
            },
            prepend(child) {
                child.remove();
                child.parent = node;
                node.children.unshift(child);
            },
            replaceChildren(...children) {
                while (node.children.length) node.children[0].remove();
                node.append(...children);
            },
            remove() {
                if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
                node.parent = null;
            },
            setAttribute(name, value) {
                node.attributes[name] = String(value);
                if (name === 'id') register(node, String(value));
            },
            getAttribute(name) {
                return Object.prototype.hasOwnProperty.call(node.attributes, name) ? node.attributes[name] : null;
            },
            removeAttribute(name) { delete node.attributes[name]; },
            addEventListener(type, handler) { addListener(node, type, handler); },
            removeEventListener(type, handler) { removeListener(node, type, handler); },
            focus() { document.activeElement = node; },
            contains(other) {
                for (let item = other; item; item = item.parent) {
                    if (item === node) return true;
                }
                return false;
            },
            closest(selector) {
                if (selector !== 'a[href]') return null;
                for (let item = node; item && item !== document; item = item.parent) {
                    if (item.tag === 'a' && item.getAttribute('href')) return item;
                }
                return null;
            },
            querySelector(selector) { return queryAll(node, selector)[0] || null; },
            querySelectorAll(selector) { return queryAll(node, selector); },
            set innerHTML(value) { throw new Error(`unexpected HTML insertion: ${value}`); },
            insertAdjacentHTML(_position, value) { throw new Error(`unexpected HTML insertion: ${value}`); }
        };
        node.classList = {
            toggle(name, force) {
                const names = new Set(classNames(node));
                const on = force === undefined ? !names.has(name) : Boolean(force);
                if (on) names.add(name);
                else names.delete(name);
                node.className = [...names].join(' ');
                return on;
            },
            add(name) { this.toggle(name, true); },
            remove(name) { this.toggle(name, false); },
            contains(name) { return hasClass(node, name); }
        };
        return node;
    }

    function register(node, id) {
        node.id = id;
        node.attributes.id = id;
        ids.set(id, node);
    }

    function el(tag, id, parent) {
        const node = create(tag);
        if (id) register(node, id);
        if (parent) parent.append(node);
        return node;
    }

    const app = el('div', 'app');
    app.className = 'container';
    app.parent = document;
    document.body = app;
    const header = el('header', '', app);
    header.className = 'header';
    el('button', 'menuButton', header);
    const bell = el('a', 'bookingBell', header);
    bell.hidden = true;
    bell.setAttribute('href', '/profile/booking-requests');
    bell.href = '/profile/booking-requests';
    el('span', 'bookingBellCount', bell);
    el('span', 'welcomeText', header);
    el('button', 'logoutBtn', header);
    const company = el('label', 'companyContext', header);
    company.hidden = true;
    el('select', 'companyContextSelect', company);
    const companyError = el('span', 'companyContextError', company);
    companyError.hidden = true;
    el('nav', 'appMenu', app).hidden = true;
    el('nav', 'ratesTabs', app).hidden = true;
    el('section', 'ratesView', app).hidden = true;
    const section = el('section', 'sectionView', app);
    section.hidden = true;
    el('div', 'sectionMount', section);
    const missing = el('section', 'notFoundView', app);
    missing.hidden = true;
    el('button', 'notFoundHome', missing);
    const denied = el('section', 'deniedView', app);
    denied.hidden = true;
    el('p', 'deniedMessage', denied);
    el('button', 'deniedHome', denied);
    el('div', 'sailingsModal', app).hidden = true;
    el('div', 'contractModal', app).hidden = true;
    el('div', 'bookingDialog', app).hidden = true;

    const location = {
        origin: 'http://localhost',
        pathname: '/swarm/demo',
        search: '',
        href: 'http://localhost/swarm/demo',
        replaced: null,
        replace(url) { this.replaced = url; }
    };
    const history = {
        pushed: [],
        pushState(_state, _title, next) {
            this.pushed.push(next);
            location.pathname = next;
            location.search = '';
            location.href = `${location.origin}${next}`;
        },
        replaceState(_state, _title, next) {
            location.pathname = next;
            location.search = '';
            location.href = `${location.origin}${next}`;
        }
    };
    const window = {
        listeners: {},
        confirm() { return true; },
        addEventListener(type, handler) { addListener(window, type, handler); },
        removeEventListener(type, handler) { removeListener(window, type, handler); }
    };

    const globals = { document, window, location, history };
    const previous = new Map();
    for (const [name, value] of Object.entries(globals)) {
        previous.set(name, Object.getOwnPropertyDescriptor(global, name));
        Object.defineProperty(global, name, { value, configurable: true, writable: true });
    }
    t.after(() => {
        for (const [name, descriptor] of previous) {
            if (descriptor) Object.defineProperty(global, name, descriptor);
            else delete global[name];
        }
    });
    return { document, app, location, history, window, ids };
}

function dispatch(target, type, init = {}) {
    const event = {
        type,
        key: init.key || '',
        button: init.button ?? 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target,
        currentTarget: null,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; }
    };
    const chain = [];
    for (let node = target; node; node = node.parent) {
        chain.push(node);
        if (node === document) break;
    }
    if (!chain.includes(document)) chain.push(document);
    for (const node of chain) {
        if (event.propagationStopped) break;
        event.currentTarget = node;
        const list = node.listeners && node.listeners[type] ? node.listeners[type].slice() : [];
        for (const handler of list) handler.call(node, event);
    }
    return event;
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
        let depth = 0;
        let close = open;
        for (; close < css.length; close += 1) {
            if (css[close] === '{') depth += 1;
            else if (css[close] === '}') {
                depth -= 1;
                if (depth === 0) break;
            }
        }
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

module.exports = {
    classNames, hasClass, walk, hiddenDeep, installDemoDocument, dispatch, selectorsIn
};
