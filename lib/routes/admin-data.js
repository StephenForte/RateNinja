'use strict';

const { requireAdminApiAccess } = require('../admin-api-key');
const { readJson, sendJson, securityHeaders } = require('../http');
const { autoPullForward } = require('../auto-pull-forward');
const { listRateBenchmarks, replaceRateBenchmarks } = require('../rate-benchmarks');

const path = '/api/admin/v1/data/auto-pull-forward';
const benchmarkPath = '/api/admin/v1/data/rate-benchmarks';

async function handle(request, response) {
    if (!requireAdminApiAccess(request, response)) return;
    const commit = request.method === 'POST';
    if (commit) {
        const body = await readJson(request);
        const options = new URL(request.url, 'http://localhost').searchParams;
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length || options.size) {
            return sendJson(response, 400, { error: 'invalid_request' }, securityHeaders());
        }
    }
    sendJson(response, 200, autoPullForward({ commit }), securityHeaders());
}

async function handleBenchmarks(request, response) {
    if (!requireAdminApiAccess(request, response)) return;
    if (request.method === 'GET') {
        return sendJson(response, 200, { rows: listRateBenchmarks() }, securityHeaders());
    }
    let body;
    try {
        body = await readJson(request);
    } catch {
        return sendJson(response, 400, { error: 'invalid_request', message: 'Request body must be valid JSON.' }, securityHeaders());
    }
    try {
        sendJson(response, 200, replaceRateBenchmarks(body), securityHeaders());
    } catch (error) {
        if (error.status !== 400) throw error;
        const payload = { error: error.code, message: error.message };
        if (Number.isInteger(error.row)) payload.row = error.row;
        sendJson(response, 400, payload, securityHeaders());
    }
}

module.exports = {
    routes: [
        { method: 'GET', path, access: 'public', handler: handle },
        { method: 'POST', path, access: 'public', handler: handle },
        { method: 'GET', path: benchmarkPath, access: 'public', handler: handleBenchmarks },
        { method: 'PUT', path: benchmarkPath, access: 'public', handler: handleBenchmarks }
    ]
};
