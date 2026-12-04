'use strict';

const swarms = require('./swarms');
const runs = require('./swarm-runs');
const { getOptions } = require('./managed-agents');
const { bookingCodeFailure } = require('./booking-code');
const { recordAudit } = require('./audit');
const { validateToolArguments } = require('./mcp-schema');

const csvModule = import('../public/js/swarm/lane-csv.js');
const progressModule = import('../public/js/swarm/run-csv.js');
const text = { type: 'string' };
const id = { type: 'string', minLength: 1 };
const bool = { type: 'boolean' };
const money = { type: ['number', 'null'] };
const slots = { type: ['integer', 'null'] };
const laneSchema = {
    type: 'object',
    properties: {
        rateType: text, originPort: text, destinationPort: text, sailingDate: text, containerType: text,
        allowAlternativeRoutes: bool, allowBookingRequest: bool, acceptMaxSlots: bool,
        priceMin: money, priceMax: money, bookingSlots: slots, priority: text, dateFlexDays: { type: 'integer' }
    },
    additionalProperties: false
};

function tool(name, description, properties, required = [], readOnly = true, scope = 'rates:read') {
    return {
        name: 'rateninja_' + name, description, scope,
        inputSchema: { type: 'object', properties, required, additionalProperties: false },
        annotations: { readOnlyHint: readOnly }
    };
}
const tools = [
    tool('get_swarm_options', 'Check premium access before planning a swarm. Ask the user for available lanes, sailing dates, containers, booking permissions, price limits and total caps, or a lane CSV.', {}),
    tool('list_swarms', 'List saved swarms for this company so the user can select one to run.', {}),
    tool('start_swarm_run', 'Start one saved swarm by swarmId, or save a named definition with typed lanes or lanesCsv. Ask for booking permissions, price ranges, slots, spend and slots caps, and the current booking code for booking lanes. A booking run requests bookings within these caps without asking again. One company can have one running swarm at a time. If starting a new definition fails after saving, retry with the returned swarmId. Runs take minutes. Call rateninja_get_swarm_run after pollAfterSeconds and tell the user the progress each time.', {
        swarmId: id, name: text, instructions: text, totalSpendCap: money, totalSlotsCap: slots,
        lanes: { type: 'array', items: laneSchema }, lanesCsv: text, bookingCode: text
    }, [], false),
    tool('get_swarm_run', 'Read the specified run or the newest company run. Tell the user its progress each time, then call again after pollAfterSeconds while running. Show the final lane results and summary when polling ends.', { runId: id }),
    tool('cancel_swarm_run', 'Request cancellation of the selected company run. Poll its progress until it ends.', { runId: id }, ['runId'], false, 'bookings:write')
];

function invalid(message, problems) {
    const error = new swarms.SwarmError(400, message, 'invalid_request');
    if (problems) {
        error.problems = problems;
        if (problems[0]?.row) error.position = problems[0].row;
    }
    throw error;
}

function customerRun({ inputTokens, outputTokens, ...run }) {
    return run;
}

function csvNumber(value) {
    if (value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
}

function definition(actor, args, csv) {
    const rows = [];
    const problems = [];
    if (Object.hasOwn(args, 'lanesCsv')) {
        if (Buffer.byteLength(args.lanesCsv) > csv.CSV_BYTE_LIMIT) invalid(csv.CSV_MESSAGES.size);
        const parsed = csv.parseLaneCsv(args.lanesCsv);
        if (!parsed.ok) invalid(parsed.messages.join('\n'), parsed.messages.map(message => ({ row: 1, message })));
        const options = getOptions(actor);
        for (const record of parsed.records) {
            const { lane, messages } = csv.laneFromRecord(record, options);
            for (const message of messages) problems.push({ row: record.rowNumber, message });
            if (messages.length) continue;
            for (const key of ['priceMin', 'priceMax', 'bookingSlots']) lane[key] = csvNumber(lane[key]);
            rows.push({ row: record.rowNumber, lane });
        }
    } else {
        if (!args.lanes.length || args.lanes.length > csv.CSV_LANE_LIMIT) invalid('Submit 1 to 25 lanes.');
        args.lanes.forEach((input, index) => {
            const row = index + 1;
            const lane = input && typeof input === 'object' && !Array.isArray(input)
                ? { allowAlternativeRoutes: false, allowBookingRequest: false, acceptMaxSlots: false, ...input } : input;
            rows.push({ row, lane });
        });
    }
    problems.push(...swarms.laneProblems(actor, rows));
    if (args.lanes) {
        const invalidRows = new Set(problems.map(problem => problem.row));
        for (const { row, lane } of rows) {
            if (invalidRows.has(row)) continue;
            const validation = validateToolArguments(laneSchema, lane);
            if (!validation.ok) problems.push({ row, message: validation.error });
        }
    }
    if (problems.length) {
        problems.sort((a, b) => a.row - b.row);
        invalid(problems.map(problem => problem.message).join('\n'), problems);
    }
    return { name: args.name, instructions: args.instructions ?? '', totalSpendCap: args.totalSpendCap ?? null,
        totalSlotsCap: args.totalSlotsCap ?? null, lanes: rows.map(row => row.lane) };
}

async function start(actor, access, args, csv) {
    const saved = Object.hasOwn(args, 'swarmId');
    const definitionKeys = ['name', 'instructions', 'totalSpendCap', 'totalSlotsCap', 'lanes', 'lanesCsv'];
    if (saved ? definitionKeys.some(key => Object.hasOwn(args, key))
        : Object.hasOwn(args, 'lanes') === Object.hasOwn(args, 'lanesCsv')) {
        invalid('Provide a swarmId or a definition with exactly one of lanes and lanesCsv.');
    }
    const swarm = saved ? swarms.get(actor, args.swarmId) : definition(actor, args, csv);
    if (swarm.lanes.some(lane => lane.allowBookingRequest)) {
        if (!access.scopes.includes('bookings:write')) {
            throw new swarms.SwarmError(403, 'Token does not include the required scope.', 'insufficient_scope');
        }
        const failure = await bookingCodeFailure(args.bookingCode);
        if (failure) return { status: failure.status, payload: { error: failure.error } };
    }
    const swarmId = saved ? args.swarmId : swarms.create(actor, swarm).id;
    try {
        const run = customerRun(runs.start(actor, swarmId));
        return { payload: { run, swarmId, pollAfterSeconds: 10 }, detail: { runId: run.id } };
    } catch (error) {
        if (!saved && error instanceof swarms.SwarmError) error.swarmId = swarmId;
        throw error;
    }
}

function runDetail(actor, args, view) {
    const runId = args.runId ?? runs.list(actor)[0]?.id;
    const run = customerRun(runs.get(actor, runId ?? ''));
    const steps = view.runSteps(run);
    const laneResults = run.lanes.map(lane => {
        const search = view.latestAgent(run.agents, lane.position, 'search');
        const booking = view.latestAgent(run.agents, lane.position, 'booking');
        const refusal = !booking && run.refusedBookings.findLast(row => row.lanePosition === lane.position);
        return { ...lane, search: view.searchLabel(search, run.status),
            booking: refusal ? 'Not booked: ' + view.refusalWords(refusal.reason) : view.bookingLabel(lane, booking).text,
            price: search?.price ?? null, slots: booking?.slots ?? null, rateId: search?.rateId ?? null,
            bookingRequestId: booking?.bookingRequestId ?? null, result: view.resultText(search, booking) };
    });
    return { ...run, steps, progress: view.laneProgress(run), barText: steps.bar.label, laneResults,
        pollAfterSeconds: run.status === 'running' ? 10 : null };
}

function options(actor, csv) {
    if (!swarms.access(actor).enabled) {
        return { enabled: false, message: 'Managed Agent Swarm is a premium feature. Contact Kings to enable it.' };
    }
    const { rateTypes, containerTypes, lanes } = getOptions(actor);
    const columns = csv.templateCsv({}).trim().split(',');
    const required = ['Rate Type', 'Origin Port', 'Destination Port', 'Sailing Date', 'Container Type'];
    return { enabled: true, limits: { maxLanes: csv.CSV_LANE_LIMIT, minFlexDays: 0, maxFlexDays: 14,
        minTotalSlots: 1, maxTotalSlots: 10000, maxCsvBytes: csv.CSV_BYTE_LIMIT }, rateTypes, containerTypes, lanes,
        csv: { required, optional: columns.filter(name => !required.includes(name)) } };
}

async function call(name, actor, access, args) {
    const [csv, view] = await Promise.all([csvModule, progressModule]);
    try {
        let payload;
        let detail;
        if (name === 'rateninja_get_swarm_options') {
            payload = options(actor, csv);
            detail = { count: payload.lanes?.length ?? 0 };
        } else {
            if (!swarms.access(actor).enabled) throw new swarms.SwarmError(403, 'Managed Agent Swarm is not enabled for your company.', 'swarm_not_enabled');
            switch (name) {
            case 'rateninja_list_swarms':
                payload = swarms.list(actor).map(({ instructions, ...swarm }) => swarm);
                detail = { count: payload.length };
                break;
            case 'rateninja_start_swarm_run': {
                const result = await start(actor, access, args, csv);
                if (result.status) return result;
                ({ payload, detail } = result);
                break;
            }
            case 'rateninja_get_swarm_run':
                payload = runDetail(actor, args, view);
                detail = { count: 1, runId: payload.id };
                break;
            case 'rateninja_cancel_swarm_run':
                payload = customerRun(runs.cancel(actor, args.runId));
                detail = { runId: payload.id };
                break;
            }
        }
        recordAudit(name, { actorUserId: access.sub, clientId: access.clientId, detail: { ...detail, channel: 'mcp' } });
        return { payload };
    } catch (error) {
        if (!(error instanceof swarms.SwarmError)) throw error;
        const payload = { error: error.code || (error.status === 404 ? 'not_found' : 'invalid_request'), error_description: error.message };
        for (const key of ['position', 'problems', 'reasons', 'runId', 'swarmId']) {
            if (error[key] != null) payload[key] = error[key];
        }
        return { payload };
    }
}

module.exports = { tools, call };
