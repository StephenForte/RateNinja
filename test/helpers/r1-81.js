'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const ADMIN_KEY = 'r1-81-synthetic-admin-key-000000000000';
const ROUTE = '/api/admin/v1/data/rate-benchmarks';

function company(db, id) {
    db.prepare('INSERT INTO companies (id, company_name, company_type) VALUES (?, ?, ?)').run(id, id, 'Contract Owner');
    return id;
}

function rate(db, ownerId, id, {
    origin = 'Port Example', destination = 'Port Sample', carrier = 'Carrier A',
    rate20d = 100, rate40d = 200, rate40hc = 300,
    effective = '2026-11-20', expiration = '2026-12-14'
} = {}) {
    db.prepare(`
        INSERT INTO rates (
            id, owner_company_id, rate_type, origin_port, destination_port, inland_delivery_location,
            commodity_type, carrier, contract_owner, contract_number, rate_20d, rate_40d, rate_40hc,
            rate_effective_date, rate_expiration_date, notes_1, rate_view, max_slots_allowed
        ) VALUES (
            ?, ?, 'Port to Port', ?, ?, 'Depot A', 'Test cargo', ?, 'Owner A', ?,
            ?, ?, ?, ?, ?, 'Test note', 'test-view', 11
        )
    `).run(id, ownerId, origin, destination, carrier, id, rate20d, rate40d, rate40hc, effective, expiration);
}

function benchmark(db, {
    origin = 'Port Example', destination = 'Port Sample',
    rate20d = 400, rate40d = 800, rate40hc = 900,
    asOf = '2026-11-01', source = 'example-fixture', loadedAt = '2026-12-01T00:00:00.000Z'
} = {}) {
    db.prepare(`
        INSERT INTO rate_benchmarks (
            id, origin_port, destination_port, rate_20d, rate_40d, rate_40hc, as_of, source, loaded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`${origin}|${destination}|${asOf}`, origin, destination, rate20d, rate40d, rate40hc, asOf, source, loadedAt);
}

function benchmarkRow(overrides = {}) {
    return {
        originPort: 'Port Example',
        destinationPort: 'Port Sample',
        rate20d: 111,
        rate40d: 222,
        rate40hc: 333,
        asOf: '2020-01-15',
        source: 'example-fixture',
        ...overrides
    };
}

async function admin(app, method = 'GET', body) {
    const response = await app.request(ROUTE, {
        cookie: false,
        csrf: false,
        method,
        headers: {
            'X-Admin-API-Key': ADMIN_KEY,
            ...(body === undefined ? {} : { 'content-type': 'application/json' })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
}

function cli(args, { baseUrl, cwd, input = '' }) {
    const script = path.join(__dirname, '..', '..', 'scripts', 'rateninja-admin.js');
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, ...args], {
            cwd,
            env: {
                ...process.env,
                RATE_NINJA_BASE_URL: baseUrl,
                RATE_NINJA_ADMIN_API_KEY: ADMIN_KEY
            }
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', status => resolve({ status, stdout, stderr }));
        child.stdin.end(input);
    });
}

module.exports = {
    ADMIN_KEY, ROUTE, company, rate, benchmark, benchmarkRow, admin, cli
};
