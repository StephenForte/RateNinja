'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const {
    COMPANY_TYPE_CONTRACT_OWNER, COMPANY_TYPE_CUSTOMER, insertCompany, insertUser, insertRate, insertMargin, utcDay
} = require('./r1-19');

const ADMIN_KEY = 'r176-lane-sample-admin-key-0123456789';
const RATE_WINDOW = { effective: utcDay(0), expiration: utcDay(40) };

function addRate(db, { id, owner, origin, destination, type, rate20 = null, rate40 = null, maxSlotsAllowed }) {
    insertRate(db, {
        id,
        owner,
        origin,
        destination,
        rate20,
        rate40,
        rate40hc: null,
        effective: RATE_WINDOW.effective,
        expiration: RATE_WINDOW.expiration,
        maxSlotsAllowed
    });
    db.prepare('UPDATE rates SET rate_type = ? WHERE id = ?').run(type, id);
}

function customerCompany(db, { id, name, ownerId }) {
    insertCompany(db, { id, name, type: COMPANY_TYPE_CUSTOMER });
    insertMargin(db, { id: `margin-${id}`, owner: ownerId, customer: id, percent: 0, number: 0 });
}

function seedLaneWorld(db) {
    const owners = {
        buyer: 'lane-owner',
        short: 'lane-short-owner',
        thin: 'lane-thin-owner'
    };
    insertCompany(db, { id: owners.buyer, name: 'Synthetic Lane Owner', type: COMPANY_TYPE_CONTRACT_OWNER });
    insertCompany(db, { id: owners.short, name: 'Short Lane Owner', type: COMPANY_TYPE_CONTRACT_OWNER });
    insertCompany(db, { id: owners.thin, name: 'Thin Lane Owner', type: COMPANY_TYPE_CONTRACT_OWNER });
    insertCompany(db, { id: 'lane-wide-owner', name: 'Wide Lane Owner', type: COMPANY_TYPE_CONTRACT_OWNER });
    const companies = {
        buyer: 'lane-comma',
        short: 'lane-short',
        thin: 'lane-thin',
        wide: 'lane-wide'
    };
    customerCompany(db, { id: companies.buyer, name: 'Comma Freight Co', ownerId: owners.buyer });
    customerCompany(db, { id: companies.short, name: 'Short Lane Co', ownerId: owners.short });
    customerCompany(db, { id: companies.thin, name: 'Thin Over Co', ownerId: owners.thin });
    customerCompany(db, { id: companies.wide, name: 'Wide Slot Co', ownerId: 'lane-wide-owner' });

    const users = {
        buyer: { id: 'user-lane', username: 'lane buyer', displayName: 'Lane Buyer', companyId: companies.buyer },
        short: { id: 'user-lane-short', username: 'short-lanes', displayName: 'Short Lanes', companyId: companies.short },
        thin: { id: 'user-lane-thin', username: 'thin-over', displayName: 'Thin Over', companyId: companies.thin },
        wide: { id: 'user-lane-wide', username: 'wide-slots', displayName: 'Wide Slots', companyId: companies.wide },
        disabled: { id: 'user-lane-disabled', username: 'lane-disabled', displayName: 'Lane Disabled', companyId: companies.buyer },
        owner: { id: 'user-lane-owner', username: 'lane-owner-user', displayName: 'Lane Owner', companyId: owners.buyer }
    };
    for (const user of Object.values(users)) insertUser(db, user);
    db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(users.disabled.id);

    for (let index = 0; index < 32; index += 1) {
        const origin = index < 10 ? 'Long Beach, CA' : `Port ${index}`;
        const destination = `Dest ${index}`;
        const type = index % 5 === 0 ? 'Ramp to Ramp' : 'Port to Port';
        const bucket = index % 4;
        const common = { owner: owners.buyer, origin, destination, type };
        if (bucket === 0) {
            addRate(db, { ...common, id: `lane-${index}-low`, rate40: 1000 + index, maxSlotsAllowed: 1 });
            addRate(db, { ...common, id: `lane-${index}-high`, rate40: 2000 + index, maxSlotsAllowed: 4 });
            addRate(db, { ...common, id: `lane-${index}-box`, rate20: 1600 + index, maxSlotsAllowed: null });
        } else if (bucket === 1) {
            addRate(db, { ...common, id: `lane-${index}-open`, rate40: 1800 + index, maxSlotsAllowed: null });
        } else if (bucket === 2) {
            addRate(db, { ...common, id: `lane-${index}-cap`, rate40: 1500 + index, maxSlotsAllowed: 2 });
            addRate(db, { ...common, id: `lane-${index}-zero`, rate40: 1100 + index, maxSlotsAllowed: 0 });
            addRate(db, { ...common, id: `lane-${index}-box`, rate20: 1700 + index, maxSlotsAllowed: null });
        } else {
            addRate(db, { ...common, id: `lane-${index}-zero`, rate40: 1700 + index, maxSlotsAllowed: 0 });
        }
    }

    for (let index = 0; index < 24; index += 1) {
        addRate(db, {
            id: `short-${index}`,
            owner: owners.short,
            origin: `Short ${index}`,
            destination: 'Away',
            type: 'Port to Port',
            rate40: 900 + index,
            maxSlotsAllowed: null
        });
    }

    for (let index = 0; index < 25; index += 1) {
        addRate(db, {
            id: `thin-${index}`,
            owner: owners.thin,
            origin: `Thin ${index}`,
            destination: 'Away',
            type: 'Port to Port',
            rate40: 800 + index,
            maxSlotsAllowed: index < 5 ? 3 : null
        });
    }

    for (let index = 0; index < 30; index += 1) {
        const limit = index < 8 ? 999 : index < 25 ? 1000 : 0;
        addRate(db, {
            id: `wide-${index}`,
            owner: 'lane-wide-owner',
            origin: `Wide ${index}`,
            destination: 'Quay',
            type: 'Port to Port',
            rate40: 50,
            maxSlotsAllowed: limit,
            effective: utcDay(0),
            expiration: utcDay(0)
        });
    }

    return { companies, users, owners };
}

function runLaneCli(args, { env = {}, input = '', baseUrl, dbPath, cwd, timeoutMs = 15000 } = {}) {
    const cliEnv = {
        ...process.env,
        RATE_NINJA_BASE_URL: baseUrl,
        SQLITE_DB_PATH: dbPath,
        ...env
    };
    if (!Object.prototype.hasOwnProperty.call(env, 'RATE_NINJA_ADMIN_API_KEY')) {
        delete cliEnv.RATE_NINJA_ADMIN_API_KEY;
    }
    return new Promise(resolve => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'rateninja-admin.js'), ...args], {
            cwd: cwd || path.join(__dirname, '..', '..'),
            env: cliEnv,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            child.kill('SIGTERM');
            resolve({ status: 124, stdout, stderr: `${stderr}\nCLI timed out\n` });
        }, timeoutMs);
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        child.stdin.end(input);
        child.once('close', code => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ status: code, stdout, stderr });
        });
    });
}

module.exports = {
    ADMIN_KEY,
    seedLaneWorld,
    runLaneCli
};
