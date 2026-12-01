'use strict';

const { randomUUID } = require('node:crypto');
const { db, transaction } = require('./db');
const { parseDateOnly } = require('./domain');
const { recordAudit, EVENT_ADMIN_RATE_BENCHMARKS_WRITE } = require('./audit');

const MAX_ROWS = 5000;
const MAX_RATE = 1_000_000;
const MAX_SOURCE_LENGTH = 200;
const RATE_FIELDS = [
    ['rate20d', 'rate_20d'],
    ['rate40d', 'rate_40d'],
    ['rate40hc', 'rate_40hc']
];

function benchmarkError(code, message, row) {
    const error = new Error(message);
    error.status = 400;
    error.code = code;
    error.row = row;
    return error;
}

function rowError(row, message) {
    return benchmarkError('invalid_benchmark_row', `Row ${row}: ${message}`, row);
}

function requiredText(value, row, field) {
    if (typeof value !== 'string' || !value.trim()) {
        throw rowError(row, `${field} must be non-empty text`);
    }
    return value.trim();
}

function optionalRate(value, row, field) {
    if (value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_RATE) {
        throw rowError(row, `${field} must be null or a number greater than 0 and at most ${MAX_RATE}`);
    }
    return value;
}

function validateRows(body, today) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.rows)) {
        throw benchmarkError('invalid_request', 'Request body must be { rows: [...] }');
    }
    if (body.rows.length > MAX_ROWS) {
        throw benchmarkError('too_many_rows', `At most ${MAX_ROWS} rows`);
    }
    const seen = new Set();
    return body.rows.map((row, index) => {
        const rowNumber = index + 1;
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            throw rowError(rowNumber, 'must be an object');
        }
        const originPort = requiredText(row.originPort, rowNumber, 'originPort');
        const destinationPort = requiredText(row.destinationPort, rowNumber, 'destinationPort');
        const rates = {};
        for (const [field, column] of RATE_FIELDS) {
            if (!Object.hasOwn(row, field)) throw rowError(rowNumber, `${field} is required`);
            rates[column] = optionalRate(row[field], rowNumber, field);
        }
        if (rates.rate_20d === null && rates.rate_40d === null && rates.rate_40hc === null) {
            throw rowError(rowNumber, 'at least one rate is required');
        }
        if (typeof row.asOf !== 'string' || !parseDateOnly(row.asOf)) {
            throw rowError(rowNumber, 'asOf must be a real YYYY-MM-DD date');
        }
        if (row.asOf > today) throw rowError(rowNumber, 'asOf must not be in the future');
        if (typeof row.source !== 'string' || row.source.length > MAX_SOURCE_LENGTH) {
            throw rowError(rowNumber, `source must be text of at most ${MAX_SOURCE_LENGTH} characters`);
        }
        const lane = `${originPort.toLowerCase()}\0${destinationPort.toLowerCase()}`;
        if (seen.has(lane)) throw benchmarkError('duplicate_lane', `Row ${rowNumber}: lane is already in this request`, rowNumber);
        seen.add(lane);
        return {
            originPort,
            destinationPort,
            ...rates,
            asOf: row.asOf,
            source: row.source
        };
    });
}

function replaceRateBenchmarks(body, now = new Date()) {
    const instant = now instanceof Date ? now : new Date(now);
    const loadedAt = instant.toISOString();
    const rows = validateRows(body, loadedAt.slice(0, 10));
    const remove = db.prepare(`
        DELETE FROM rate_benchmarks
        WHERE lower(origin_port) = lower(?) AND lower(destination_port) = lower(?)
    `);
    const insert = db.prepare(`
        INSERT INTO rate_benchmarks (
            id, origin_port, destination_port, rate_20d, rate_40d, rate_40hc, as_of, source, loaded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    transaction(() => {
        for (const row of rows) {
            remove.run(row.originPort, row.destinationPort);
            insert.run(
                randomUUID(),
                row.originPort,
                row.destinationPort,
                row.rate_20d,
                row.rate_40d,
                row.rate_40hc,
                row.asOf,
                row.source,
                loadedAt
            );
        }
        recordAudit(EVENT_ADMIN_RATE_BENCHMARKS_WRITE, { detail: { rowCount: rows.length } });
    });
    return { rowCount: rows.length };
}

function listRateBenchmarks() {
    return db.prepare(`
        SELECT id, origin_port, destination_port, rate_20d, rate_40d, rate_40hc, as_of, source, loaded_at
        FROM rate_benchmarks
        ORDER BY origin_port COLLATE NOCASE, destination_port COLLATE NOCASE, id
    `).all().map(row => ({
        id: row.id,
        originPort: row.origin_port,
        destinationPort: row.destination_port,
        rate20d: row.rate_20d,
        rate40d: row.rate_40d,
        rate40hc: row.rate_40hc,
        asOf: row.as_of,
        source: row.source,
        loadedAt: row.loaded_at
    }));
}

module.exports = {
    MAX_ROWS,
    replaceRateBenchmarks,
    listRateBenchmarks
};
