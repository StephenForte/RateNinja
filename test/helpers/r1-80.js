'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const ADMIN_KEY = 'r1-80-synthetic-admin-key-000000000000';
const ROUTE = '/api/admin/v1/data/auto-pull-forward';

function company(db, id, type = 'Contract Owner') {
    db.prepare('INSERT INTO companies (id, company_name, company_type) VALUES (?, ?, ?)').run(id, id, type);
    return id;
}

function rate(db, ownerId, id, {
    origin = 'Origin A', destination = 'Destination A',
    effective = '2026-11-20', expiration = '2026-12-14', slots = 11, deletedAt = null
} = {}) {
    db.prepare(`
        INSERT INTO rates (
            id, owner_company_id, rate_type, origin_port, destination_port, inland_delivery_location,
            commodity_type, carrier, contract_owner, contract_number, rate_20d, rate_40d, rate_40hc,
            rate_effective_date, rate_expiration_date, notes_1, rate_view, max_slots_allowed, deleted_at
        ) VALUES (
            ?, ?, 'Port to Port', ?, ?, 'Depot A', 'Test cargo', 'Carrier A', 'Owner A', ?,
            0, NULL, 321.25, ?, ?, 'Test note', 'test-view', ?, ?
        )
    `).run(id, ownerId, origin, destination, id, effective, expiration, slots, deletedAt);
    if (slots === null) db.prepare('UPDATE rates SET max_slots_allowed = NULL WHERE id = ?').run(id);
}

function sailing(db, ownerId, id, departure, arrival, { deletedAt = null } = {}) {
    db.prepare(`
        INSERT INTO sailings (
            id, owner_company_id, departure, arrival, transit_time, vessel, voyage, service,
            carrier, departure_port, arrival_port, deleted_at
        ) VALUES (?, ?, ?, ?, '3 days', 'Vessel A', ?, 'Service A', 'Carrier A', 'Origin A', 'Destination A', ?)
    `).run(id, ownerId, departure, arrival, id, deletedAt);
}

async function admin(app, method = 'GET', requestOptions = {}) {
    const response = await app.request(ROUTE + (requestOptions.query ?? ''), {
        cookie: false,
        csrf: false,
        ...requestOptions,
        method,
        headers: { 'X-Admin-API-Key': ADMIN_KEY, ...requestOptions.headers }
    });
    return { status: response.status, body: await response.json() };
}

function cli(args, { baseUrl, cwd, dbPath, input = '' }) {
    const script = path.join(__dirname, '..', '..', 'scripts', 'rateninja-admin.js');
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, ...args], {
            cwd,
            env: {
                ...process.env,
                SQLITE_DB_PATH: dbPath,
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

module.exports = { ADMIN_KEY, ROUTE, company, rate, sailing, admin, cli };
