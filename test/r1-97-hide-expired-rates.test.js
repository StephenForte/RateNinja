'use strict';

process.env.PARTNER_OAUTH_ENABLED = 'true';
process.env.RATE_NINJA_API_KEY = 'r97-demo-key';
process.env.NODE_ENV = 'test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./helpers/app');
const { authorizeAndToken, partnerGet, mcpCall, REDIRECT_URI } = require('./helpers/r1-12');
const {
    insertCompany, insertUser, insertRate, insertMargin, activate, login, call, utcDay,
    COMPANY_TYPE_CUSTOMER: CUSTOMER, COMPANY_TYPE_CONTRACT_OWNER: OWNER
} = require('./helpers/r1-19');

const DEMO_KEY = process.env.RATE_NINJA_API_KEY;
const SESSION_KEYS = [
    'id', 'rateType', 'originPort', 'destinationPort', 'inlandDeliveryLocation', 'commodityType',
    'carrier', 'contractOwner', 'rate20D', 'rate40D', 'rate40HC', 'rateEffectiveDate', 'rateExpirationDate',
    'notes1', 'contractNumber', 'ownerCompanyName', 'maxSlotsAllowed'
];
const PUBLIC_KEYS = [
    'id', 'rateType', 'originPort', 'destinationPort', 'inlandDeliveryLocation', 'commodityType',
    'carrier', 'contractOwner', 'rate20D', 'rate40D', 'rate40HC', 'rateEffectiveDate', 'rateExpirationDate',
    'maxSlotsAllowed', 'notes1'
];
const PARTNER_KEYS = [
    'id', 'source', 'allocationEvidence', 'capacityQuantity', 'carrier', 'contractOwner', 'ownerCompanyId',
    'originPort', 'destinationPort', 'inlandDeliveryLocation', 'commodityType', 'rate20D', 'rate40D', 'rate40HC',
    'currency', 'rateEffectiveDate', 'rateExpirationDate', 'maxSlotsAllowed', 'updatedAt', 'notes'
];
const AVAILABLE_KEYS = [
    'id', 'carrier', 'originPort', 'destinationPort', 'inlandDeliveryLocation', 'commodityType',
    'contractOwner', 'ownerCompanyName', 'contractNumber', 'rate20D', 'rate40D', 'rate40HC',
    'rateEffectiveDate', 'rateExpirationDate', 'maxSlotsAllowed', 'notes', 'bookable'
];

function sorted(ids) {
    return [...ids].sort();
}

describe('R1-97 rate search hides expired rates', { concurrency: 1 }, () => {
    let app, customer, ownerToken, customerToken, allowed, absent;

    before(async () => {
        app = await startApp({ companyName: 'R97 Owner', username: 'r97-owner' });
        const ownerId = app.company.id;
        const tomorrow = utcDay(1);
        const rows = [
            { id: 'r97-yesterday', expiration: utcDay(-1), effective: utcDay(-20), origin: 'R97YEST', destination: 'ONLY' },
            { id: 'r97-today', expiration: utcDay(0), effective: utcDay(-30) },
            { id: 'r97-tomorrow', expiration: tomorrow, effective: utcDay(-30) },
            { id: 'r97-blank', expiration: '', effective: utcDay(-30) },
            { id: 'r97-null', expiration: null, effective: utcDay(-30) },
            { id: 'r97-na', expiration: 'N/A', effective: utcDay(-30) },
            { id: 'r97-bad', expiration: 'not-a-date', effective: utcDay(-30) },
            { id: 'r97-invalid', expiration: '2026-02-31', effective: utcDay(-30) },
            { id: 'r97-feb31', expiration: `${utcDay(400).slice(0, 4)}-02-31`, effective: utcDay(-30) },
            { id: 'r97-spaces', expiration: '   ', effective: utcDay(-30) },
            { id: 'r97-tab', expiration: `\t${tomorrow}\n`, effective: utcDay(-30) },
            { id: 'r97-tab-blank', expiration: '\t\n', effective: utcDay(-30) },
            { id: 'r97-na-pad', expiration: ' N/A ', effective: utcDay(-30) },
            { id: 'r97-trail', expiration: `${tomorrow}T00:00:00Z`, effective: utcDay(-30) },
            { id: 'r97-future', expiration: utcDay(60), effective: utcDay(20) }
        ];
        for (const row of rows) {
            insertRate(app.db, {
                id: row.id,
                owner: ownerId,
                carrier: 'R97',
                origin: row.origin || 'SHA',
                destination: row.destination || 'LAX',
                effective: row.effective,
                expiration: row.expiration
            });
        }
        const { expirationAllows } = require('../lib/booking-requests');
        const stored = app.db.prepare(`SELECT id, rate_expiration_date FROM rates WHERE carrier = 'R97'`).all();
        allowed = sorted(stored.filter(row => expirationAllows(row.rate_expiration_date)).map(row => row.id));
        absent = sorted(stored.filter(row => !expirationAllows(row.rate_expiration_date)).map(row => row.id));
        assert.deepEqual(absent, ['r97-bad', 'r97-feb31', 'r97-invalid', 'r97-yesterday']);
        for (const id of ['r97-today', 'r97-tomorrow', 'r97-blank', 'r97-null', 'r97-na', 'r97-future', 'r97-tab', 'r97-tab-blank']) {
            assert.equal(allowed.includes(id), true, id);
        }

        insertCompany(app.db, { id: 'r97-buyer', name: 'R97 Buyer', type: CUSTOMER });
        insertUser(app.db, { id: 'r97-buyer-user', username: 'r97-buyer', companyId: 'r97-buyer' });
        activate('r97-buyer');
        insertMargin(app.db, { id: 'r97-link', owner: ownerId, customer: 'r97-buyer', percent: 0, number: 0 });
        customer = await login(app.baseUrl, 'r97-buyer');

        app.db.prepare('UPDATE users SET is_system_admin = 1 WHERE username = ?').run(app.username);
        const created = await app.request('/api/admin/oauth-clients', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                displayName: 'R97',
                clientType: 'confidential',
                redirectUris: [REDIRECT_URI],
                allowedScopes: ['profile:read', 'rates:read', 'sailings:read', 'bookings:read', 'bookings:write']
            })
        });
        const clientBody = await created.json();
        assert.equal(created.status, 201, JSON.stringify(clientBody));
        const client = { id: clientBody.client.id, secret: clientBody.clientSecret };
        const issue = session => authorizeAndToken({
            baseUrl: app.baseUrl,
            cookie: session.cookie,
            csrf: session.csrf,
            clientId: client.id,
            clientSecret: client.secret,
            scope: 'profile:read rates:read'
        });
        ownerToken = (await issue({ cookie: app.cookie, csrf: app.csrf })).access_token;
        customerToken = (await issue(customer)).access_token;
    });

    after(async () => {
        if (app) await app.close();
    });

    async function collect(load) {
        const ids = [];
        let total = null;
        for (let page = 1; page < 30; page += 1) {
            const body = await load(page);
            assert.equal(typeof body.meta.total, 'number');
            if (total == null) total = body.meta.total;
            else assert.equal(body.meta.total, total);
            ids.push(...body.data.map(row => row.id));
            if (body.data.length === 0 || ids.length >= total) break;
        }
        assert.equal(ids.length, total);
        assert.equal(new Set(ids).size, ids.length);
        return sorted(ids);
    }

    it('omits expired rates from the session list for the owner and the customer', async () => {
        const owner = await call(app.baseUrl, { cookie: app.cookie, csrf: app.csrf }, 'GET', '/api/rates');
        const buyer = await call(app.baseUrl, customer, 'GET', '/api/rates');
        assert.equal(owner.status, 200, owner.text);
        assert.equal(buyer.status, 200, buyer.text);
        assert.deepEqual(sorted(owner.json.rates.map(rate => rate.id)), allowed);
        assert.deepEqual(sorted(buyer.json.rates.map(rate => rate.id)), allowed);
        assert.deepEqual(Object.keys(owner.json.rates.find(rate => rate.id === 'r97-today')), SESSION_KEYS);
        assert.deepEqual(Object.keys(buyer.json.rates.find(rate => rate.id === 'r97-today')), SESSION_KEYS);
    });

    it('pages available rates over current rows only', async () => {
        const httpIds = await collect(async page => {
            const result = await partnerGet(app.baseUrl, customerToken, `/api/partner/v1/me/available-rates?page=${page}&pageSize=2`);
            assert.equal(result.status, 200, result.text);
            return result.body;
        });
        const mcpIds = await collect(async page => {
            const result = await mcpCall(app.baseUrl, customerToken, 'tools/call', {
                name: 'rateninja_list_available_rates',
                arguments: { page, pageSize: 2 }
            });
            assert.equal(result.body.result.isError, false, result.text);
            return result.body.result.structuredContent;
        });
        assert.deepEqual(httpIds, allowed);
        assert.deepEqual(mcpIds, allowed);
        const first = await partnerGet(app.baseUrl, customerToken, '/api/partner/v1/me/available-rates?pageSize=50');
        const row = first.body.data.find(rate => rate.id === 'r97-today');
        assert.deepEqual(Object.keys(row), AVAILABLE_KEYS);
        assert.equal(typeof row.bookable, 'boolean');
        assert.equal(first.body.data.every(rate => typeof rate.bookable === 'boolean'), true);
    });

    it('pages public and partner lists in SQL over the same current set', async () => {
        const store = require('../lib/store');
        const publicSql = store.queryPublicRates({ carrier: 'R97', page: 1, pageSize: 100 });
        const partnerSql = store.queryPartnerRates(app.company.id, { page: 1, pageSize: 100 });
        assert.equal(publicSql.total, allowed.length);
        assert.equal(partnerSql.total, allowed.length);
        assert.deepEqual(sorted(publicSql.rates.map(rate => rate.id)), allowed);
        assert.deepEqual(sorted(partnerSql.rates.map(rate => rate.id)), allowed);

        const publicIds = await collect(async page => {
            const response = await fetch(`${app.baseUrl}/api/v1/rates?carrier=R97&page=${page}&pageSize=2`, {
                headers: { 'x-api-key': DEMO_KEY }
            });
            const body = await response.json();
            assert.equal(response.status, 200, JSON.stringify(body));
            return body;
        });
        const partnerIds = await collect(async page => {
            const result = await partnerGet(app.baseUrl, ownerToken, `/api/partner/v1/me/rates?page=${page}&pageSize=2`);
            assert.equal(result.status, 200, result.text);
            return result.body;
        });
        const mcpIds = await collect(async page => {
            const result = await mcpCall(app.baseUrl, ownerToken, 'tools/call', {
                name: 'rateninja_list_my_rates',
                arguments: { page, pageSize: 2 }
            });
            assert.equal(result.body.result.isError, false, result.text);
            return result.body.result.structuredContent;
        });
        assert.deepEqual(publicIds, allowed);
        assert.deepEqual(partnerIds, allowed);
        assert.deepEqual(mcpIds, allowed);

        const publicRow = (await (await fetch(`${app.baseUrl}/api/v1/rates?carrier=R97&pageSize=50`, {
            headers: { 'x-api-key': DEMO_KEY }
        })).json()).data.find(rate => rate.id === 'r97-today');
        assert.deepEqual(Object.keys(publicRow), PUBLIC_KEYS);
        const partnerRow = (await partnerGet(app.baseUrl, ownerToken, '/api/partner/v1/me/rates?pageSize=50')).body.data
            .find(rate => rate.id === 'r97-today');
        assert.deepEqual(Object.keys(partnerRow), PARTNER_KEYS);
    });

    it('keeps a past effectiveDate inside the current rates', async () => {
        const day = utcDay(-10);
        const store = require('../lib/store');
        const sql = store.queryPartnerRates(app.company.id, { effectiveDate: day, page: 1, pageSize: 100 });
        assert.equal(sql.rates.some(rate => rate.id === 'r97-yesterday'), false);
        assert.equal(sql.rates.some(rate => rate.id === 'r97-bad'), false);
        assert.equal(sql.rates.some(rate => rate.id === 'r97-today'), true);
        assert.equal(sql.rates.some(rate => rate.id === 'r97-future'), false);
        const http = await partnerGet(app.baseUrl, ownerToken, `/api/partner/v1/me/rates?effectiveDate=${day}&pageSize=100`);
        assert.equal(http.status, 200, http.text);
        assert.equal(http.body.meta.total, sql.total);
        assert.deepEqual(sorted(http.body.data.map(rate => rate.id)), sorted(sql.rates.map(rate => rate.id)));
        const mcp = await mcpCall(app.baseUrl, ownerToken, 'tools/call', {
            name: 'rateninja_list_my_rates',
            arguments: { effectiveDate: day, pageSize: 100 }
        });
        assert.equal(mcp.body.result.isError, false, mcp.text);
        assert.deepEqual(
            sorted(mcp.body.result.structuredContent.data.map(rate => rate.id)),
            sorted(sql.rates.map(rate => rate.id))
        );
    });

    it('answers an expired rate id the same way as an unknown id', async () => {
        const expiredHttp = await partnerGet(app.baseUrl, ownerToken, '/api/partner/v1/me/rates/r97-yesterday');
        const missingHttp = await partnerGet(app.baseUrl, ownerToken, '/api/partner/v1/me/rates/r97-missing');
        assert.deepEqual(
            { status: expiredHttp.status, body: expiredHttp.body },
            { status: missingHttp.status, body: missingHttp.body }
        );
        assert.equal(missingHttp.status, 404);
        const expiredMcp = await mcpCall(app.baseUrl, ownerToken, 'tools/call', {
            name: 'rateninja_get_my_rate',
            arguments: { rateId: 'r97-yesterday' }
        });
        const missingMcp = await mcpCall(app.baseUrl, ownerToken, 'tools/call', {
            name: 'rateninja_get_my_rate',
            arguments: { rateId: 'r97-missing' }
        });
        assert.deepEqual(
            { status: expiredMcp.status, body: expiredMcp.body },
            { status: missingMcp.status, body: missingMcp.body }
        );
        assert.equal(missingMcp.body.result.structuredContent.error, 'not_found');
        const store = require('../lib/store');
        assert.equal(store.getPartnerRate(app.company.id, 'r97-yesterday'), null);
        assert.equal(store.getPartnerRate(app.company.id, 'r97-missing'), null);
        assert.ok(store.getPartnerRate(app.company.id, 'r97-today'));
    });

    it('leaves booking, agent reads, admin data, and predictive on the old path', async () => {
        const booking = await call(app.baseUrl, customer, 'POST', '/api/booking-requests', {
            rateId: 'r97-yesterday',
            containerSize: '20D',
            slots: 1
        });
        assert.equal(booking.status, 400, booking.text);
        assert.equal(booking.json.error, 'This rate has expired.');

        const visibility = require('../lib/visibility');
        const store = require('../lib/store');
        const owner = {
            companyType: OWNER,
            companyRecordId: app.company.id,
            companyName: app.company.name
        };
        assert.equal(visibility.appRates(owner).some(rate => rate.id === 'r97-yesterday'), true);
        assert.equal(visibility.currentAppRates(owner).some(rate => rate.id === 'r97-yesterday'), false);
        assert.equal(store.getRatesByOwner(app.company.id).some(rate => rate.id === 'r97-yesterday'), true);

        const context = await call(app.baseUrl, { cookie: app.cookie, csrf: app.csrf }, 'POST', '/api/admin/context', {
            companyId: app.company.id
        });
        assert.equal(context.status, 200, context.text);
        const admin = await call(app.baseUrl, { cookie: app.cookie, csrf: app.csrf }, 'GET', '/api/admin/data/rates?pageSize=100');
        assert.equal(admin.status, 200, admin.text);
        assert.equal(admin.json.records.some(rate => rate.id === 'r97-yesterday'), true);

        const predictive = await call(
            app.baseUrl,
            { cookie: app.cookie, csrf: app.csrf },
            'GET',
            `/api/rates/predictive?after=${utcDay(120)}`
        );
        assert.equal(predictive.status, 200, predictive.text);
        assert.equal(predictive.json.rates.some(rate => rate.id === 'r97-yesterday'), true);
    });
});
