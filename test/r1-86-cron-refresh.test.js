'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { startApp } = require('./helpers/app');
const { rate, benchmark } = require('./helpers/r1-81');
const { applyAdminKey } = require('./helpers/r1-25');
const {
    ADMIN_KEY, cli, closedPort, fakeBenchmarkSource, figuresPage, filesUnder, loggingProxy, workspace
} = require('./helpers/r1-86');

const BOSTON = '/lanes/sg-singapore-to-us-ma-boston-fcl40';
const NEW_YORK = '/lanes/sg-singapore-to-us-ny-new-york-fcl40';
const FLAG = ['auto-pull-forward', '--yes', '--refresh-benchmarks'];
// Web service plus the CloudBBS cron, unchanged from origin/main at the R1-85 merge.
const UNCHANGED_SERVICES_SHA256 = '30f29cec6fb4f746ff64417b04becc0e41f704f29cf4fe5f2ad55b229463ef43';

const log = [];
const gate = { lanes: false, put: false };
let app;
let source;
let proxy;
let pageBody = figuresPage(1111, 2222, 3333);

function utcDay(offset) {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset))
        .toISOString().slice(0, 10);
}

function storedBenchmarks() {
    return app.db.prepare(`
        SELECT id, origin_port, destination_port, rate_20d, rate_40d, rate_40hc, as_of, source, loaded_at
        FROM rate_benchmarks ORDER BY id
    `).all();
}

function rateRows() {
    return app.db.prepare(`
        SELECT id, origin_port, destination_port, rate_20d, rate_40d, rate_40hc,
               rate_effective_date, deleted_at
        FROM rates ORDER BY id
    `).all();
}

function liveLanePrices() {
    return app.db.prepare(`
        SELECT origin_port AS originPort, destination_port AS destinationPort,
               rate_20d AS rate20d, rate_40d AS rate40d, rate_40hc AS rate40hc
        FROM rates
        WHERE deleted_at IS NULL
          AND rate_expiration_date = (
            SELECT MAX(newer.rate_expiration_date) FROM rates AS newer
            WHERE newer.deleted_at IS NULL
              AND newer.origin_port = rates.origin_port
              AND newer.destination_port = rates.destination_port
              AND newer.rate_expiration_date IS NOT NULL
          )
        ORDER BY origin_port, destination_port
    `).all().map(row => ({ ...row }));
}

function clearPullForwardRuns() {
    app.db.prepare(`DELETE FROM data_operations WHERE actor_user_id = 'system:auto-pull-forward'`).run();
}

function phases(records) {
    return records.map(record => {
        if (record.side === 'source') return 'source';
        if (record.url.startsWith('/api/admin/v1/reference/rate-date-ranges')) return 'lanes';
        if (record.method === 'PUT' && record.url.startsWith('/api/admin/v1/data/rate-benchmarks')) return 'put';
        if (record.method === 'POST' && record.url.startsWith('/api/admin/v1/data/auto-pull-forward')) return 'build';
        return record.method + ' ' + record.url;
    });
}

function assertSecretAbsent(result) {
    assert.equal(`${result.stdout}${result.stderr}`.includes(ADMIN_KEY), false);
}

async function run(args, { sourceUrl = source.baseUrl, cert = source.cert } = {}) {
    const work = workspace(app.directory);
    log.length = 0;
    const result = await cli(args, {
        work,
        baseUrl: proxy.baseUrl,
        dbPath: path.join(work.root, 'unused.db'),
        sourceUrl,
        cert
    });
    result.files = { home: filesUnder(work.home), cwd: filesUnder(work.cwd) };
    result.phases = phases(log);
    assertSecretAbsent(result);
    return result;
}

before(async () => {
    app = await startApp();
    applyAdminKey(ADMIN_KEY);
    const today = utcDay(0);
    const expiration = utcDay(20);
    for (const [id, destination] of [['r186-boston', 'Boston'], ['r186-newyork', 'New York']]) {
        rate(app.db, app.company.id, id, {
            origin: 'Singapore', destination, expiration,
            rate20d: 100, rate40d: 200, rate40hc: 300
        });
        benchmark(app.db, {
            origin: 'Singapore', destination,
            rate20d: 400, rate40d: 500, rate40hc: 600,
            asOf: today, source: 'stored fixture', loadedAt: '2026-12-01T00:00:00.000Z'
        });
    }
    benchmark(app.db, {
        origin: 'Yangon', destination: 'Boston',
        rate20d: 410, rate40d: 510, rate40hc: 610,
        asOf: today, source: 'untouched fixture', loadedAt: '2026-12-01T00:00:00.000Z'
    });
    source = await fakeBenchmarkSource(app.directory, url => {
        log.push({ side: 'source', method: 'GET', url });
        return { body: pageBody };
    });
    proxy = await loggingProxy(app.baseUrl, log, gate);
});

after(async () => {
    try {
        await proxy?.close();
        await source?.close();
    } finally {
        await app?.close();
    }
});

test('refresh loads the fake source, then the build is priced from those rows', async (t) => {
    const storedPrices = [
        { originPort: 'Singapore', destinationPort: 'Boston', rate20d: 400, rate40d: 500, rate40hc: 600 },
        { originPort: 'Singapore', destinationPort: 'New York', rate20d: 400, rate40d: 500, rate40hc: 600 }
    ];
    const freshPrices = [
        { originPort: 'Singapore', destinationPort: 'Boston', rate20d: 1111, rate40d: 2222, rate40hc: 3333 },
        { originPort: 'Singapore', destinationPort: 'New York', rate20d: 1111, rate40d: 2222, rate40hc: 3333 }
    ];

    await t.test('a missing source address still builds from the stored rows and exits 1', async () => {
        const before = storedBenchmarks();
        const result = await run(FLAG, { sourceUrl: '', cert: '' });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /valid HTTPS address/);
        assert.match(result.stderr, /Benchmarks were not loaded\./);
        assert.equal(result.stdout.includes('Loaded'), false);
        assert.match(result.stdout, /Automatic pull-forward result/);
        assert.match(result.stdout, /completed/);
        assert.match(result.stdout, /2 priced/);
        assert.deepEqual(result.phases, ['build']);
        assert.deepEqual(storedBenchmarks(), before);
        assert.deepEqual(liveLanePrices(), storedPrices);
    });

    await t.test('a healthy source loads every row in one PUT, then prices the build', async () => {
        clearPullForwardRuns();
        pageBody = figuresPage(1111, 2222, 3333);
        const yangon = storedBenchmarks().find(row => row.origin_port === 'Yangon');
        const result = await run(FLAG);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.phases, ['lanes', 'source', 'source', 'put', 'build']);
        assert.deepEqual(log.filter(event => event.side === 'source').map(event => event.url), [BOSTON, NEW_YORK]);
        const loadedAt = result.stdout.indexOf('Loaded 2 rate benchmarks.');
        assert.ok(loadedAt >= 0 && loadedAt < result.stdout.indexOf('Automatic pull-forward'));
        assert.match(result.stdout, /2 priced/);
        assert.deepEqual(result.files.home, []);
        assert.deepEqual(result.files.cwd, []);
        const puts = log.filter(event => event.method === 'PUT');
        assert.equal(puts.length, 1);
        assert.deepEqual(JSON.parse(puts[0].body).rows.map(row => (
            [row.originPort, row.destinationPort, row.rate20d, row.rate40d, row.rate40hc, row.source]
        )), [
            ['Singapore', 'Boston', 1111, 2222, 3333, 'synthetic index'],
            ['Singapore', 'New York', 1111, 2222, 3333, 'synthetic index']
        ]);
        assert.deepEqual(liveLanePrices(), freshPrices);
        const loaded = storedBenchmarks().filter(row => row.origin_port === 'Singapore')
            .sort((left, right) => left.destination_port.localeCompare(right.destination_port));
        assert.deepEqual(loaded.map(row => (
            [row.destination_port, row.rate_20d, row.rate_40d, row.rate_40hc, row.source]
        )), [
            ['Boston', 1111, 2222, 3333, 'synthetic index'],
            ['New York', 1111, 2222, 3333, 'synthetic index']
        ]);
        assert.deepEqual(storedBenchmarks().find(row => row.origin_port === 'Yangon'), yangon);
    });

    await t.test('a later run that skips for recent_run still loads benchmarks and exits 0', async () => {
        pageBody = figuresPage(1500, 2500, 3500);
        const ratesBefore = rateRows();
        const yangon = storedBenchmarks().find(row => row.origin_port === 'Yangon');
        const result = await run(FLAG);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.indexOf('Loaded 2 rate benchmarks.') < result.stdout.indexOf('recent_run'));
        assert.deepEqual(rateRows(), ratesBefore);
        assert.deepEqual(storedBenchmarks().filter(row => row.origin_port === 'Singapore').map(row => row.rate_20d), [
            1500, 1500
        ]);
        assert.deepEqual(storedBenchmarks().find(row => row.origin_port === 'Yangon'), yangon);
        assert.deepEqual(result.files.home, []);
        assert.deepEqual(result.files.cwd, []);
    });

    async function expectFailedRefresh(stderrPattern, expectedPhases, options = {}) {
        const before = storedBenchmarks();
        const ratesBefore = rateRows();
        gate.lanes = Boolean(options.lanes);
        gate.put = Boolean(options.put);
        try {
            const result = await run(FLAG, options);
            assert.equal(result.status, 1, result.stderr + result.stdout);
            assert.match(result.stderr, stderrPattern);
            assert.match(result.stderr, /Benchmarks were not loaded\./);
            assert.equal(result.stdout.includes('Loaded'), false);
            assert.match(result.stdout, /Automatic pull-forward result/);
            assert.match(result.stdout, /recent_run/);
            assert.deepEqual(result.phases, expectedPhases);
            assert.deepEqual(storedBenchmarks(), before);
            assert.deepEqual(rateRows(), ratesBefore);
            assert.deepEqual(result.files.home, []);
            assert.deepEqual(result.files.cwd, []);
        } finally {
            gate.lanes = false;
            gate.put = false;
        }
    }

    await t.test('an address that is not https does not fetch and still exits 1', async () => {
        await expectFailedRefresh(/valid HTTPS address/, ['build'], { sourceUrl: 'http://127.0.0.1:9/index', cert: '' });
        await expectFailedRefresh(/valid HTTPS address/, ['build'], {
            sourceUrl: 'https://user:pass@127.0.0.1/index', cert: ''
        });
    });

    await t.test('unreadable lanes leave storage unchanged, then the build runs', async () => {
        await expectFailedRefresh(/lanes_unavailable/, ['lanes', 'build'], { lanes: true });
    });

    await t.test('a download the guard refuses is not loaded', async () => {
        pageBody = '<main>No figures</main>';
        await expectFailedRefresh(/benchmark page layout/, ['lanes', 'source', 'source', 'build']);
        pageBody = figuresPage(1111, 2222, 3333);
    });

    await t.test('a refused PUT leaves storage unchanged and the build still runs', async () => {
        pageBody = figuresPage(1111, 2222, 3333);
        await expectFailedRefresh(/Synthetic benchmark load was refused/, [
            'lanes', 'source', 'source', 'put', 'build'
        ], { put: true });
        const puts = log.filter(event => event.method === 'PUT');
        assert.equal(puts.length, 1);
        assert.equal(JSON.parse(puts[0].body).rows.length, 2);
    });

    await t.test('a source that is down is not loaded and the build still exits 1', async () => {
        const port = await closedPort();
        await expectFailedRefresh(/Network failure/, ['lanes', 'build'], {
            sourceUrl: `https://127.0.0.1:${port}/index`
        });
    });
});

test('the flag without --yes exits 2 and contacts nothing', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r186-noyes-'));
    const requests = [];
    const appServer = http.createServer((req, res) => {
        requests.push(req.method + ' ' + req.url);
        res.writeHead(500).end();
    });
    const sourceServer = http.createServer((req, res) => {
        requests.push('source ' + req.url);
        res.writeHead(500).end();
    });
    appServer.on('connection', () => requests.push('app-connection'));
    sourceServer.on('connection', () => requests.push('source-connection'));
    await new Promise(resolve => appServer.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => sourceServer.listen(0, '127.0.0.1', resolve));
    try {
        const work = workspace(directory);
        const base = {
            work,
            baseUrl: 'http://127.0.0.1:' + appServer.address().port,
            dbPath: path.join(directory, 'unused.db'),
            sourceUrl: 'https://127.0.0.1:' + sourceServer.address().port + '/'
        };
        for (const args of [
            ['auto-pull-forward', '--refresh-benchmarks'],
            ['auto-pull-forward', '--refresh-benchmarks', '--json']
        ]) {
            const result = await cli(args, base);
            assert.equal(result.status, 2, result.stderr);
            assert.match(result.stderr, /requires --yes/);
            assert.match(result.stderr, /does not load benchmarks/);
            assert.equal(result.stdout, '');
            assertSecretAbsent(result);
        }
        assert.deepEqual(requests, []);
        assert.deepEqual(filesUnder(work.home), []);
        assert.deepEqual(filesUnder(work.cwd), []);
    } finally {
        appServer.close();
        sourceServer.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('without the flag the command matches the R1-80 CLI and never calls the source', async () => {
    const plan = {
        today: '2026-12-01',
        owners: [{
            ownerId: 'test-owner', status: 'planned', anchorDate: '2026-12-14',
            window: { start: '2026-12-15', end: '2027-01-14' },
            fillRange: { start: '2026-12-13', end: '2027-01-14' },
            rates: { copied: 4, replaced: 1 }, sailings: { copied: 55, replaced: 2 }
        }]
    };
    const posted = {
        today: plan.today,
        owners: [{ ...plan.owners[0], status: 'completed' }]
    };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r186-plain-'));
    const requests = [];
    const sourceHits = [];
    const appServer = http.createServer((req, res) => {
        requests.push({ method: req.method, url: req.url });
        const body = req.method === 'GET' ? plan : posted;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
    });
    const sourceServer = http.createServer((req, res) => {
        sourceHits.push(req.url);
        res.writeHead(500).end();
    });
    await new Promise(resolve => appServer.listen(0, '127.0.0.1', resolve));
    await new Promise(resolve => sourceServer.listen(0, '127.0.0.1', resolve));
    try {
        const work = workspace(directory);
        const base = {
            work,
            baseUrl: 'http://127.0.0.1:' + appServer.address().port,
            dbPath: path.join(directory, 'unused.db'),
            sourceUrl: 'https://127.0.0.1:' + sourceServer.address().port + '/'
        };
        const preview = await cli(['auto-pull-forward', '--json'], base);
        assert.equal(preview.status, 0, preview.stderr);
        assert.deepEqual(JSON.parse(preview.stdout), plan);
        const text = await cli(['auto-pull-forward'], base);
        assert.equal(text.status, 0, text.stderr);
        assert.match(text.stdout, /Automatic pull-forward plan/);
        assert.match(text.stdout, /2026-12-13 to 2027-01-14.*55 copied, 2 replaced/);
        const applied = await cli(['auto-pull-forward', '--yes', '--json'], base);
        assert.equal(applied.status, 0, applied.stderr);
        assert.deepEqual(JSON.parse(applied.stdout), posted);
        const confirmed = await cli([], { ...base, input: '15\ny\n8\n' });
        assert.equal(confirmed.status, 0, confirmed.stderr);
        assert.match(confirmed.stdout, /Automatic pull-forward plan[\s\S]*Pull rates and sailings forward\? \[y\/N\][\s\S]*Automatic pull-forward result/);
        assert.equal(confirmed.stdout.includes('Loaded'), false);
        assert.deepEqual(requests.map(request => request.method + ' ' + request.url), [
            'GET /api/admin/v1/data/auto-pull-forward',
            'GET /api/admin/v1/data/auto-pull-forward',
            'POST /api/admin/v1/data/auto-pull-forward',
            'GET /api/admin/v1/data/auto-pull-forward',
            'POST /api/admin/v1/data/auto-pull-forward'
        ]);
        assert.deepEqual(sourceHits, []);
        for (const result of [preview, text, applied, confirmed]) assertSecretAbsent(result);
    } finally {
        appServer.close();
        sourceServer.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('a successful refresh keeps the build exit code when an owner fails', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r186-owner-'));
    const requests = [];
    const localSource = await fakeBenchmarkSource(directory, () => ({ body: figuresPage(1111, 2222, 3333) }));
    const appServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            requests.push({ method: req.method, url: req.url, body });
            res.writeHead(200, { 'content-type': 'application/json' });
            if (req.url.startsWith('/api/admin/v1/reference/rate-date-ranges')) {
                res.end(JSON.stringify({
                    data: [{ originPort: 'Singapore', destinationPort: 'Boston' }],
                    meta: { total: 1, pageSize: 100, page: 1 }
                }));
                return;
            }
            if (req.method === 'PUT') {
                res.end(JSON.stringify({ rowCount: JSON.parse(body).rows.length }));
                return;
            }
            res.end(JSON.stringify({
                today: '2026-12-02',
                owners: [{ ownerId: 'owner-a', status: 'failed', reason: 'owner_failed' }]
            }));
        });
    });
    await new Promise(resolve => appServer.listen(0, '127.0.0.1', resolve));
    try {
        const work = workspace(directory);
        const result = await cli(FLAG, {
            work,
            baseUrl: 'http://127.0.0.1:' + appServer.address().port,
            dbPath: path.join(directory, 'unused.db'),
            sourceUrl: localSource.baseUrl,
            cert: localSource.cert
        });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stderr, '');
        assert.ok(result.stdout.indexOf('Loaded 1 rate benchmark.') < result.stdout.indexOf('owner_failed'));
        assert.deepEqual(requests.map(request => request.method + ' ' + request.url.split('?')[0]), [
            'GET /api/admin/v1/reference/rate-date-ranges',
            'PUT /api/admin/v1/data/rate-benchmarks',
            'POST /api/admin/v1/data/auto-pull-forward'
        ]);
        assert.equal(JSON.parse(requests[1].body).rows.length, 1);
        assert.deepEqual(localSource.requests.map(request => request.url), [BOSTON]);
        assert.deepEqual(filesUnder(work.home), []);
        assertSecretAbsent(result);

        requests.length = 0;
        localSource.requests.length = 0;
        const jsonResult = await cli([...FLAG, '--json'], {
            work,
            baseUrl: 'http://127.0.0.1:' + appServer.address().port,
            dbPath: path.join(directory, 'unused.db'),
            sourceUrl: localSource.baseUrl,
            cert: localSource.cert
        });
        assert.equal(jsonResult.status, 1, jsonResult.stderr);
        assert.match(jsonResult.stderr, /^Loaded 1 rate benchmark\.\n$/);
        assert.equal(jsonResult.stdout.includes('Loaded'), false);
        assert.equal(JSON.parse(jsonResult.stdout).owners[0].reason, 'owner_failed');
        assertSecretAbsent(jsonResult);
    } finally {
        appServer.close();
        await localSource.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('render.yaml refreshes benchmarks on the pull-forward cron only', () => {
    const yaml = fs.readFileSync(path.join(__dirname, '..', 'render.yaml'), 'utf8');
    const marker = '\n  - type: cron\n    name: rate-ninja-auto-pull-forward\n';
    const at = yaml.indexOf(marker);
    assert.ok(at > 0);
    const head = yaml.slice(0, at + 1);
    assert.equal(crypto.createHash('sha256').update(head).digest('hex'), UNCHANGED_SERVICES_SHA256);
    assert.equal(yaml.slice(at + 1), [
        '  - type: cron',
        '    name: rate-ninja-auto-pull-forward',
        '    runtime: node',
        '    plan: starter',
        '    schedule: "23 1 1,15 * *"',
        '    buildCommand: npm install',
        '    startCommand: node scripts/rateninja-admin.js auto-pull-forward --yes --refresh-benchmarks',
        '    envVars:',
        '      - key: NODE_VERSION',
        '        value: "26.12.1"',
        '      - key: RATE_NINJA_ADMIN_API_KEY',
        '        sync: false',
        '      - key: RATE_BENCHMARK_SOURCE_URL',
        '        sync: false',
        '      - key: RATE_BENCHMARK_SOURCE_NAME',
        '        sync: false',
        ''
    ].join('\n'));
});
