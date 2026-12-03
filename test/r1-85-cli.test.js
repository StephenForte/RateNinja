'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { startApp } = require('./helpers/app');
const { applyAdminKey } = require('./helpers/r1-25');
const {
    ADMIN_KEY, CSV_HEADER, seedBenchmarkLanes, workspace, fakeBenchmarkSource, fakeLaneApi, cli
} = require('./helpers/r1-85');

const download = 'rate-benchmarks-download';
const view = 'rate-benchmarks-view';
const load = 'rate-benchmarks';
const usLane = destinationPort => ({ originPort: 'Singapore', destinationPort });
let app;
let source;
let rejectedDestinations;

before(async () => {
    app = await startApp();
    applyAdminKey(ADMIN_KEY);
    seedBenchmarkLanes(app);
    source = await fakeBenchmarkSource(app.directory, pathname => {
        if (rejectedDestinations?.some(destination => pathname.endsWith('-to-' + destination + '-fcl40'))) {
            return { status: 404 };
        }
        return {};
    });
});

after(async () => {
    try {
        await source?.close();
    } finally {
        await app?.close();
    }
});

function writeCsv(directory, name, rows, mtime = null) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, [CSV_HEADER, ...rows, ''].join('\n'));
    if (mtime !== null) fs.utimesSync(file, mtime, mtime);
    return file;
}

function storedBenchmarks() {
    return app.db.prepare(`
        SELECT origin_port AS originPort, destination_port AS destinationPort,
               rate_20d AS rate20d, rate_40d AS rate40d, rate_40hc AS rate40hc, as_of AS asOf, source
        FROM rate_benchmarks ORDER BY origin_port, destination_port
    `).all().map(row => ({ ...row }));
}

test('downloads every page of current lanes, then views and loads the new UTC CSV through the real app', async () => {
    const work = workspace(app.directory);
    const args = { app, work, source, env: { RATE_BENCHMARK_SOURCE_NAME: 'Sample, "synthetic"' } };
    const beforeRows = storedBenchmarks();
    source.requests.length = 0;
    const started = new Date().toISOString().slice(0, 10);
    const downloaded = await cli([download, '--json'], args);
    assert.equal(downloaded.status, 0, downloaded.stderr);
    const result = JSON.parse(downloaded.stdout);
    const day = path.basename(result.path).match(/^rate-benchmarks-(\d{4}-\d{2}-\d{2})\.csv$/)[1];
    assert.ok([started, new Date().toISOString().slice(0, 10)].includes(day), day);
    const file = path.join(work.downloads, `rate-benchmarks-${day}.csv`);
    assert.deepEqual(result, {
        path: file, written: 3, skipped: { noMapping: 1, pageNotFound: 0, noFigures: 0, invalidFigures: 0 }
    });
    assert.deepEqual(fs.readFileSync(file), Buffer.from([
        CSV_HEADER,
        `Hai Phong,Boston,1234,2456,2789,${day},"Sample, ""synthetic"""`,
        `Singapore,New York,1234,2456,2789,${day},"Sample, ""synthetic"""`,
        `Singapore,USEC,1234,2456,2789,${day},"Sample, ""synthetic"" (New York figure)"`,
        ''
    ].join('\n')));
    assert.deepEqual(source.requests.map(request => request.url), [
        '/lanes/vn-hai-phong-haiphong-to-us-ma-boston-fcl40',
        '/lanes/sg-singapore-to-us-ny-new-york-fcl40',
        '/lanes/sg-singapore-to-us-ny-new-york-fcl40'
    ]);
    for (const { headers } of source.requests) {
        assert.equal(headers['user-agent'], 'Rate benchmark downloader');
        assert.equal(headers['x-admin-api-key'], undefined);
        assert.equal(headers.authorization, undefined);
        assert.equal(headers.cookie, undefined);
    }

    const viewed = await cli([view], args);
    assert.equal(viewed.status, 0, viewed.stderr);
    assert.ok(viewed.stdout.startsWith(file + '\nAs Of: ' + day + '\n3 rows\n'));
    assert.match(viewed.stdout, /Singapore -> USEC:.*Sample, "synthetic" \(New York figure\)/);
    assert.deepEqual(storedBenchmarks(), beforeRows);

    const sent = await cli([load, '--latest', '--yes'], args);
    assert.equal(sent.status, 0, sent.stderr);
    assert.ok(sent.stdout.startsWith('Using benchmark CSV: ' + file + '\n'));
    assert.match(sent.stdout, /Loaded 3 rate benchmarks/);
    const expected = [['Hai Phong', 'Boston'], ['Singapore', 'New York'], ['Singapore', 'USEC']]
        .map(([originPort, destinationPort]) => ({
            originPort, destinationPort, rate20d: 1234, rate40d: 2456, rate40hc: 2789, asOf: day,
            source: destinationPort === 'USEC' ? 'Sample, "synthetic" (New York figure)' : 'Sample, "synthetic"'
        }));
    assert.deepEqual(storedBenchmarks(), expected);
    const listed = await cli([load, '--json'], args);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).rows.map(({ id, loadedAt, ...row }) => row), expected);
});

test('defaults to the working directory without Downloads and overwrites an explicit output file', async t => {
    const work = workspace(app.directory, { downloads: false });
    const api = await fakeLaneApi([usLane('Boston'), usLane('Miami')]);
    t.after(api.close);
    const args = { app: { ...app, baseUrl: api.baseUrl }, work, source };
    rejectedDestinations = ['us-fl-miami'];
    t.after(() => { rejectedDestinations = null; });
    const result = await cli([download], args);
    assert.equal(result.status, 0, result.stderr);
    const name = result.stdout.split('\n')[0];
    assert.match(name, /^rate-benchmarks-\d{4}-\d{2}-\d{2}\.csv$/);
    const file = path.join(work.cwd, name);
    assert.match(fs.readFileSync(file, 'utf8'), /Singapore,Boston,1234,2456,2789,[\d-]+,market index/);
    assert.match(result.stdout, /Wrote 1 lane\./);
    assert.match(result.stdout, /0 no mapping, 1 page not found, 0 no figures, 0 figures failed the check/);
    const explicit = path.join(work.root, 'other file.csv');
    fs.writeFileSync(explicit, 'old file');
    const override = await cli([download, '--out', explicit, '--json'], args);
    assert.equal(override.status, 0, override.stderr);
    assert.equal(JSON.parse(override.stdout).path, explicit);
    assert.deepEqual(fs.readFileSync(explicit), fs.readFileSync(file));
    assert.deepEqual(api.requests, Array.from({ length: 2 }, () => ({
        method: 'GET', url: '/api/admin/v1/reference/rate-date-ranges?page=1&pageSize=100', key: ADMIN_KEY
    })));
});

test('refuses a low-coverage download without creating or overwriting output', async t => {
    const work = workspace(app.directory);
    const api = await fakeLaneApi(['Boston', 'Charleston', 'Miami'].map(usLane));
    t.after(api.close);
    rejectedDestinations = ['us-sc-charleston', 'us-fl-miami'];
    t.after(() => { rejectedDestinations = null; });
    const args = { app: { ...app, baseUrl: api.baseUrl }, work, source };
    const result = await cli([download, '--json'], args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Only 1 of 3 mapped lanes.*page layout may have changed/);
    assert.deepEqual(JSON.parse(result.stdout), {
        path: null, written: 0, skipped: { noMapping: 0, pageNotFound: 2, noFigures: 0, invalidFigures: 0 }
    });
    assert.deepEqual(fs.readdirSync(work.downloads), []);
    const previous = path.join(work.downloads, 'rate-benchmarks-previous.csv');
    fs.writeFileSync(previous, 'preserve this');
    const second = await cli([download, '--out', previous], args);
    assert.equal(second.status, 1, second.stderr);
    assert.equal(fs.readFileSync(previous, 'utf8'), 'preserve this');
});

test('missing and non-HTTPS source configuration exit 2 without any requests', async t => {
    const work = workspace(app.directory);
    const api = await fakeLaneApi([usLane('Boston')]);
    t.after(api.close);
    source.requests.length = 0;
    for (const url of ['', api.baseUrl]) {
        const result = await cli([download], {
            app: { ...app, baseUrl: api.baseUrl }, work, source, env: { RATE_BENCHMARK_SOURCE_URL: url }
        });
        assert.equal(result.status, 2);
        assert.match(result.stderr, /RATE_BENCHMARK_SOURCE_URL.*HTTPS/);
    }
    assert.deepEqual(api.requests, []);
    assert.deepEqual(source.requests, []);
    assert.deepEqual(fs.readdirSync(work.downloads), []);
});

test('view and --latest choose newest modification time and accept an explicit view path', async () => {
    const work = workspace(app.directory);
    const args = { app, work };
    const older = writeCsv(work.downloads, 'rate-benchmarks-2025-02-01.csv', [
        'Port Older,Port Sample,111,222,333,2025-02-01,older'
    ], 1_700_000_000);
    const newest = writeCsv(work.downloads, 'rate-benchmarks-2025-01-01.csv', [
        'Port A,Port B,111,222,333,2025-01-02,newest',
        'Port C,Port D,112,223,334,2025-01-01,newest'
    ], 1_700_000_100);
    writeCsv(work.downloads, 'other.csv', [], 1_700_000_200);
    fs.mkdirSync(path.join(work.downloads, 'rate-benchmarks-directory.csv'));

    const viewed = await cli([view], { ...args, env: { RATE_NINJA_ADMIN_API_KEY: '' } });
    assert.equal(viewed.status, 0, viewed.stderr);
    assert.ok(viewed.stdout.startsWith(newest + '\nAs Of: 2025-01-01, 2025-01-02\n2 rows\n'));
    assert.match(viewed.stdout, /Port A -> Port B/);
    assert.match(viewed.stdout, /Port C -> Port D/);
    const explicit = await cli([view, '--file', older], args);
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.ok(explicit.stdout.startsWith(older + '\nAs Of: 2025-02-01\n'));
    assert.match(explicit.stdout, /Port Older -> Port Sample/);

    const beforeRows = storedBenchmarks();
    const declined = await cli([load, '--latest'], { ...args, input: 'n\n' });
    assert.equal(declined.status, 0, declined.stderr);
    assert.ok(declined.stdout.startsWith('Using benchmark CSV: ' + newest + '\n'));
    assert.match(declined.stdout, /Load 2 rate benchmarks\? \[y\/N\] Cancelled\./);
    assert.deepEqual(storedBenchmarks(), beforeRows);
    const conflict = await cli([load, '--latest', '--file', older, '--yes'], args);
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /Use either --file or --latest/);
    assert.deepEqual(storedBenchmarks(), beforeRows);
});

test('reports a missing or invalid benchmark CSV without loading', async () => {
    const work = workspace(app.directory);
    const args = { app, work };
    for (const command of [[view], [load, '--latest', '--yes']]) {
        const missing = await cli(command, args);
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /No rate-benchmarks-\*\.csv file found in Downloads/);
    }

    const bad = path.join(work.downloads, 'rate-benchmarks-bad.csv');
    fs.writeFileSync(bad, 'invalid,header\n');
    const invalid = await cli([view, '--file', bad], args);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Benchmark CSV header must be/);
});

test('menu options 17 and 18 run download and view, and option 16 offers the downloaded path', async t => {
    const work = workspace(app.directory);
    const api = await fakeLaneApi([usLane('Boston')]);
    t.after(api.close);
    const beforeRows = storedBenchmarks();
    const result = await cli([], { app: { ...app, baseUrl: api.baseUrl }, work, source, input: '17\n18\n16\n\nn\n8\n' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^17\. Download rate benchmarks$/m);
    assert.match(result.stdout, /^18\. View latest benchmark file$/m);
    const [name] = fs.readdirSync(work.downloads);
    const file = path.join(work.downloads, name);
    assert.ok(result.stdout.includes(file + '\nAs Of: '));
    assert.ok(result.stdout.includes('Benchmark CSV path: [' + file + ']'));
    assert.match(result.stdout, /Load 1 rate benchmark\? \[y\/N\] Cancelled\./);
    assert.equal(api.requests.length, 1);
    assert.deepEqual(storedBenchmarks(), beforeRows);
});
