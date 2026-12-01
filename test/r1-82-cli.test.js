'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { cli } = require('./helpers/r1-80');
const { dates } = require('./helpers/r1-82');

test('CLI summarizes 0, 3 and 12 empty dates, and JSON preserves the full list', async t => {
    const days = dates('2026-12-01', '2026-12-12');
    const window = { start: '2026-12-15', end: '2027-01-14' };
    const owners = [0, 3, 12].map(count => ({
        ownerId: `fixture-${count}`, status: 'planned', window, fillRange: window, anchorDate: '2026-12-14',
        rates: { copied: 1, replaced: 0 },
        sailings: { copied: 33, replaced: 0, gapDaysFilled: 2, emptyDays: days.slice(0, count) }
    }));
    const body = { today: '2026-12-01', owners };
    const server = http.createServer((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const options = {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        dbPath: process.env.SQLITE_DB_PATH || path.join(require('node:os').tmpdir(), 'r1-82-cli-unused.db')
    };
    const output = await cli(['auto-pull-forward'], options);
    assert.equal(output.status, 0, output.stderr);
    assert.deepEqual(output.stdout.split('\n').filter(line => line.includes('Gap days filled')), [
        '  Gap days filled: 2. Empty days: 0',
        `  Gap days filled: 2. Empty days: 3 (${days.slice(0, 3).join(', ')})`,
        `  Gap days filled: 2. Empty days: 12 (${days.slice(0, 10).join(', ')} and 2 more)`
    ]);
    const json = await cli(['auto-pull-forward', '--json'], options);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), body);
});
