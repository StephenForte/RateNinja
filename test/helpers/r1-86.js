'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { SOURCE_PAGE, fakeBenchmarkSource, workspace } = require('./r1-85');

const ADMIN_KEY = 'r1-86-synthetic-admin-key-000000000000';
const CLI_PATH = path.join(__dirname, '..', '..', 'scripts', 'rateninja-admin.js');

function figuresPage(rate20d, rate40d, rate40hc) {
    return SOURCE_PAGE
        .replace('$1,234', '$' + rate20d)
        .replace('$2,456', '$' + rate40d)
        .replace('$2,789', '$' + rate40hc);
}

function filesUnder(directory) {
    const found = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) found.push(...filesUnder(full));
        else if (entry.isFile()) found.push(full);
    }
    return found.sort();
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function closedPort() {
    const server = await listen(http.createServer());
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
}

// Forwards to the local app and records every request. gate.lanes or gate.put
// answers that one route itself so a test can refuse it without touching storage.
function loggingProxy(target, log, gate) {
    const server = http.createServer(async (req, res) => {
        const chunks = [];
        try {
            for await (const chunk of req) chunks.push(chunk);
        } catch (error) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'proxy_read_failed', message: error.message }));
            return;
        }
        const body = Buffer.concat(chunks);
        log.push({ side: 'app', method: req.method, url: req.url, body: body.toString('utf8') });
        const failLanes = gate.lanes && req.url.startsWith('/api/admin/v1/reference/rate-date-ranges');
        const failPut = gate.put && req.method === 'PUT' && req.url.startsWith('/api/admin/v1/data/rate-benchmarks');
        if (failLanes || failPut) {
            const error = failLanes ? 'lanes_unavailable' : 'benchmark_load_refused';
            const message = failLanes
                ? 'The lanes could not be read.'
                : 'Synthetic benchmark load was refused.';
            res.writeHead(failLanes ? 500 : 400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error, message }));
            return;
        }
        try {
            const headers = {};
            for (const [key, value] of Object.entries(req.headers)) {
                if (key === 'host' || key === 'content-length' || key === 'connection' || key === 'transfer-encoding') {
                    continue;
                }
                headers[key] = value;
            }
            const upstream = await fetch(new URL(req.url, target), {
                method: req.method,
                headers,
                body: body.length ? body : undefined
            });
            const payload = Buffer.from(await upstream.arrayBuffer());
            res.writeHead(upstream.status, {
                'content-type': upstream.headers.get('content-type') || 'application/json'
            });
            res.end(payload);
        } catch (error) {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'proxy_failed', message: error.message }));
        }
    });
    return listen(server).then(running => ({
        baseUrl: 'http://127.0.0.1:' + running.address().port,
        close: () => new Promise((resolve, reject) => running.close(error => error ? reject(error) : resolve()))
    }));
}

function cli(args, {
    work, baseUrl, dbPath, sourceUrl = '', sourceName = 'synthetic index', cert = '', input = ''
}) {
    const env = {
        ...process.env,
        HOME: work.home,
        USERPROFILE: work.home,
        SQLITE_DB_PATH: dbPath,
        RATE_NINJA_BASE_URL: baseUrl,
        RATE_NINJA_ADMIN_API_KEY: ADMIN_KEY,
        RATE_BENCHMARK_SOURCE_URL: sourceUrl,
        RATE_BENCHMARK_SOURCE_NAME: sourceName
    };
    if (cert) env.NODE_EXTRA_CA_CERTS = cert;
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: work.cwd, env });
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
    ADMIN_KEY,
    cli,
    closedPort,
    fakeBenchmarkSource,
    figuresPage,
    filesUnder,
    loggingProxy,
    workspace
};
