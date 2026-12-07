'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');
const { dispatch, hasClass, hiddenDeep, installDemoDocument, selectorsIn, walk } = require('./helpers/r1-93');

const TX = '0x8f3af98a3d2be38078f64d4ae85c6270ca5f3051f47ef5b2db07042107412f3b';
const EXPLORER = `https://explorer.example/fortel2/tx/${TX}`;
const BOOKING = '/profile/booking-requests';

const requestsPayload = {
    requests: [{
        id: 'req-1',
        status: 'approved',
        containerSize: '40HC',
        slots: 2,
        customerPrice: 1200,
        carrier: 'Demo Carrier',
        originPort: 'CNSHA',
        destinationPort: 'USLAX',
        side: 'customer',
        unread: true,
        receipt: { status: 'confirmed', txHash: TX, receiptHash: '0xabc', explorerUrl: EXPLORER }
    }]
};

const runSummary = {
    id: 'run-1',
    swarmId: 'swarm-1',
    swarmName: 'North',
    status: 'completed',
    startedAt: '2026-11-23T01:00:00.000Z',
    finishedAt: '2026-11-23T01:05:00.000Z',
    totalSpendCap: 40,
    totalSlotsCap: 3,
    spendBooked: 12,
    slotsBooked: 1,
    laneCount: 1
};

const runDetail = {
    ...runSummary,
    summary: 'Finished the lanes.',
    masterTurns: 1,
    lanes: [{
        position: 1,
        rateType: 'Port',
        originPort: 'SHA',
        destinationPort: 'LAX',
        sailingDate: '2026-12-01',
        containerType: '40HC',
        priority: 'high',
        allowBookingRequest: true
    }],
    agents: [{
        role: 'booking',
        lanePosition: 1,
        attempt: 1,
        status: 'completed',
        bookingRequestId: 'req-1',
        slots: 2,
        originPort: 'SHA',
        destinationPort: 'LAX',
        sailingDate: '2026-12-01'
    }]
};

function receiptPayload() {
    return {
        fields: {
            requestId: 'req-1', rateId: 'rate-1', carrier: 'Demo Carrier', originPort: 'CNSHA',
            destinationPort: 'USLAX', containerSize: '40HC', slots: 2, customerPrice: 1200,
            status: 'approved', decidedAt: '2026-11-23T01:06:00.000Z', version: 1
        },
        canonicalText: '{"requestId":"req-1"}',
        receiptHash: '0xabc',
        txHash: TX,
        explorerUrl: EXPLORER,
        check: { state: 'verified' }
    };
}

function json(body, status = 200) {
    return Response.json(body, { status });
}

async function waitFor(predicate) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
        if (predicate()) return;
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail('timed out');
}

function buttons(root, text) {
    return walk(root).filter(node => node.tag === 'button' && node.textContent === text && !hiddenDeep(node));
}

function bookingAnchors(root) {
    return walk(root).filter(node => node.tag === 'a'
        && node.textContent === 'Booking requests'
        && node.getAttribute('href') === BOOKING
        && !hiddenDeep(node));
}

function panels(root) {
    return walk(root).filter(node => hasClass(node, 'swarm-demo-bookings'));
}

function lists(root) {
    return walk(root).filter(node => node.tag === 'div' && hasClass(node, 'booking-requests'));
}

function explorerLinks(root) {
    return walk(root).filter(node => node.tag === 'a' && node.href === EXPLORER);
}

describe('R1-93 demo booking requests', { concurrency: false }, () => {
    test('clicks on the demo stay put, and the same controls still navigate outside it', async t => {
        const dom = installDemoDocument(t);
        const calls = [];
        const gate = { hold: false, release: null };
        const previousFetch = Object.getOwnPropertyDescriptor(global, 'fetch');
        global.fetch = async (resource, init) => {
            const method = String(init?.method || 'GET').toUpperCase();
            const resourcePath = String(resource);
            calls.push({ path: resourcePath, method });
            if (resourcePath === '/api/session') {
                return json({
                    csrfToken: 'csrf',
                    user: {
                        username: 'buyer',
                        companyType: 'Freight Forwarder/Customer',
                        permissions: { systemAdmin: false }
                    }
                });
            }
            if (resourcePath === '/api/booking-requests/unread') return json({ unread: 1 });
            if (resourcePath === '/api/swarm/access') return json({ enabled: true });
            if (resourcePath === '/api/swarms') {
                return json({
                    swarms: [{
                        id: 'swarm-1', name: 'North', instructions: '', canEdit: true,
                        totalSpendCap: 40, totalSlotsCap: 3, updatedAt: '2026-11-23T00:00:00.000Z', lanes: []
                    }]
                });
            }
            if (resourcePath === '/api/managed-agents/options') {
                return json({
                    canRequestBooking: true, maxBookingSlots: 4, today: '2026-12-06',
                    rateTypes: ['Port'], containerTypes: ['40HC'], lanes: [], savedQueries: []
                });
            }
            if (resourcePath === '/api/swarm-runs' && method === 'GET') return json({ runs: [runSummary] });
            if (resourcePath === '/api/swarm-runs/run-1') return json({ run: runDetail });
            if (resourcePath === '/api/booking-requests' && method === 'GET') {
                if (gate.hold) {
                    return new Promise(resolve => {
                        gate.release = () => resolve(json(requestsPayload));
                    });
                }
                return json(requestsPayload);
            }
            if (resourcePath === '/api/booking-requests/read' && method === 'POST') return json({});
            if (resourcePath === '/api/booking-requests/req-1/receipt') return json(receiptPayload());
            return json({ error: `unexpected ${method} ${resourcePath}` }, 500);
        };
        t.after(async () => {
            if (global.document) {
                const notes = await import('../public/js/booking-notifications.js');
                notes.stopBookingNotifications();
                const page = await import('../public/js/swarm/page.js');
                page.unmount();
                const bookings = await import('../public/js/rates/booking-requests.js');
                bookings.unmount();
            }
            if (previousFetch) Object.defineProperty(global, 'fetch', previousFetch);
            else delete global.fetch;
        });

        const { boot, navigate } = await import('../public/js/shell.js');
        await boot();
        await waitFor(() => buttons(dom.app, 'Open').length === 1 && dom.ids.get('bookingBell').hidden === false);
        assert.equal(dom.location.pathname, '/swarm/demo');
        assert.equal(dom.ids.get('menuButton').hidden, true);
        assert.equal(dom.app.classList.contains('swarm-demo'), true);

        dispatch(buttons(dom.app, 'Open')[0], 'click');
        await waitFor(() => bookingAnchors(dom.app).length === 2);
        const detail = walk(dom.app).find(node => hasClass(node, 'swarm-run-detail'));
        const scroller = walk(detail).find(node => hasClass(node, 'swarm-lane-scroll'));
        scroller.scrollLeft = 48;
        const laneLink = bookingAnchors(dom.app).find(node => {
            let item = node;
            while (item) {
                if (hasClass(item, 'swarm-lane-booking')) return true;
                item = item.parent;
            }
            return false;
        });
        const agentLink = bookingAnchors(dom.app).find(node => node !== laneLink);
        assert.ok(laneLink);
        assert.ok(agentLink);
        const pushed = () => dom.history.pushed.length;

        async function openFrom(control) {
            const before = pushed();
            const gets = calls.filter(call => call.path === '/api/booking-requests' && call.method === 'GET').length;
            dispatch(control, 'click');
            await waitFor(() => panels(dom.app).length === 1 && lists(dom.app).length === 1
                && walk(dom.app).some(node => node.textContent === 'Demo Carrier'));
            assert.equal(dom.location.pathname, '/swarm/demo');
            assert.equal(pushed(), before);
            assert.equal(dom.ids.get('menuButton').hidden, true);
            assert.equal(document.activeElement, buttons(dom.app, 'Close')[0]);
            assert.ok(calls.some(call => call.path === '/api/booking-requests' && call.method === 'GET'));
            assert.ok(calls.filter(call => call.path === '/api/booking-requests' && call.method === 'GET').length >= gets);
            return gets;
        }

        const firstGets = await openFrom(laneLink);
        assert.equal(calls.filter(call => call.path === '/api/booking-requests/read' && call.method === 'POST').length, 1);
        const short = explorerLinks(panels(dom.app)[0]).find(node => node.className !== 'receipt-tx-value');
        assert.equal(short.getAttribute('target'), '_blank');
        assert.match(short.getAttribute('rel'), /noopener/);
        assert.match(short.getAttribute('rel'), /noreferrer/);
        dispatch(buttons(dom.app, 'Receipt details')[0], 'click');
        await waitFor(() => explorerLinks(panels(dom.app)[0]).some(node => node.className === 'receipt-tx-value'));
        const full = explorerLinks(panels(dom.app)[0]).find(node => node.className === 'receipt-tx-value');
        assert.equal(full.getAttribute('target'), '_blank');
        assert.match(full.getAttribute('rel'), /noopener/);
        assert.match(full.getAttribute('rel'), /noreferrer/);

        dispatch(laneLink, 'click');
        await waitFor(() => document.activeElement === buttons(dom.app, 'Close')[0]);
        assert.equal(panels(dom.app).length, 1);
        assert.equal(lists(dom.app).length, 1);
        assert.equal(calls.filter(call => call.path === '/api/booking-requests' && call.method === 'GET').length, firstGets + 1);
        assert.equal(dom.location.pathname, '/swarm/demo');

        dispatch(buttons(dom.app, 'Close')[0], 'click');
        assert.equal(panels(dom.app).length, 0);
        assert.equal(lists(dom.app).length, 0);
        assert.equal(document.activeElement, laneLink);
        assert.equal(walk(dom.app).find(node => hasClass(node, 'swarm-run-detail')), detail);
        assert.notEqual(detail.parent, null);
        assert.equal(scroller.scrollLeft, 48);
        assert.ok(walk(detail).some(node => node.textContent === 'North'));
        assert.equal(dom.location.pathname, '/swarm/demo');
        assert.equal(dom.ids.get('menuButton').hidden, true);

        await openFrom(agentLink);
        dispatch(document, 'keydown', { key: 'Escape' });
        assert.equal(panels(dom.app).length, 0);
        assert.equal(document.activeElement, agentLink);
        assert.equal(walk(dom.app).find(node => hasClass(node, 'swarm-run-detail')), detail);
        assert.equal(scroller.scrollLeft, 48);
        assert.equal(dom.location.pathname, '/swarm/demo');

        const bell = dom.ids.get('bookingBell');
        assert.equal(bell.hidden, false);
        assert.equal(bell.getAttribute('href'), BOOKING);
        await openFrom(bell);
        dispatch(document, 'keydown', { key: 'Escape' });
        assert.equal(document.activeElement, bell);
        assert.equal(panels(dom.app).length, 0);
        assert.equal(dom.location.pathname, '/swarm/demo');
        assert.equal(dom.ids.get('menuButton').hidden, true);

        gate.hold = true;
        dispatch(laneLink, 'click');
        await waitFor(() => lists(dom.app).length === 1);
        const stale = lists(dom.app)[0];
        assert.equal(stale.children.length, 0);
        dispatch(buttons(dom.app, 'Close')[0], 'click');
        assert.equal(panels(dom.app).length, 0);
        gate.release();
        gate.hold = false;
        gate.release = null;
        for (let attempt = 0; attempt < 10; attempt += 1) {
            await new Promise(resolve => setImmediate(resolve));
        }
        assert.equal(stale.children.length, 0);
        assert.equal(walk(dom.app).some(node => hasClass(node, 'booking-requests-table')), false);

        dom.history.pushed.length = 0;
        await navigate('/swarm');
        await waitFor(() => buttons(dom.app, 'Open').length === 1);
        assert.equal(dom.location.pathname, '/swarm');
        assert.equal(dom.ids.get('menuButton').hidden, false);
        assert.equal(dom.app.classList.contains('swarm-demo'), false);
        assert.equal(panels(dom.app).length, 0);

        dispatch(buttons(dom.app, 'Open')[0], 'click');
        await waitFor(() => bookingAnchors(dom.app).length === 2);
        const outsideLane = bookingAnchors(dom.app).find(node => {
            let item = node;
            while (item) {
                if (hasClass(item, 'swarm-lane-booking')) return true;
                item = item.parent;
            }
            return false;
        });
        dispatch(outsideLane, 'click');
        await waitFor(() => dom.location.pathname === BOOKING && walk(dom.app).some(node => node.textContent === 'Demo Carrier'));
        assert.equal(dom.history.pushed.at(-1), BOOKING);
        assert.equal(dom.ids.get('menuButton').hidden, false);
        const profileShort = explorerLinks(dom.app).find(node => node.className !== 'receipt-tx-value');
        assert.equal(profileShort.getAttribute('target'), null);
        assert.equal(profileShort.target, undefined);
        assert.equal(profileShort.getAttribute('rel'), null);
        dispatch(buttons(dom.app, 'Receipt details')[0], 'click');
        await waitFor(() => walk(dom.app).some(node => node.className === 'receipt-tx-value'));
        const profileFull = walk(dom.app).find(node => node.className === 'receipt-tx-value');
        assert.equal(profileFull.getAttribute('target'), null);
        assert.equal(profileFull.getAttribute('rel'), 'noopener noreferrer');

        await navigate('/swarm');
        await waitFor(() => buttons(dom.app, 'Open').length === 1);
        dispatch(buttons(dom.app, 'Open')[0], 'click');
        await waitFor(() => bookingAnchors(dom.app).length === 2);
        const agentAgain = bookingAnchors(dom.app).find(node => {
            let item = node;
            while (item) {
                if (hasClass(item, 'swarm-lane-booking')) return false;
                item = item.parent;
            }
            return true;
        });
        dispatch(agentAgain, 'click');
        await waitFor(() => dom.location.pathname === BOOKING);

        await navigate('/swarm');
        await waitFor(() => dom.location.pathname === '/swarm');
        const listGets = () => calls.filter(call => call.path === '/api/booking-requests' && call.method === 'GET').length;
        const readsBeforeBell = listGets();
        dispatch(dom.ids.get('bookingBell'), 'click');
        await waitFor(() => dom.location.pathname === BOOKING && listGets() > readsBeforeBell);
        const remounts = listGets();
        dispatch(dom.ids.get('bookingBell'), 'click');
        await waitFor(() => listGets() > remounts && walk(dom.app).some(node => node.textContent === 'Demo Carrier'));
        assert.equal(dom.location.pathname, BOOKING);
        const notes = await import('../public/js/booking-notifications.js');
        notes.stopBookingNotifications();
    });

    test('closing focuses the replacement link when a running run has repainted the opener', async t => {
        const dom = installDemoDocument(t);
        global.fetch = async (resource, init) => {
            const method = String(init?.method || 'GET').toUpperCase();
            const resourcePath = String(resource);
            if (resourcePath === '/api/booking-requests' && method === 'GET') return json(requestsPayload);
            if (resourcePath === '/api/booking-requests/read') return json({});
            if (resourcePath === '/api/booking-requests/unread') return json({ unread: 0 });
            return json({});
        };
        const { openDemoBookings, closeDemoBookings } = await import('../public/js/swarm/demo-bookings.js');
        const opener = document.createElement('a');
        opener.setAttribute('data-demo-booking', 'lane');
        opener.href = BOOKING;
        opener.setAttribute('href', BOOKING);
        opener.textContent = 'Booking requests';
        dom.app.append(opener);
        const opening = openDemoBookings(opener);
        await waitFor(() => panels(dom.app).length === 1);
        opener.remove();
        const replacement = document.createElement('a');
        replacement.setAttribute('data-demo-booking', 'lane');
        replacement.href = BOOKING;
        replacement.setAttribute('href', BOOKING);
        replacement.textContent = 'Booking requests';
        dom.app.append(replacement);
        closeDemoBookings();
        assert.equal(document.activeElement, replacement);
        assert.equal(panels(dom.app).length, 0);
        await opening;
    });

    test('a response from a closed panel does not overwrite the list opened after it', async t => {
        const dom = installDemoDocument(t);
        const releases = [];
        let round = 0;
        global.fetch = async (resource, init) => {
            const method = String(init?.method || 'GET').toUpperCase();
            const resourcePath = String(resource);
            if (resourcePath === '/api/booking-requests' && method === 'GET') {
                round += 1;
                const carrier = round === 1 ? 'Stale Carrier' : 'Fresh Carrier';
                const body = { requests: [{ ...requestsPayload.requests[0], carrier }] };
                return new Promise(resolve => {
                    releases.push(() => resolve(json(body)));
                });
            }
            if (resourcePath === '/api/booking-requests/read') return json({});
            if (resourcePath === '/api/booking-requests/unread') return json({ unread: 0 });
            return json({});
        };
        const { openDemoBookings, closeDemoBookings } = await import('../public/js/swarm/demo-bookings.js');
        const opener = document.createElement('button');
        opener.type = 'button';
        opener.textContent = 'Booking requests';
        dom.app.append(opener);
        const first = openDemoBookings(opener);
        await waitFor(() => releases.length === 1);
        closeDemoBookings();
        const second = openDemoBookings(opener);
        await waitFor(() => releases.length === 2);
        releases[0]();
        await first;
        assert.equal(walk(dom.app).some(node => node.textContent === 'Stale Carrier'), false);
        releases[1]();
        await second;
        await waitFor(() => walk(dom.app).some(node => node.textContent === 'Fresh Carrier'));
        assert.equal(walk(dom.app).some(node => node.textContent === 'Stale Carrier'), false);
        assert.equal(lists(dom.app).length, 1);
        closeDemoBookings();
    });

    test('scopes every new booking-panel selector under the demo class', () => {
        const css = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');
        const marker = '.swarm-demo .swarm-demo-bookings {';
        const start = css.indexOf(marker);
        assert.ok(start > 0);
        const bell = css.lastIndexOf('.swarm-demo #bookingBell', start);
        assert.ok(bell > 0);
        const selectors = selectorsIn(css.slice(bell));
        assert.ok(selectors.length >= 5);
        for (const selector of selectors) {
            assert.equal(selector.startsWith('.swarm-demo'), true, selector);
        }
        assert.ok(selectors.includes('.swarm-demo .swarm-demo-bookings'));
        assert.ok(selectors.includes('.swarm-demo #bookingBell'));
    });
});
