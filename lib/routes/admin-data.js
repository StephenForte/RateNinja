'use strict';

const { requireAdminApiAccess } = require('../admin-api-key');
const { readJson, sendJson, securityHeaders } = require('../http');
const { autoPullForward } = require('../auto-pull-forward');

const path = '/api/admin/v1/data/auto-pull-forward';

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

module.exports = {
    routes: [
        { method: 'GET', path, access: 'public', handler: handle },
        { method: 'POST', path, access: 'public', handler: handle }
    ]
};
