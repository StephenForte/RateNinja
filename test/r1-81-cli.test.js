'use strict';

process.env.RATE_NINJA_ADMIN_API_KEY = 'r1-81-synthetic-admin-key-000000000000';
process.env.SESSION_SECRET = 'r181-test-session-secret-value-which-is-long';
process.env.OAUTH_SIGNING_SECRET = 'r181-test-oauth-signing-secret-value-long';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { resetAdminApiWindowForTests } = require('../lib/admin-api-key');
const { startApp } = require('./helpers/app');
const { ADMIN_KEY, ROUTE, cli } = require('./helpers/r1-81');

const MENU = [
    '1. rate-date-ranges',
    '2. origin-ports',
    '3. destination-ports',
    '4. contract-owners',
    '5. sailing-date-ranges',
    '6. predictive-date-ranges',
    '7. companies',
    '8. quit',
    '9. Post this information to the CloudBBS',
    '10. Run client agent',
    '11. Preview managed agent prompts',
    '12. Run managed agents',
    '13. Queue sample managed agents',
    '14. Create sample swarm lane CSV',
    '15. Pull rates and sailings forward',
    '16. Load rate benchmarks',
    '17. Download rate benchmarks',
    '18. View latest benchmark file'
];

let app;
let directory;

before(async () => {
    app = await startApp();
    directory = fs.mkdtempSync(path.join(app.directory, 'cli-'));
});

after(() => {
    fs.rmSync(directory, { recursive: true, force: true });
    return app?.close();
});

function writeCsv(name, body) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, body);
    return file;
}

function options(input = '') {
    return { baseUrl: app.baseUrl, cwd: directory, input };
}

const CSV = [
    'Origin Port,Destination Port,Rate 20D,Rate 40D,Rate 40HC,As Of,Source',
    'Port Example,Port Sample,111,,333,2020-01-15,"fixture, invented"'
].join('\n');

test('reads the exact header, empty cells and a quoted comma, and asks before --yes sends', async () => {
    resetAdminApiWindowForTests();
    const file = writeCsv('benchmarks.csv', `${CSV}\n`);
    const asked = await cli(['rate-benchmarks', '--file', file], options('n\n'));
    assert.equal(asked.status, 0, asked.stderr);
    assert.match(asked.stdout, /1 rate benchmark[\s\S]*Load 1 rate benchmark\? \[y\/N\][\s\S]*Cancelled/);
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM rate_benchmarks').get().n, 0);

    const sent = await cli(['rate-benchmarks', '--file', file, '--yes', '--json'], options());
    assert.equal(sent.status, 0, sent.stderr);
    assert.equal(sent.stdout.includes('[y/N]'), false);
    assert.deepEqual(JSON.parse(sent.stdout), { rowCount: 1 });
    const stored = app.db.prepare('SELECT origin_port, destination_port, rate_20d, rate_40d, rate_40hc, as_of, source FROM rate_benchmarks').get();
    assert.deepEqual({ ...stored }, {
        origin_port: 'Port Example',
        destination_port: 'Port Sample',
        rate_20d: 111,
        rate_40d: null,
        rate_40hc: 333,
        as_of: '2020-01-15',
        source: 'fixture, invented'
    });

    const listed = await cli(['rate-benchmarks', '--json'], options());
    assert.equal(listed.status, 0, listed.stderr);
    const body = JSON.parse(listed.stdout);
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0].source, 'fixture, invented');
    assert.equal(body.rows[0].rate40d, null);

    const text = await cli(['rate-benchmarks'], options());
    assert.match(text.stdout, /Port Example -> Port Sample: rate20d 111, rate40d null, rate40hc 333, 2020-01-15, fixture, invented/);
});

test('a bad file or a refused request exits non-zero and menu items 1 to 15 stay put', async () => {
    resetAdminApiWindowForTests();
    const before = app.db.prepare('SELECT count(*) AS n FROM rate_benchmarks').get().n;
    const badHeader = writeCsv('bad-header.csv', 'Origin,Destination,Rate 20D,Rate 40D,Rate 40HC,As Of,Source\nA,B,1,2,3,2020-01-15,example\n');
    const bad = await cli(['rate-benchmarks', '--file', badHeader, '--yes'], options());
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /header must be Origin Port,Destination Port/);

    const broken = writeCsv('broken.csv', `${CSV.slice(0, CSV.indexOf('"'))}"fixture\n`);
    const unclosed = await cli(['rate-benchmarks', '--file', broken, '--yes'], options());
    assert.equal(unclosed.status, 1);
    assert.match(unclosed.stderr, /Could not read benchmark CSV/);

    const future = writeCsv('future.csv', [
        'Origin Port,Destination Port,Rate 20D,Rate 40D,Rate 40HC,As Of,Source',
        'Port Later,Port Sample,111,222,333,2099-01-01,example-fixture'
    ].join('\n'));
    const refused = await cli(['rate-benchmarks', '--file', future, '--yes'], options());
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Row 1: asOf must not be in the future/);
    assert.equal(app.db.prepare('SELECT count(*) AS n FROM rate_benchmarks').get().n, before);

    const missing = await cli(['rate-benchmarks', '--file'], options());
    assert.equal(missing.status, 2);
    const listed = await cli(['list'], options());
    assert.deepEqual(listed.stdout.trimEnd().split('\n').map(line => line.split(' — ')[0]), MENU);

    const cancelled = await cli([], options(`16\n${badHeader}\n8\n`));
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.match(cancelled.stdout, /16\. Load rate benchmarks[\s\S]*Benchmark CSV path:/);
    assert.match(cancelled.stderr, /header must be/);

    const confirmed = await cli([], options(`16\n${path.join(directory, 'benchmarks.csv')}\ny\n8\n`));
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.match(confirmed.stdout, /Load 1 rate benchmark\? \[y\/N\][\s\S]*Loaded 1 rate benchmark\./);
});
