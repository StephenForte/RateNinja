'use strict';

const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: sleepFor } = require('node:timers/promises');
const { db, transaction } = require('./db');
const { createMcpClient, POST_BODY_CAP } = require('./client-agent');
const { DEFAULT_CLOUDBBS_PROJECT } = require('./cloudbbs-post');
const { searchLane, redirectLane, bookingTerms, book } = require('./swarm-guards');
const {
    SWARM_MASTER_TURN_LIMIT, SWARM_AGENT_TURN_LIMIT, SWARM_RUN_TIME_LIMIT_MS, SWARM_CONCURRENT_SEARCH_LIMIT
} = require('./limits');

const prompts = Object.fromEntries(['master', 'search', 'booking'].map(role =>
    [role, readFileSync(join(__dirname, '..', 'prompts', `swarm-${role}.md`), 'utf8')]));
// A single master response can contain one tool call for every saved lane.
const MASTER_OUTPUT_TOKENS = 4096;
const SUB_AGENT_OUTPUT_TOKENS = 1000;
const MASTER_RETRY_OUTPUT_TOKENS = 8192;
const SUB_AGENT_RETRY_OUTPUT_TOKENS = 4096;
const CLAUDE_HTTP_RETRIES = 2;
const CLAUDE_BACKOFF_MS = 500;
const RETRY_CHECK_INTERVAL_MS = 250;
const CLOUDBBS_WINDOW_MS = 60000;
const CLOUDBBS_WINDOW_MARGIN_MS = 250;

const integer = { type: 'integer' };
const string = { type: 'string' };
const refusal = reason => ({ reason });
const searchTools = [
    tool('read_matches', 'Read the customer-priced matches and sailings for this lane.'),
    tool('report', 'Report a chosen rate from read_matches, or null, with a short reason.',
        { rateId: { type: ['string', 'null'] }, reason: string })
];
const bookingTools = [
    tool('book', 'Attempt the assigned booking once. The server computes price and slots.'),
    tool('report', 'Report the booking result with a short explanation.', { reason: string })
];
const masterTools = [
    tool('spawn_search', 'Search the saved lane at this one-based position. Search each lane once.',
        { lanePosition: integer }),
    tool('redirect_search', 'After an unsuccessful first search, try one alternative destination or one YYYY-MM-DD sailing date.',
        { lanePosition: integer, destinationPort: string, sailingDate: string }, ['lanePosition']),
    tool('spawn_booking', 'Try to book a rate reported by a search agent for this lane.',
        { lanePosition: integer, rateId: string }),
    tool('read_state', 'Read the current run reports, notes and totals.'),
    tool('write_state', 'Append a plan or decision note to the run thread.', { note: string }),
    tool('finish', 'Complete the run with a short summary.', { summary: string })
];

class RunStop extends Error {}

function tool(name, description, properties = {}, required = Object.keys(properties)) {
    return { name, description, input_schema: { type: 'object', properties, required, additionalProperties: false } };
}

function validInput(definition, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    const { properties, required } = definition.input_schema;
    return required.every(key => Object.hasOwn(input, key)) && Object.entries(input).every(([key, value]) => {
        if (!Object.hasOwn(properties, key)) return false;
        const { type } = properties[key];
        if (type === 'integer') return Number.isSafeInteger(value);
        if (Array.isArray(type)) return value === null || typeof value === 'string';
        return typeof value === type;
    });
}

function addAgent(runId, role, lane, attempt, startedAt) {
    const id = randomUUID();
    db.prepare(`
        INSERT INTO swarm_run_agents (
            id, run_id, role, lane_position, attempt, status, origin_port, destination_port, sailing_date, started_at
        ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)
    `).run(id, runId, role, lane?.position ?? null, attempt, lane?.originPort ?? null,
        lane?.destinationPort ?? null, lane?.sailingDate ?? null, startedAt);
    return id;
}

function completeAgent(id, finishedAt, report, match, lane) {
    db.prepare(`
        UPDATE swarm_run_agents SET status = 'completed', finished_at = ?, report = ?,
            rate_id = COALESCE(?, rate_id), price = COALESCE(?, price), slots = COALESCE(?, slots)
        WHERE id = ? AND status = 'running'
    `).run(finishedAt, report, match?.rateId ?? null, match?.price ?? null,
        match?.bookable && match.withinPriceRange ? match.slotsToBook ?? lane.bookingSlots : null, id);
}

function splitPost(kind, content) {
    // Reserve space for the part label. The shared client cap is below the
    // CloudBBS service cap and leaves space for escaping in the JSON-RPC body.
    const budget = POST_BODY_CAP - Buffer.byteLength(kind) - 40;
    const parts = [];
    let start = 0;
    let end = 0;
    let bytes = 0;
    for (const character of content) {
        const length = Buffer.byteLength(character);
        if (bytes + length > budget) {
            parts.push(content.slice(start, end));
            start = end;
            bytes = 0;
        }
        end += character.length;
        bytes += length;
    }
    parts.push(content.slice(start));
    return parts;
}

function createThread(runId, settings, credentials, fetchImpl, check, clock, wait) {
    const mcp = createMcpClient({ baseUrl: settings.cloudBbsUrl, token: credentials.bbsToken, fetchImpl });
    let sessionId;
    let threadId;
    let sequence = 0;
    let writes = Promise.resolve();

    async function call(name, args) {
        for (;;) {
            check();
            try {
                return await mcp.callTool(name, args);
            } catch (error) {
                if (error.code !== 'rate_limited') throw error;
                const waitMs = error.retryAfterSeconds
                    ? Math.ceil(error.retryAfterSeconds * 1000)
                    : CLOUDBBS_WINDOW_MS - clock() % CLOUDBBS_WINDOW_MS + CLOUDBBS_WINDOW_MARGIN_MS;
                // Reuse the original arguments, including the idempotency key for writes.
                await wait(waitMs);
            }
        }
    }

    async function publish(kind, parts, root) {
        try {
            check();
            if (root) {
                if (credentials.bbsProject === DEFAULT_CLOUDBBS_PROJECT) throw new RunStop('cloudbbs');
                ({ sessionId } = await call('connect_agent', { name: 'rateninja-swarm' }));
                check();
                if (!sessionId) throw new RunStop('cloudbbs');
                const { projects } = await call('list_projects', { session_id: sessionId });
                check();
                const project = projects?.find(row => row.slug === credentials.bbsProject && row.visibility === 'private');
                if (!project?.id) throw new RunStop('cloudbbs');
                const result = await call('post_message', {
                    project_id: project.id,
                    title: `Swarm run ${runId}`,
                    session_id: sessionId,
                    body: body(0),
                    idempotency_key: `swarm-${runId}-${sequence++}`
                });
                if (typeof result?.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(result.id)) {
                    throw new RunStop('cloudbbs');
                }
                threadId = result.id;
                db.prepare('UPDATE swarm_runs SET bbs_thread_id = ? WHERE id = ?').run(threadId, runId);
            }
            for (let index = root ? 1 : 0; index < parts.length; index += 1) {
                check();
                const result = await call('reply_message', {
                    root_id: threadId,
                    session_id: sessionId,
                    body: body(index),
                    idempotency_key: `swarm-${runId}-${sequence++}`
                });
                if (!result?.id) throw new RunStop('cloudbbs');
            }
            check();
        } catch (error) {
            check();
            throw error instanceof RunStop ? error : new RunStop('cloudbbs');
        }

        function body(index) {
            const label = parts.length > 1 ? ` (part ${index + 1} of ${parts.length})` : '';
            return `${kind}${label}\n${parts[index]}`;
        }
    }

    return (kind, parts, root = false) => {
        writes = writes.then(() => publish(kind, parts, root));
        return writes;
    };
}

async function toolLoop({ role, input, tools, dispatch, ask, check }) {
    const messages = [{ role: 'user', content: JSON.stringify(input) }];
    const definitions = new Map(tools.map(definition => [definition.name, definition]));
    const master = role === 'master';
    const limit = master ? SWARM_MASTER_TURN_LIMIT : SWARM_AGENT_TURN_LIMIT;
    const initialBudget = master ? MASTER_OUTPUT_TOKENS : SUB_AGENT_OUTPUT_TOKENS;
    const retryBudget = master ? MASTER_RETRY_OUTPUT_TOKENS : SUB_AGENT_RETRY_OUTPUT_TOKENS;
    let outputBudget = initialBudget;
    let reminded = false;
    for (let turn = 0; turn < limit; turn += 1) {
        check();
        const response = await ask(role, tools, messages, outputBudget);
        check();
        if (response?.stop_reason === 'max_tokens') {
            if (outputBudget === retryBudget) throw new RunStop('claude_output_token_limit');
            // Retry the same message history without dispatching any partial response.
            outputBudget = retryBudget;
            continue;
        }
        outputBudget = initialBudget;
        const content = Array.isArray(response?.content) ? response.content : [];
        const calls = content.filter(block => block?.type === 'tool_use');
        if (calls.some(call => typeof call.id !== 'string' || !call.id)
            || new Set(calls.map(call => call.id)).size !== calls.length) {
            throw new RunStop('claude_tool_use');
        }
        if (response?.stop_reason !== 'tool_use' || !calls.length) {
            if (reminded) throw new RunStop('claude_tool_use');
            reminded = true;
            // The API requires results for any replayed client tool blocks.
            const ignored = calls.map(call => ({
                type: 'tool_result',
                tool_use_id: call.id,
                content: JSON.stringify({ message: 'Request this tool again in a tool-use reply.' }),
                is_error: true
            }));
            const reminder = 'A tool call is required. Call an available tool to continue.';
            if (content.length) messages.push({ role: 'assistant', content });
            messages.push({ role: 'user', content: ignored.length
                ? [...ignored, { type: 'text', text: reminder }] : reminder });
            continue;
        }
        reminded = false;

        const results = [];
        for (let index = 0; index < calls.length;) {
            check();
            const call = calls[index];
            if (call.name === 'spawn_search' && master) {
                // Batch adjacent search calls. Side effects from other tools
                // retain their position in the model's tool-use message.
                const batch = [];
                while (index < calls.length && calls[index].name === 'spawn_search'
                    && batch.length < SWARM_CONCURRENT_SEARCH_LIMIT) batch.push(calls[index++]);
                const settled = await Promise.allSettled(batch.map(execute));
                const failure = settled.find(result => result.status === 'rejected');
                if (failure) throw failure.reason;
                results.push(...settled.map(result => result.value));
                continue;
            }
            const result = await execute(call);
            if (Object.hasOwn(result, 'final')) return result.final;
            results.push(result);
            index += 1;
        }
        messages.push({ role: 'assistant', content: response.content }, { role: 'user', content: results });
    }
    throw new RunStop(master ? 'master_turn_limit' : 'sub_agent_turn_limit');

    async function execute(call) {
        const definition = definitions.get(call.name);
        const result = definition && validInput(definition, call.input)
            ? await dispatch(call.name, call.input)
            : refusal(definition ? 'invalid_input' : 'unknown_tool');
        if (Object.hasOwn(result, 'final')) return result;
        return {
            type: 'tool_result',
            tool_use_id: call.id,
            content: JSON.stringify(result),
            ...(result.reason ? { is_error: true } : {})
        };
    }
}

function retryAfterMs(header, now) {
    if (!header) return 0;
    const seconds = Number(header);
    const waitMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
    return Number.isFinite(waitMs) ? Math.max(0, Math.ceil(waitMs)) : 0;
}

async function performRun(run, { settings, credentials, redact, fetchImpl, clock, sleep = sleepFor, settle }) {
    const snapshot = JSON.parse(run.snapshot);
    const timestamp = () => new Date(clock()).toISOString();
    const deadline = Date.parse(run.started_at) + SWARM_RUN_TIME_LIMIT_MS;
    const timeout = AbortSignal.timeout(Math.max(1, deadline - clock()));
    // An injected clock may advance independently of the request abort timer.
    function check() {
        const current = db.prepare('SELECT status, cancel_requested FROM swarm_runs WHERE id = ?').get(run.id);
        if (!current || current.status !== 'running' || current.cancel_requested) throw new RunStop('cancelled');
        if (clock() >= deadline || timeout.aborted) throw new RunStop('run_time_limit');
    }
    async function wait(ms) {
        const wakeAt = Math.min(clock() + ms, deadline);
        for (;;) {
            check();
            const remaining = wakeAt - clock();
            if (remaining <= 0) return;
            await sleep(Math.min(remaining, RETRY_CHECK_INTERVAL_MS));
        }
    }

    const boundedFetch = (url, options) => fetchImpl(url, { ...options, signal: timeout, redirect: 'error' });
    const publish = createThread(run.id, settings, credentials, boundedFetch, check, clock, wait);

    function remember(kind, fields) {
        db.prepare(`
            INSERT INTO swarm_run_events (
                id, run_id, kind, lane_position, rate_id, reason, note, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(randomUUID(), run.id, kind, fields.lanePosition ?? null, fields.rateId ?? null,
            fields.reason ?? null, fields.note ?? null, timestamp());
    }

    function rememberRefusal(lane, rateId, reason) {
        const saved = db.prepare(`
            SELECT 1 FROM swarm_run_events
            WHERE run_id = ? AND kind = 'booking_refused' AND lane_position = ? AND reason = ?
        `).get(run.id, lane.position, reason);
        if (saved) return;
        remember('booking_refused', {
            lanePosition: lane.position,
            rateId: typeof rateId === 'string' ? rateId : null,
            reason
        });
    }
    const snapshotParts = splitPost('Snapshot', run.snapshot);
    const notes = [];
    const reportParts = new Map();
    const hadEligibleRate = new Map();

    async function ask(role, tools, messages, outputBudget) {
        const request = {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-api-key': settings.anthropicKey,
                'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({ model: settings.model, max_tokens: outputBudget, system: prompts[role],
                tools, tool_choice: { type: 'auto' }, messages })
        };
        let payload;
        try {
            for (let retry = 0; ; retry += 1) {
                check();
                const response = await boundedFetch(`${settings.anthropicBaseUrl}/v1/messages`, request);
                if (response.ok) {
                    payload = await response.json();
                    break;
                }
                const { status } = response;
                const retryable = status === 429 || (status >= 500 && status < 600);
                if (!retryable || retry === CLAUDE_HTTP_RETRIES) {
                    const error = (await response.json())?.error;
                    check();
                    const detail = [error?.type, error?.message].filter(value => typeof value === 'string').join(' ');
                    const safeDetail = redact(detail.replaceAll(request.body, '[redacted]')
                        .replaceAll(prompts[role].trim(), '[redacted]')).replace(/[\r\n\u0085\u2028\u2029]/g, ' ');
                    console.error(`Swarm run ${run.id} Claude HTTP ${status} ${safeDetail}`.trimEnd().slice(0, 500));
                    throw new RunStop(`claude_http_${status}`);
                }
                await response.body?.cancel().catch(() => {});
                const backoff = CLAUDE_BACKOFF_MS * 2 ** retry;
                await wait(Math.max(backoff, retryAfterMs(response.headers.get('retry-after'), clock())));
            }
        } catch (error) {
            check();
            if (error instanceof RunStop) throw error;
            throw new RunStop('claude');
        }
        const usage = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
        db.prepare(`
            UPDATE swarm_runs SET master_turns = master_turns + ?, input_tokens = input_tokens + ?,
                output_tokens = output_tokens + ? WHERE id = ? AND status = 'running'
        `).run(Number(role === 'master'), usage(payload?.usage?.input_tokens), usage(payload?.usage?.output_tokens), run.id);
        return payload;
    }

    function searchAttempt(position, attempt) {
        return db.prepare(`
            SELECT * FROM swarm_run_agents WHERE run_id = ? AND role = 'search' AND lane_position = ? AND attempt = ?
        `).get(run.id, position, attempt);
    }

    async function search(lane, attempt) {
        const id = addAgent(run.id, 'search', lane, attempt, timestamp());
        const results = searchLane(run, lane);
        let read = false;
        const { match, report } = await toolLoop({
            role: 'search', input: { ...lane, instructions: snapshot.instructions }, tools: searchTools, ask, check,
            dispatch(name, input) {
                if (name === 'read_matches') {
                    read = true;
                    return results;
                }
                if (!read) return refusal('read_matches_required');
                const match = results.matches.find(row => row.rateId === input.rateId);
                if (input.rateId !== null && !match) return refusal('rate_not_found');
                return { final: { match, report: redact(input.reason) } };
            }
        });
        if (attempt === 1) {
            hadEligibleRate.set(lane.position, results.matches.some(match => match.bookable && match.withinPriceRange));
        }
        completeAgent(id, timestamp(), report, match, lane);
        const result = { lanePosition: lane.position, attempt, rateId: match?.rateId ?? null,
            price: match?.price ?? null, bookable: Boolean(match?.bookable && match.withinPriceRange),
            sailingDate: lane.sailingDate, report };
        const parts = splitPost('Search report', JSON.stringify(result));
        await publish('Search report', parts);
        reportParts.set(id, parts);
        return result;
    }

    async function booking(lane, rateId) {
        const terms = bookingTerms(run, snapshot, lane, rateId);
        if (terms.reason) {
            rememberRefusal(lane, rateId, terms.reason);
            return terms;
        }
        if (db.prepare(`
            SELECT 1 FROM swarm_run_agents WHERE run_id = ? AND lane_position = ? AND role = 'booking'
        `).get(run.id, lane.position)) {
            rememberRefusal(lane, rateId, 'booking_agent_already_started');
            return refusal('booking_agent_already_started');
        }
        const id = addAgent(run.id, 'booking', terms.chosenLane, 1, timestamp());
        let result;
        const report = await toolLoop({
            role: 'booking', input: { lanePosition: lane.position, rateId }, tools: bookingTools, ask, check,
            async dispatch(name, input) {
                if (name === 'book') {
                    if (result) return refusal('booking_already_attempted');
                    check();
                    result = book(run, snapshot, lane, rateId, id);
                    const body = JSON.stringify({ lanePosition: lane.position, rateId, ...result });
                    await publish('Booking result', splitPost('Booking result', body));
                    return result;
                }
                if (!result) return refusal('booking_attempt_required');
                const outcome = result.bookingRequestId ?? result.reason;
                return { final: `${outcome}: ${redact(input.reason)}` };
            }
        });
        completeAgent(id, timestamp(), report);
        const parts = splitPost('Booking report', JSON.stringify({ lanePosition: lane.position, report }));
        await publish('Booking report', parts);
        reportParts.set(id, parts);
        const totals = db.prepare(`
            SELECT spend_booked AS spendBooked, slots_booked AS slotsBooked FROM swarm_runs WHERE id = ?
        `).get(run.id);
        const bookingTotal = result?.bookingRequestId ? { bookingTotal: result.price * result.slots } : {};
        return { ...result, ...bookingTotal, ...totals, report };
    }

    async function dispatch(name, input) {
        if (name === 'read_state') {
            const totals = db.prepare(`
                SELECT spend_booked AS spendBooked, slots_booked AS slotsBooked FROM swarm_runs WHERE id = ?
            `).get(run.id);
            const agents = db.prepare(`
                SELECT id, role, lane_position AS lanePosition, attempt, status, destination_port AS destinationPort,
                    sailing_date AS sailingDate, rate_id AS rateId, price, slots, booking_request_id AS bookingRequestId,
                    report FROM swarm_run_agents WHERE run_id = ? AND role <> 'master' ORDER BY started_at, rowid
            `).all(run.id);
            for (const agent of agents) {
                const parts = reportParts.get(agent.id);
                if (parts) agent.report = JSON.parse(parts.join('')).report;
            }
            return { snapshot: JSON.parse(snapshotParts.join('')), ...totals, agents,
                notes: notes.map(parts => JSON.parse(parts.join(''))) };
        }
        if (name === 'write_state') {
            const note = redact(input.note);
            const parts = splitPost('Master note', JSON.stringify(note));
            await publish('Master note', parts);
            notes.push(parts);
            remember('master_note', { note });
            return { saved: true };
        }
        if (name === 'finish') {
            if (snapshot.lanes.some(lane => searchAttempt(lane.position, 1)?.status !== 'completed')) {
                return refusal('searches_incomplete');
            }
            return { final: redact(input.summary) };
        }

        const lane = snapshot.lanes.find(lane => lane.position === input.lanePosition);
        if (!lane) return refusal('lane_not_found');
        const first = searchAttempt(lane.position, 1);
        if (name === 'spawn_search') {
            if (first) return refusal('search_already_started');
            return search(lane, 1);
        }
        if (name === 'redirect_search') {
            if (searchAttempt(lane.position, 2)) return refusal('redirect_already_started');
            const redirected = redirectLane(run, lane, first, hadEligibleRate.get(lane.position), input, clock());
            return redirected.reason ? redirected : search(redirected.lane, 2);
        }
        return booking(lane, input.rateId);
    }

    try {
        check();
        const masterId = addAgent(run.id, 'master', null, 1, timestamp());
        await publish('Snapshot', snapshotParts, true);
        const summary = await toolLoop({ role: 'master', input: snapshot, tools: masterTools, dispatch, ask, check });
        check();
        transaction(() => completeAgent(masterId, timestamp(), summary));
        settle(run, 'completed', timestamp(), summary);
    } catch (error) {
        const reason = error instanceof RunStop ? error.message : 'internal_error';
        const cancelled = reason === 'cancelled';
        settle(run, cancelled ? 'cancelled' : 'failed', timestamp(), null, cancelled ? null : reason);
    }
}

module.exports = { performRun };
