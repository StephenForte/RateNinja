'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, beforeEach, test } = require('node:test');
const { ADMIN_KEY, ROUTE, cli } = require('./helpers/r1-80');

const plan = {
    today: '2026-12-01',
    owners: [{
        ownerId: 'test-owner', status: 'planned', anchorDate: '2026-12-14',
        window: { start: '2026-12-15', end: '2027-01-14' },
        fillRange: { start: '2026-12-13', end: '2027-01-14' },
        rates: { copied: 4, replaced: 1 }, sailings: { copied: 55, replaced: 2 }
    }]
};

let server;
let directory;
let cliOptions;
let requests;
let postBody;
let responseStatus;

before(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-80-cli-'));
    server = http.createServer((request, response) => {
        requests.push({ method: request.method, path: request.url, key: request.headers['x-admin-api-key'] });
        response.writeHead(responseStatus, { 'content-type': 'application/json' });
        response.end(JSON.stringify(request.method === 'GET' ? plan : postBody));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    cliOptions = {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        cwd: directory,
        dbPath: path.join(directory, 'cli.db')
    };
});

beforeEach(() => {
    requests = [];
    postBody = {
        today: plan.today,
        owners: [{ ...plan.owners[0], status: 'completed' }]
    };
    responseStatus = 200;
});

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

function expectCalls(...methods) {
    assert.deepEqual(requests, methods.map(method => ({ method, path: ROUTE, key: ADMIN_KEY })));
}

test('one-shot preview uses GET and --yes uses POST, with JSON and text output', async () => {
    const preview = await cli(['auto-pull-forward', '--json'], cliOptions);
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual(JSON.parse(preview.stdout), plan);
    expectCalls('GET');

    const posted = await cli(['auto-pull-forward', '--yes', '--json'], cliOptions);
    assert.equal(posted.status, 0, posted.stderr);
    assert.deepEqual(JSON.parse(posted.stdout), postBody);
    expectCalls('GET', 'POST');

    const text = await cli(['auto-pull-forward'], cliOptions);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /Automatic pull-forward plan/);
    assert.match(text.stdout, /2026-12-13 to 2027-01-14.*55 copied, 2 replaced/);
    expectCalls('GET', 'POST', 'GET');
    assert.ok([preview, posted, text].every(result => !`${result.stdout}${result.stderr}`.includes(ADMIN_KEY)));
});

test('one-shot exits zero for skips and non-zero for an owner or request failure', async () => {
    postBody = {
        today: plan.today,
        owners: ['no_rates', 'recent_run', 'beyond_limit'].map((reason, index) => ({
            ownerId: `owner-${index}`, status: 'skipped', reason
        }))
    };
    const skipped = await cli(['auto-pull-forward', '--yes'], cliOptions);
    assert.equal(skipped.status, 0, skipped.stderr);
    for (const { reason } of postBody.owners) assert.ok(skipped.stdout.includes(reason));

    postBody.owners.push({ ownerId: 'failing-owner', status: 'failed', reason: 'owner_failed' });
    const failed = await cli(['auto-pull-forward', '--yes', '--json'], cliOptions);
    assert.equal(failed.status, 1, failed.stderr);
    assert.deepEqual(JSON.parse(failed.stdout), postBody);

    responseStatus = 503;
    postBody = { error: 'admin_api_disabled' };
    const unavailable = await cli(['auto-pull-forward', '--yes'], cliOptions);
    assert.equal(unavailable.status, 1);
    assert.match(unavailable.stderr, /admin_api_disabled/);
    const force = await cli(['auto-pull-forward', '--force'], cliOptions);
    assert.equal(force.status, 2);
    expectCalls('POST', 'POST', 'POST');
});

test('preserves menu items 1 through 14 and posts option 15 only after confirmation', async () => {
    const listed = await cli(['list'], cliOptions);
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(listed.stdout.trimEnd().split('\n').map(line => line.split(' — ')[0]), [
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
    ]);
    expectCalls();

    const cancelled = await cli([], { ...cliOptions, input: '15\nn\n8\n' });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.match(cancelled.stdout, /Automatic pull-forward plan[\s\S]*Pull rates and sailings forward\? \[y\/N\]/);
    expectCalls('GET');

    const confirmed = await cli([], { ...cliOptions, input: '15\ny\n8\n' });
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.match(confirmed.stdout, /Automatic pull-forward plan[\s\S]*Pull rates and sailings forward\? \[y\/N\][\s\S]*Automatic pull-forward result/);
    expectCalls('GET', 'GET', 'POST');
});

// R1-86 pin update.
// Before: startCommand was `auto-pull-forward --yes`, and envVars were
// NODE_VERSION plus RATE_NINJA_ADMIN_API_KEY.
// After: startCommand adds `--refresh-benchmarks`, and envVars adds
// RATE_BENCHMARK_SOURCE_URL and RATE_BENCHMARK_SOURCE_NAME, each sync: false.
// Why: D-085 puts the benchmark refresh on this cron only.
test('appends the new Render service with the existing Node pin and a dashboard-only admin key', () => {
    const yaml = fs.readFileSync(path.join(__dirname, '..', 'render.yaml'), 'utf8');
    const services = yaml.split(/^  - type: /m).slice(1);
    const crons = services.filter(service => service.startsWith('cron\n'));
    assert.deepEqual(crons.map(service => /^    name: (.+)$/m.exec(service)[1]), [
        'rate-ninja-cloudbbs-post',
        'rate-ninja-auto-pull-forward'
    ]);
    const nodeVersion = /^        value: ("[^"]+")$/m.exec(services[0])[1];
    assert.equal(services.at(-1).trimEnd(), [
        'cron',
        '    name: rate-ninja-auto-pull-forward',
        '    runtime: node',
        '    plan: starter',
        '    schedule: "23 1 1,15 * *"',
        '    buildCommand: npm install',
        '    startCommand: node scripts/rateninja-admin.js auto-pull-forward --yes --refresh-benchmarks',
        '    envVars:',
        '      - key: NODE_VERSION',
        `        value: ${nodeVersion}`,
        '      - key: RATE_NINJA_ADMIN_API_KEY',
        '        sync: false',
        '      - key: RATE_BENCHMARK_SOURCE_URL',
        '        sync: false',
        '      - key: RATE_BENCHMARK_SOURCE_NAME',
        '        sync: false'
    ].join('\n'));
});
