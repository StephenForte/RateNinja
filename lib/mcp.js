const swarmMcp = require('./mcp-swarm');
const { bookingCodeFailure } = require('./booking-code');
const {
    recordAudit,
    EVENT_PARTNER_RATE_DATE_RANGES_READ,
    EVENT_PARTNER_ORIGIN_PORTS_READ,
    EVENT_PARTNER_DESTINATION_PORTS_READ,
    EVENT_PARTNER_CONTRACT_OWNERS_READ,
    EVENT_PARTNER_SAILING_DATE_RANGES_READ,
    EVENT_PARTNER_PREDICTIVE_DATE_RANGES_READ
} = require('./audit');
const { validateToolArguments } = require('./mcp-schema');
const { listOwnerPredictive } = require('./predictive');
const { loadActor, partnerAudienceError } = require('./permissions');
const {
    listOwnerRequests,
    listCustomerRequests,
    getCustomerRequest,
    createRequest,
    getOwnerRequest,
    decideRequest,
    partnerBookingFailure
} = require('./booking-requests');
const {
    CURRENT_RATE_NOTICE,
    listRateDateRanges,
    listValidOriginPorts,
    listValidDestinationPorts,
    listValidContractOwners,
    listSailingDateRanges,
    listPredictiveDateRanges
} = require('./reference-ranges');
const {
    listPartnerRates,
    listAvailableRates,
    getPartnerRate,
    listPartnerSailings,
    getPartnerSailing,
    ALLOCATION_NOTICE
} = require('./visibility');

// Versions exercised with a real client or an initialize request in this task.
// 2025-11-25 is the first legacy version offered by MCP Inspector 2.10.1
// (SDK @modelcontextprotocol/client 2.3.1). 2025-03-26 is the previous server
// version and is still answered when a client requests it. Do not add a version
// that has not been exercised.
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-03-26'];

const TOOLS = [
    {
        name: 'rateninja_get_my_profile',
        description: 'Current Rate Ninja subject, company, and granted scopes. Rate data is not allocation evidence.',
        scope: 'profile:read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'rateninja_list_my_rates',
        description: `Paginated current base/contract rates for this contract owner. Expired rates are omitted. A past effectiveDate returns only rates that are still current today. ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        inputSchema: {
            type: 'object',
            properties: {
                carrier: { type: 'string' },
                originPort: { type: 'string' },
                destinationPort: { type: 'string' },
                effectiveDate: { type: 'string', format: 'date', description: 'YYYY-MM-DD covered by the rate' },
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_get_my_rate',
        description: `One current base/contract rate owned by this contract owner. An expired rate is not found. ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        inputSchema: {
            type: 'object',
            properties: { rateId: { type: 'string', minLength: 1 } },
            required: ['rateId'],
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_my_sailings',
        description: `Paginated sailings owned by this contract owner. ${ALLOCATION_NOTICE}`,
        scope: 'sailings:read',
        inputSchema: {
            type: 'object',
            properties: {
                carrier: { type: 'string' },
                originPort: { type: 'string' },
                after: { type: 'string', format: 'date', description: 'YYYY-MM-DD departure after' },
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_get_my_sailing',
        description: `One sailing owned by this contract owner. ${ALLOCATION_NOTICE}`,
        scope: 'sailings:read',
        inputSchema: {
            type: 'object',
            properties: { sailingId: { type: 'string', minLength: 1 } },
            required: ['sailingId'],
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_get_my_predictive_pricing',
        description: 'Read-only estimate of this contract owner\'s base contract rates for a departure more than 90 days ahead. Not a saved price and not a customer-margin price. Requires rates:read.',
        scope: 'rates:read',
        inputSchema: {
            type: 'object',
            properties: {
                after: { type: 'string', format: 'date', description: 'YYYY-MM-DD, more than 90 days in the future' },
                carrier: { type: 'string' },
                originPort: { type: 'string' },
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            required: ['after'],
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_rate_date_ranges',
        description: `Distinct origin/destination effective and expiration date ranges among current rates, with rateCount. ${CURRENT_RATE_NOTICE} ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                carrier: { type: 'string' },
                originPort: { type: 'string' },
                destinationPort: { type: 'string' },
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_valid_origin_ports',
        description: `Distinct origin ports on current rates, each with value, code, and name. ${CURRENT_RATE_NOTICE} ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_valid_destination_ports',
        description: `Distinct destination ports on current rates, each with value, code, and name. ${CURRENT_RATE_NOTICE} ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_valid_contract_owners',
        description: `Distinct contract owner labels on current rates, with ownerCompanyName. ${CURRENT_RATE_NOTICE} ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_sailing_date_ranges',
        description: `Per departure/arrival port pair, first and last departure on or after today UTC among non-deleted sailings. Owner only. ${ALLOCATION_NOTICE}`,
        scope: 'sailings:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                originPort: { type: 'string' },
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_predictive_date_ranges',
        description: `Per origin/destination, the earliest departingAfter that predictive pricing accepts for this owner\'s latest route rates. Owner only. latestDepartingAfter is null. ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                originPort: { type: 'string' },
                destinationPort: { type: 'string' },
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_list_my_booking_requests',
        description: `Paginated booking requests owned by this company, newest first, including the customer price and the requester. Does not change unread state. ${ALLOCATION_NOTICE}`,
        scope: 'bookings:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                status: { type: 'string', enum: ['pending', 'approved', 'declined'] },
                page: { type: 'integer' },
                pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_get_my_booking_request',
        description: `One booking request owned by this company, including the customer price and the requester. Does not change unread state. ${ALLOCATION_NOTICE}`,
        scope: 'bookings:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: { requestId: { type: 'string', minLength: 1 } },
            required: ['requestId'],
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_decide_booking_request',
        description: `Approves or declines one booking request for this company. This changes data and the decision is final. ${ALLOCATION_NOTICE}`,
        scope: 'bookings:write',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
        inputSchema: {
            type: 'object',
            properties: {
                requestId: { type: 'string', minLength: 1 },
                decision: { type: 'string', enum: ['approved', 'declined'] }
            },
            required: ['requestId', 'decision'],
            additionalProperties: false
        }
    }
];

const SLOT_LIMIT_DESCRIPTION = 'A request may ask for at most maxSlotsAllowed slots, with 0 meaning the rate cannot be booked and null meaning there is no per-rate limit.';

const CUSTOMER_TOOLS = [
    {
        name: 'rateninja_list_available_rates',
        description: `Current customer-priced rates visible to your company, including whether a booking can be requested. Expired rates are omitted. ${SLOT_LIMIT_DESCRIPTION} ${ALLOCATION_NOTICE}`,
        scope: 'rates:read',
        annotations: { readOnlyHint: true },
        inputSchema: {
            type: 'object',
            properties: {
                carrier: { type: 'string' }, originPort: { type: 'string' }, destinationPort: { type: 'string' },
                page: { type: 'integer' }, pageSize: { type: 'integer' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'rateninja_create_booking_request',
        description: `Requests a booking for your company. This changes data. A repeat call creates another request; list requests before retrying. ${SLOT_LIMIT_DESCRIPTION} ${ALLOCATION_NOTICE}`,
        scope: 'bookings:write',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        inputSchema: {
            type: 'object',
            properties: {
                rateId: { type: 'string', minLength: 1 },
                containerSize: { type: 'string', enum: ['20D', '40D', '40HC'] },
                slots: { type: 'integer' },
                bookingCode: { type: 'string' }
            },
            required: ['rateId', 'containerSize', 'slots', 'bookingCode'],
            additionalProperties: false
        }
    },
    ...swarmMcp.tools
];
const SHARED_TOOLS = new Set([
    'rateninja_get_my_profile',
    'rateninja_list_rate_date_ranges',
    'rateninja_list_valid_origin_ports',
    'rateninja_list_valid_destination_ports',
    'rateninja_list_valid_contract_owners',
    'rateninja_list_my_booking_requests',
    'rateninja_get_my_booking_request'
]);

const REFERENCE_READS = {
    rateninja_list_rate_date_ranges: {
        loader: listRateDateRanges,
        eventType: EVENT_PARTNER_RATE_DATE_RANGES_READ
    },
    rateninja_list_valid_origin_ports: {
        loader: listValidOriginPorts,
        eventType: EVENT_PARTNER_ORIGIN_PORTS_READ
    },
    rateninja_list_valid_destination_ports: {
        loader: listValidDestinationPorts,
        eventType: EVENT_PARTNER_DESTINATION_PORTS_READ
    },
    rateninja_list_valid_contract_owners: {
        loader: listValidContractOwners,
        eventType: EVENT_PARTNER_CONTRACT_OWNERS_READ
    },
    rateninja_list_sailing_date_ranges: {
        loader: listSailingDateRanges,
        eventType: EVENT_PARTNER_SAILING_DATE_RANGES_READ
    },
    rateninja_list_predictive_date_ranges: {
        loader: listPredictiveDateRanges,
        eventType: EVENT_PARTNER_PREDICTIVE_DATE_RANGES_READ
    }
};

function toolAudience(tool) {
    if (SHARED_TOOLS.has(tool.name)) return 'either';
    return CUSTOMER_TOOLS.includes(tool) ? 'customer' : 'owner';
}

function negotiateProtocolVersion(requested) {
    if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return requested;
    return SUPPORTED_PROTOCOL_VERSIONS[0];
}

function toolResult(payload, isError = false) {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError
    };
}

function rpcResult(id, result) {
    return { status: 200, body: { jsonrpc: '2.0', id, result } };
}

function rpcError(id, code, message, status = 200) {
    return { status, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } };
}

function profilePayload(access) {
    return {
        sub: access.sub,
        name: access.username,
        companyId: access.companyRecordId,
        companyName: access.companyName,
        companyType: access.companyType,
        active: access.active,
        scopes: access.scopes,
        notice: ALLOCATION_NOTICE
    };
}

function auditRead(access, eventType, count) {
    recordAudit(eventType, {
        actorUserId: access.sub,
        clientId: access.clientId,
        detail: { count, channel: 'mcp' }
    });
}

function invalidArguments(id, error) {
    return rpcResult(id, toolResult({ error: 'invalid_request', error_description: error }, true));
}

function publishedTool(tool, customer = false) {
    const published = {
        name: tool.name,
        description: customer && ['rateninja_list_my_booking_requests', 'rateninja_get_my_booking_request'].includes(tool.name)
            ? `Booking requests made by your company, with customer prices. Does not change unread state. ${ALLOCATION_NOTICE}`
            : tool.description,
        inputSchema: tool.inputSchema
    };
    if (tool.annotations) published.annotations = tool.annotations;
    return published;
}

function bookingCall(id, access, name, args, pageFrom) {
    const actor = loadActor(access.sub);
    try {
        if (name === 'rateninja_list_my_booking_requests') {
            const query = pageFrom(args);
            if (query?.error) return invalidArguments(id, query.error);
            const page = (partnerAudienceError(access.companyType, 'customer') === null ? listCustomerRequests : listOwnerRequests)(actor, {
                status: Object.prototype.hasOwnProperty.call(args, 'status') ? args.status : undefined,
                page: query.page,
                pageSize: query.pageSize
            });
            auditRead(access, 'partner_booking_requests_read', page.requests.length);
            return rpcResult(id, toolResult({
                data: page.requests,
                meta: {
                    total: page.total,
                    page: query.page,
                    pageSize: query.pageSize,
                    returned: page.requests.length,
                    notice: ALLOCATION_NOTICE
                }
            }));
        }
        if (name === 'rateninja_get_my_booking_request') {
            const data = (partnerAudienceError(access.companyType, 'customer') === null ? getCustomerRequest : getOwnerRequest)(actor, args.requestId);
            auditRead(access, 'partner_booking_requests_read', 1);
            return rpcResult(id, toolResult({ data, meta: { notice: ALLOCATION_NOTICE } }));
        }
        if (name === 'rateninja_create_booking_request') {
            const data = createRequest(actor, args, { clientId: access.clientId, channel: 'mcp' });
            return rpcResult(id, toolResult({ data, meta: { notice: ALLOCATION_NOTICE } }));
        }
        const data = decideRequest(actor, args.requestId, args.decision, {
            clientId: access.clientId,
            channel: 'mcp'
        });
        return rpcResult(id, toolResult({ data, meta: { notice: ALLOCATION_NOTICE } }));
    } catch (error) {
        const failure = partnerBookingFailure(error);
        if (!failure) throw error;
        return rpcResult(id, toolResult(failure.body, true));
    }
}

async function handleMcp({ message, access, pageFrom }) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        return rpcError(message?.id ?? null, -32600, 'Invalid Request', 400);
    }
    const { id, method, params } = message;
    if (method.startsWith('notifications/')) return { status: 202, body: null };
    if (!access) return rpcError(id, -32001, 'Authorization required', 401);
    if (method === 'initialize') {
        return rpcResult(id, {
            protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'rateninja', version: '1.0.0' },
            instructions: ALLOCATION_NOTICE
        });
    }
    if (method === 'ping') return rpcResult(id, {});
    if (method === 'tools/list') {
        return rpcResult(id, {
            tools: [...TOOLS, ...CUSTOMER_TOOLS]
                .filter(tool => !partnerAudienceError(access.companyType, toolAudience(tool)))
                .map(tool => publishedTool(tool, partnerAudienceError(access.companyType, 'customer') === null))
        });
    }
    if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments == null ? {} : params.arguments;
        const tool = [...TOOLS, ...CUSTOMER_TOOLS].find(candidate => candidate.name === name);
        if (!tool) return rpcError(id, -32602, 'Unknown tool');
        const audienceError = partnerAudienceError(access.companyType, toolAudience(tool));
        if (audienceError) {
            return rpcResult(id, toolResult({ error: audienceError, error_description: 'This operation is restricted to the required company type.' }, true));
        }
        if (!access.scopes.includes(tool.scope)) {
            return rpcResult(id, toolResult({ error: 'insufficient_scope', error_description: 'Token does not include the required scope.' }, true));
        }
        if (name === 'rateninja_create_booking_request') {
            const failure = await bookingCodeFailure(args?.bookingCode);
            if (failure) {
                const result = rpcResult(id, toolResult({ error: failure.error }, true));
                return { ...result, status: failure.status };
            }
        }
        const validated = validateToolArguments(tool.inputSchema, args);
        if (!validated.ok) return invalidArguments(id, validated.error);
        if (swarmMcp.tools.includes(tool)) {
            const { payload, status } = await swarmMcp.call(name, loadActor(access.sub), access, args);
            return { ...rpcResult(id, toolResult(payload, Boolean(payload.error))), status: status ?? 200 };
        }
        if (name === 'rateninja_get_my_profile') return rpcResult(id, toolResult(profilePayload(access)));
        if (name === 'rateninja_list_available_rates') {
            const query = pageFrom(args);
            if (query?.error) return invalidArguments(id, query.error);
            const payload = listAvailableRates(access, query);
            auditRead(access, 'partner_available_rates_read', payload.data.length);
            return rpcResult(id, toolResult(payload));
        }
        if (name === 'rateninja_list_my_rates' || name === 'rateninja_list_my_sailings') {
            const query = pageFrom(args);
            if (query?.error) return invalidArguments(id, query.error);
            const payload = name === 'rateninja_list_my_rates'
                ? listPartnerRates(access, query)
                : listPartnerSailings(access, query);
            auditRead(access, name === 'rateninja_list_my_rates' ? 'partner_rates_read' : 'partner_sailings_read', payload.data.length);
            return rpcResult(id, toolResult(payload));
        }
        if (name === 'rateninja_get_my_rate') {
            const payload = getPartnerRate(access, args.rateId);
            if (!payload) return rpcResult(id, toolResult({ error: 'not_found', error_description: 'Rate not found.' }, true));
            auditRead(access, 'partner_rates_read', 1);
            return rpcResult(id, toolResult(payload));
        }
        if (name === 'rateninja_get_my_sailing') {
            const payload = getPartnerSailing(access, args.sailingId);
            if (!payload) return rpcResult(id, toolResult({ error: 'not_found', error_description: 'Sailing not found.' }, true));
            auditRead(access, 'partner_sailings_read', 1);
            return rpcResult(id, toolResult(payload));
        }
        if (name === 'rateninja_get_my_predictive_pricing') {
            const query = pageFrom(args);
            if (query?.error) return invalidArguments(id, query.error);
            const payload = listOwnerPredictive(access, query);
            if (payload.error) return invalidArguments(id, payload.error);
            auditRead(access, 'partner_predictive_read', payload.data.length);
            return rpcResult(id, toolResult(payload));
        }
        if (REFERENCE_READS[name]) {
            const query = pageFrom(args);
            if (query?.error) return invalidArguments(id, query.error);
            const payload = REFERENCE_READS[name].loader(access, query);
            auditRead(access, REFERENCE_READS[name].eventType, payload.data.length);
            return rpcResult(id, toolResult(payload));
        }
        if (name === 'rateninja_create_booking_request' || name === 'rateninja_list_my_booking_requests' || name === 'rateninja_get_my_booking_request' || name === 'rateninja_decide_booking_request') {
            return bookingCall(id, access, name, args, pageFrom);
        }
    }
    return rpcError(id, -32601, 'Method not found');
}

module.exports = {
    SUPPORTED_PROTOCOL_VERSIONS,
    negotiateProtocolVersion,
    handleMcp,
    profilePayload
};
