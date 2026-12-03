'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const ports = require('../config/benchmark-ports.json');

const BENCHMARK_HEADER = ['Origin Port', 'Destination Port', 'Rate 20D', 'Rate 40D', 'Rate 40HC', 'As Of', 'Source'];
const REQUEST_SPACING_MS = 300;
const REQUEST_TIMEOUT_MS = 15_000;
const USER_AGENT = 'Rate benchmark downloader';

function portLookup(entries) {
    return new Map(Object.entries(entries).map(([name, value]) => [name.toLowerCase(), value]));
}

const origins = portLookup(ports.origins);
const destinations = portLookup(ports.destinations);

function benchmarkSourceUrl(value) {
    const url = URL.parse(value ?? '');
    return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}

function csvCell(value) {
    const text = String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function benchmarkCsv(rows) {
    const lines = [BENCHMARK_HEADER.join(',')];
    for (const { originPort, destinationPort, rate20d, rate40d, rate40hc, asOf, source } of rows) {
        lines.push([originPort, destinationPort, rate20d, rate40d, rate40hc, asOf, source].map(csvCell).join(','));
    }
    return lines.join('\n') + '\n';
}

// Keep the full amount token so a malformed or fractional figure cannot become a valid prefix.
const amount = /\$\s*([+-]?[\d,]+(?:\.\d+)?)/.source;
const between = '(?:\\s+[^$]{0,60}?)?\\s+';
const figureRun = new RegExp([
    /\b20ft\s+/.source, amount, between,
    /40ft\s+/.source, amount, between,
    /40ft\s+HC\s+/.source, amount
].join('') + /(?=\s|$)/.source, 'i');

function readFigures(html) {
    const text = html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&(?:nbsp|#160|#xa0);/gi, ' ')
        .replace(/&(?:minus|#8722|#x2212);/gi, '\u2212');
    const match = figureRun.exec(text);
    if (!match) return null;
    return match.slice(1).map(value => {
        const wholeDollars = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value);
        return wholeDollars ? Number(value.replaceAll(',', '')) : NaN;
    });
}

function validFigures(figures) {
    return figures.every(value => Number.isInteger(value) && value >= 100 && value <= 100_000)
        && figures[0] <= figures[1];
}

// Same rule the download command uses before it writes a file: at least half
// of the mapped lanes, and at least one mapped lane.
function benchmarkDownloadAccepted({ rows, mapped }) {
    return mapped > 0 && rows.length * 2 >= mapped;
}

async function sourcePage(url, request) {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await request(url);
        } catch (error) {
            if (attempt === 0 && error instanceof TypeError) continue;
            if (error.name === 'TimeoutError') throw new Error('Benchmark source request timed out.');
            throw new Error('Network failure contacting the benchmark source.');
        }
    }
}

async function downloadBenchmarks({
    lanes, sourceUrl, sourceName = 'market index', fetchImpl = fetch, now = Date.now, sleep = delay
}) {
    const asOf = new Date(now()).toISOString().slice(0, 10);
    const skipped = { noMapping: 0, pageNotFound: 0, noFigures: 0, invalidFigures: 0 };
    const rows = [];
    let requested = false;

    async function request(url) {
        if (requested) await sleep(REQUEST_SPACING_MS);
        requested = true;
        const response = await fetchImpl(url, {
            headers: { 'User-Agent': USER_AGENT },
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (response.ok) return { html: await response.text() };
        await response.body?.cancel();
        return { status: response.status };
    }

    const uniqueLanes = new Map();
    for (const { originPort, destinationPort } of lanes) {
        const key = JSON.stringify([originPort.toLowerCase(), destinationPort.toLowerCase()]);
        if (!uniqueLanes.has(key)) uniqueLanes.set(key, { originPort, destinationPort });
    }
    const sortedLanes = [...uniqueLanes.values()].sort((a, b) => (
        a.originPort.localeCompare(b.originPort) || a.destinationPort.localeCompare(b.destinationPort)
    ));
    for (const { originPort, destinationPort } of sortedLanes) {
        const origin = origins.get(originPort.toLowerCase());
        const destination = destinations.get(destinationPort.toLowerCase());
        if (!origin || !destination) {
            skipped.noMapping += 1;
            continue;
        }
        const url = new URL(sourceUrl);
        url.pathname = url.pathname.replace(/\/+$/, '') + '/lanes/' + origin + '-to-' + destination.slug + '-fcl40';
        const { html, status } = await sourcePage(url, request);
        if (status === 404) {
            skipped.pageNotFound += 1;
            continue;
        }
        if (status !== undefined) throw new Error('Benchmark source returned HTTP ' + status + '.');
        const figures = readFigures(html);
        if (!figures) {
            skipped.noFigures += 1;
            continue;
        }
        if (!validFigures(figures)) {
            skipped.invalidFigures += 1;
            continue;
        }
        const [rate20d, rate40d, rate40hc] = figures;
        const source = destination.note ? sourceName + ' (' + destination.note + ')' : sourceName;
        rows.push({ originPort, destinationPort, rate20d, rate40d, rate40hc, asOf, source });
    }

    const mapped = sortedLanes.length - skipped.noMapping;
    return { rows, asOf, mapped, skipped };
}

module.exports = {
    BENCHMARK_HEADER,
    benchmarkCsv,
    benchmarkDownloadAccepted,
    benchmarkSourceUrl,
    downloadBenchmarks
};
