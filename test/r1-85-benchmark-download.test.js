'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { downloadBenchmarks } = require('../lib/benchmark-download');
const { SOURCE_PAGE } = require('./helpers/r1-85');

const sourceUrl = new URL('https://example.com/');

for (const { shape, text, parses } of [
    { shape: 'percentage', text: '-3.2%', parses: true },
    { shape: 'new', text: 'new', parses: true },
    { shape: 'transit range and percentage', text: '17–24 days +2.7%', parses: true },
    { shape: 'intervening dollar amount', text: '$7,654', parses: false }
]) {
    test(`figure parser handles ${shape} between prices and labels`, async () => {
        const page = `<main>20ft $2,147 ${text} 40ft $3,258 ${text} 40ft HC $4,369 new</main>`;
        const { rows, skipped } = await downloadBenchmarks({
            lanes: [{ originPort: 'Singapore', destinationPort: 'Boston' }],
            sourceUrl,
            fetchImpl: async () => new Response(page)
        });
        assert.equal(skipped.noFigures, parses ? 0 : 1);
        assert.deepEqual(
            rows.map(({ rate20d, rate40d, rate40hc }) => [rate20d, rate40d, rate40hc]),
            parses ? [[2147, 3258, 4369]] : []
        );
    });
}

test('extracts the ordered figures and counts skips for malformed layouts and implausible amounts', async () => {
    const pages = {
        boston: SOURCE_PAGE,
        charleston: new Response(null, { status: 404 }),
        houston: '<script>' + SOURCE_PAGE + '</script><main>No figures yet</main>',
        'long-beach': SOURCE_PAGE.replace('20ft', '30ft').replace('40ft</span>', '20ft</span>').replace('30ft', '40ft'),
        miami: SOURCE_PAGE.replace(/<span>40ft&nbsp;HC<\/span><b>[^<]+<\/b>/, ''),
        'new-york': SOURCE_PAGE.replace('$1,234', '$0'),
        norfolk: SOURCE_PAGE.replace('$2,456', '$99'),
        oakland: SOURCE_PAGE.replace('$2,789', '$100,001'),
        savannah: SOURCE_PAGE.replace('$2,789', '$1,234.56'),
        seattle: SOURCE_PAGE.replace('$1,234', '$2,457'),
        tacoma: SOURCE_PAGE.replace('$1,234', '$12,34'),
        vancouver: SOURCE_PAGE.replace('$1,234', '$100').replace('$2,789', '$100,000')
    };
    const result = await downloadBenchmarks({
        lanes: [
            ...['Boston', 'Charleston', 'Houston', 'LALB', 'Miami', 'New York', 'Norfolk',
                'Oakland', 'Savannah', 'Seattle', 'Tacoma', 'Vancouver'].map(destinationPort => ({
                originPort: 'singapore', destinationPort
            })),
            { originPort: 'Singapore', destinationPort: 'BOSTON' },
            { originPort: 'Yangon', destinationPort: 'Boston' },
            { originPort: 'Singapore', destinationPort: 'Unknown' }
        ],
        sourceUrl,
        fetchImpl: async url => {
            const city = url.pathname.match(/-to-(?:us|ca)-[a-z]{2}-(.+)-fcl40$/)[1];
            const page = pages[city];
            assert.ok(page, url.pathname);
            return typeof page === 'string' ? new Response(page) : page;
        },
        now: () => Date.parse('2026-01-15T23:00:00-08:00'),
        sleep: async () => {}
    });
    assert.equal(result.asOf, '2026-01-16');
    assert.equal(result.mapped, 12);
    assert.deepEqual(result.skipped, { noMapping: 2, pageNotFound: 1, noFigures: 3, invalidFigures: 6 });
    assert.deepEqual(result.rows, [
        { originPort: 'singapore', destinationPort: 'Boston', rate20d: 1234, rate40d: 2456, rate40hc: 2789,
            asOf: '2026-01-16', source: 'market index' },
        { originPort: 'singapore', destinationPort: 'Vancouver', rate20d: 100, rate40d: 2456, rate40hc: 100000,
            asOf: '2026-01-16', source: 'market index' }
    ]);
});

test('spaces sequential requests and a single network retry after the previous request finishes', async () => {
    let time = Date.UTC(2026, 0, 15);
    const start = time;
    let active = 0;
    const starts = [];
    const waits = [];
    const result = await downloadBenchmarks({
        lanes: ['Boston', 'Houston'].map(destinationPort => ({ originPort: 'Singapore', destinationPort })),
        sourceUrl,
        now: () => time,
        sleep: async ms => { waits.push(ms); time += ms; },
        fetchImpl: async (url, options) => {
            assert.equal(active, 0);
            assert.equal(options.redirect, 'manual');
            assert.ok(options.signal instanceof AbortSignal);
            assert.equal(options.headers['User-Agent'], 'Rate benchmark downloader');
            starts.push(time - start);
            active += 1;
            await Promise.resolve();
            time += 20;
            if (starts.length === 1) {
                active -= 1;
                throw new TypeError('synthetic network error');
            }
            return {
                ok: true,
                text: async () => {
                    await Promise.resolve();
                    time += 30;
                    active -= 1;
                    return SOURCE_PAGE;
                }
            };
        }
    });
    assert.equal(result.rows.length, 2);
    assert.deepEqual(starts, [0, 320, 670]);
    assert.deepEqual(waits, [300, 300]);
});

test('a persistent network failure stops after two attempts and a timeout stops after one', async () => {
    for (const [error, attempts, message] of [
        [new TypeError('synthetic network error'), 2, /Network failure/],
        [new DOMException('synthetic timeout', 'TimeoutError'), 1, /timed out/]
    ]) {
        let calls = 0;
        await assert.rejects(downloadBenchmarks({
            lanes: [{ originPort: 'Singapore', destinationPort: 'Boston' }],
            sourceUrl,
            sleep: async () => {},
            fetchImpl: async () => { calls += 1; throw error; }
        }), message);
        assert.equal(calls, attempts);
    }
});
