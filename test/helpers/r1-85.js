'use strict';

const { spawn } = require('node:child_process');
const { createECDH, createPrivateKey } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { rate } = require('./r1-81');

const ADMIN_KEY = 'r1-85-synthetic-admin-key-000000000000';
const CSV_HEADER = 'Origin Port,Destination Port,Rate 20D,Rate 40D,Rate 40HC,As Of,Source';
const SOURCE_PAGE = '<main><span>20ft</span><b>$1,234</b><small>-4.2%</small>'
    + '<span>40ft</span><b>$2,456</b><small>+6%</small><span>40ft&nbsp;HC</span><b>$2,789</b></main>';
const CLI_PATH = path.join(__dirname, '..', '..', 'scripts', 'rateninja-admin.js');

// The certificate is for 127.0.0.1 and is trusted only by the fixture's CLI child.
const LOOPBACK_CERT = `-----BEGIN CERTIFICATE-----
MIIBjDCCATOgAwIBAgIBATAKBggqhkjOPQQDAjArMSkwJwYDVQQDDCBSYXRlTmlu
amEgbG9vcGJhY2sgSFRUUFMgZml4dHVyZTAgFw0yMDAxMDEwMDAwMDBaGA8yMDk5
MDEwMTAwMDAwMFowKzEpMCcGA1UEAwwgUmF0ZU5pbmphIGxvb3BiYWNrIEhUVFBT
IGZpeHR1cmUwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARnwjUWs0ew2HmBQ1cX
Qc4mm1uVSHcgfK+KAKd21LeQoztGr2BCm+9gts5HML/cbZaMqxaWjfVT6RYg5FKQ
SZAFo0YwRDAPBgNVHREECDAGhwR/AAABMAwGA1UdEwEB/wQCMAAwEwYDVR0lBAww
CgYIKwYBBQUHAwEwDgYDVR0PAQH/BAQDAgeAMAoGCCqGSM49BAMCA0cAMEQCIHEI
uCjCtavYr7cihgbXdvUQjdEutIKy5D1WtyHYCrrXAiA59TYjPdHLHLLoikTK69xu
NbM11KQ/oJ+RqEiZPX7VWQ==
-----END CERTIFICATE-----
`;

function loopbackFixtureKey() {
    // Reproduce the deliberately public test key that signed LOOPBACK_CERT.
    const curve = createECDH('prime256v1');
    const scalar = Buffer.alloc(32, 0x18);
    curve.setPrivateKey(scalar);
    const point = curve.getPublicKey();
    return createPrivateKey({
        format: 'jwk',
        key: {
            kty: 'EC', crv: 'P-256',
            x: point.subarray(1, 33).toString('base64url'),
            y: point.subarray(33, 65).toString('base64url'),
            d: scalar.toString('base64url')
        }
    }).export({ type: 'pkcs8', format: 'pem' });
}

function seedBenchmarkLanes(app) {
    const lanes = [
        ['Singapore', 'USEC'],
        ['Singapore', 'New York'],
        ['Hai Phong', 'Boston'],
        ['Yangon', 'Boston']
    ];
    lanes.forEach(([origin, destination], index) => {
        rate(app.db, app.company.id, 'download-lane-' + index, { origin, destination, expiration: '' });
    });
    // An entire page of different date windows for a single lane.
    for (let index = 0; index < 100; index += 1) {
        const effective = new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10);
        rate(app.db, app.company.id, 'download-window-' + index, {
            origin: 'Hai Phong', destination: 'Boston', effective, expiration: ''
        });
    }
}

function workspace(parent, { downloads = true } = {}) {
    const root = fs.mkdtempSync(path.join(parent, 'cli-'));
    const home = path.join(root, 'home');
    const cwd = path.join(root, 'cwd');
    const downloadsPath = path.join(home, 'Downloads');
    fs.mkdirSync(home);
    fs.mkdirSync(cwd);
    if (downloads) fs.mkdirSync(downloadsPath);
    return { root, home, cwd, downloads: downloadsPath };
}

async function listen(server) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        address: '127.0.0.1:' + server.address().port,
        close: () => new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        })
    };
}

async function fakeBenchmarkSource(directory, page) {
    const cert = path.join(directory, 'fixture-cert.pem');
    fs.writeFileSync(cert, LOOPBACK_CERT);
    const requests = [];
    const server = await listen(https.createServer({ cert: LOOPBACK_CERT, key: loopbackFixtureKey() }, (req, res) => {
        requests.push({ url: req.url, headers: req.headers });
        const { status = 200, body = SOURCE_PAGE } = page(req.url);
        res.writeHead(status, { 'Content-Type': 'text/html' }).end(body);
    }));
    return { baseUrl: 'https://' + server.address, cert, requests, close: server.close };
}

async function fakeLaneApi(lanes) {
    const requests = [];
    const server = await listen(http.createServer((req, res) => {
        requests.push({ method: req.method, url: req.url, key: req.headers['x-admin-api-key'] });
        const body = { data: lanes, meta: { total: lanes.length, pageSize: 100, page: 1 } };
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    }));
    return { baseUrl: 'http://' + server.address, requests, close: server.close };
}

function cli(args, { app, work, input = '', source, env = {} }) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args], {
            cwd: work.cwd,
            env: {
                ...process.env,
                HOME: work.home,
                USERPROFILE: work.home,
                SQLITE_DB_PATH: app.dbPath,
                RATE_NINJA_BASE_URL: app.baseUrl,
                RATE_NINJA_ADMIN_API_KEY: ADMIN_KEY,
                RATE_BENCHMARK_SOURCE_URL: source?.baseUrl ?? '',
                RATE_BENCHMARK_SOURCE_NAME: '',
                ...env,
                ...source && { NODE_EXTRA_CA_CERTS: source.cert }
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

module.exports = { ADMIN_KEY, CSV_HEADER, SOURCE_PAGE, seedBenchmarkLanes, workspace, fakeBenchmarkSource, fakeLaneApi, cli };
