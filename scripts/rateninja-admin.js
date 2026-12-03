#!/usr/bin/env node
'use strict';

try {
    process.loadEnvFile('.env');
} catch {
    // .env is optional; real environment variables win when present.
}

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { parse } = require('csv-parse/sync');
const { stdin, stdout, stderr } = require('node:process');
const { cloudBbsSettings, postCloudBbs } = require('../lib/cloudbbs-post');
const { runClientAgent } = require('../lib/client-agent');
const { previewManagedAgentPrompts } = require('../lib/managed-agent-prompts');
const { runManagedAgents } = require('../lib/managed-agent-runner');
const {
    BENCHMARK_HEADER, benchmarkCsv, benchmarkDownloadAccepted, benchmarkSourceUrl, downloadBenchmarks
} = require('../lib/benchmark-download');

const DEFAULT_BASE_URL = 'https://rate-ninja.onrender.com';
const QUIT_MENU_INDEX = 8;
const CLOUDBBS_MENU_INDEX = 9;
const CLIENT_AGENT_MENU_INDEX = 10;
const MANAGED_AGENT_PROMPTS_MENU_INDEX = 11;
const MANAGED_AGENTS_RUN_MENU_INDEX = 12;
const SAMPLE_AGENTS_MENU_INDEX = 13;
const LANE_CSV_MENU_INDEX = 14;
const AUTO_PULL_FORWARD_MENU_INDEX = 15;
const RATE_BENCHMARKS_MENU_INDEX = 16;
const BENCHMARK_DOWNLOAD_MENU_INDEX = 17;
const BENCHMARK_VIEW_MENU_INDEX = 18;
const BENCHMARK_FILENAME = /^rate-benchmarks-.*\.csv$/;
const BENCHMARK_RATE_FIELDS = ['rate20d', 'rate40d', 'rate40hc'];
const SAMPLE_PRESETS = ['alan', 'bob', 'testbuyer'];

const COMMANDS = [
    {
        name: 'rate-date-ranges',
        description: 'Current rate effective/expiration periods',
        path: '/api/admin/v1/reference/rate-date-ranges',
        filters: ['company', 'carrier', 'origin-port', 'destination-port', 'page', 'page-size']
    },
    {
        name: 'origin-ports',
        description: 'Distinct origin ports on current rates',
        path: '/api/admin/v1/reference/origin-ports',
        filters: ['company', 'carrier', 'origin-port', 'destination-port', 'page', 'page-size']
    },
    {
        name: 'destination-ports',
        description: 'Distinct destination ports on current rates',
        path: '/api/admin/v1/reference/destination-ports',
        filters: ['company', 'carrier', 'origin-port', 'destination-port', 'page', 'page-size']
    },
    {
        name: 'contract-owners',
        description: 'Distinct contract-owner labels on current rates',
        path: '/api/admin/v1/reference/contract-owners',
        filters: ['company', 'carrier', 'origin-port', 'destination-port', 'page', 'page-size']
    },
    {
        name: 'sailing-date-ranges',
        description: 'Upcoming sailing departure ranges (owners)',
        path: '/api/admin/v1/reference/sailing-date-ranges',
        filters: ['company', 'origin-port', 'page', 'page-size']
    },
    {
        name: 'predictive-date-ranges',
        description: 'Predictive pricing departure windows (owners)',
        path: '/api/admin/v1/reference/predictive-date-ranges',
        filters: ['company', 'origin-port', 'destination-port', 'page', 'page-size']
    },
    {
        name: 'companies',
        description: 'All companies (id, name, type) for the company filter',
        path: '/api/admin/v1/reference/companies',
        filters: ['page', 'page-size']
    }
];

const FILTER_TO_QUERY = {
    company: 'company',
    carrier: 'carrier',
    'origin-port': 'originPort',
    'destination-port': 'destinationPort',
    page: 'page',
    'page-size': 'pageSize'
};

function usage() {
    const names = COMMANDS.map(command => command.name).join('|');
    stderr.write(
        `Usage: node scripts/rateninja-admin.js [list|${names}|post-cloudbbs|client-agent|managed-agent-prompts|managed-agents-run|managed-agents-samples|swarm-lane-csv|auto-pull-forward|rate-benchmarks|rate-benchmarks-download|rate-benchmarks-view] [--company ID] [--carrier X] [--origin-port X] [--destination-port X] [--page N] [--page-size N] [--json] [--yes] [--refresh-benchmarks] [--user ID] [--seed SEED] [--out PATH] [--file PATH] [--latest]\n`
    );
}

function requireAdminKey() {
    const key = process.env.RATE_NINJA_ADMIN_API_KEY;
    if (typeof key !== 'string' || !key) {
        stderr.write('Set RATE_NINJA_ADMIN_API_KEY in the environment or .env\n');
        process.exit(2);
    }
    return key;
}

function baseUrl() {
    const configured = process.env.RATE_NINJA_BASE_URL;
    if (typeof configured === 'string' && configured.trim()) return configured.trim().replace(/\/$/, '');
    return DEFAULT_BASE_URL;
}

function printMenu() {
    for (let index = 0; index < COMMANDS.length; index += 1) {
        const command = COMMANDS[index];
        stdout.write(`${index + 1}. ${command.name} — ${command.description} (${command.path})\n`);
    }
    stdout.write(`${QUIT_MENU_INDEX}. quit\n`);
    stdout.write(`${CLOUDBBS_MENU_INDEX}. Post this information to the CloudBBS\n`);
    stdout.write(`${CLIENT_AGENT_MENU_INDEX}. Run client agent\n`);
    stdout.write(`${MANAGED_AGENT_PROMPTS_MENU_INDEX}. Preview managed agent prompts\n`);
    stdout.write(`${MANAGED_AGENTS_RUN_MENU_INDEX}. Run managed agents\n`);
    stdout.write(`${SAMPLE_AGENTS_MENU_INDEX}. Queue sample managed agents\n`);
    stdout.write(`${LANE_CSV_MENU_INDEX}. Create sample swarm lane CSV\n`);
    stdout.write(`${AUTO_PULL_FORWARD_MENU_INDEX}. Pull rates and sailings forward\n`);
    stdout.write(`${RATE_BENCHMARKS_MENU_INDEX}. Load rate benchmarks\n`);
    stdout.write(`${BENCHMARK_DOWNLOAD_MENU_INDEX}. Download rate benchmarks\n`);
    stdout.write(`${BENCHMARK_VIEW_MENU_INDEX}. View latest benchmark file\n`);
}

function findCommand(name) {
    return COMMANDS.find(command => command.name === name) || null;
}

function parseBenchmarkFileAction(argv, pathFlag, allowJson) {
    let filePath = null;
    let json = false;
    for (let index = 1; index < argv.length; index += 1) {
        const arg = argv[index];
        if (allowJson && arg === '--json') {
            json = true;
            continue;
        }
        if (arg === pathFlag && argv[index + 1] && !argv[index + 1].startsWith('--')) {
            filePath = argv[index + 1];
            index += 1;
            continue;
        }
        usage();
        process.exit(2);
    }
    return { mode: argv[0], filePath, json };
}

function parseArgs(argv) {
    if (argv.length === 0) return { mode: 'menu' };
    const commandName = argv[0];
    if (commandName === 'list') return { mode: 'list' };
    if (commandName === 'rate-benchmarks-download') return parseBenchmarkFileAction(argv, '--out', true);
    if (commandName === 'rate-benchmarks-view') return parseBenchmarkFileAction(argv, '--file', false);
    if (commandName === 'auto-pull-forward') {
        const flags = argv.slice(1);
        const allowed = new Set(['--yes', '--json', '--refresh-benchmarks']);
        if (flags.some(flag => !allowed.has(flag))) {
            usage();
            process.exit(2);
        }
        const yes = flags.includes('--yes');
        const refreshBenchmarks = flags.includes('--refresh-benchmarks');
        if (refreshBenchmarks && !yes) {
            stderr.write('auto-pull-forward --refresh-benchmarks requires --yes. '
                + 'A plan-only run does not load benchmarks.\n');
            process.exit(2);
        }
        return { mode: commandName, yes, json: flags.includes('--json'), refreshBenchmarks };
    }
    if (commandName === 'rate-benchmarks') {
        let yes = false;
        let json = false;
        let file = null;
        let latest = false;
        for (let index = 1; index < argv.length; index += 1) {
            const arg = argv[index];
            if (arg === '--yes') {
                yes = true;
                continue;
            }
            if (arg === '--json') {
                json = true;
                continue;
            }
            if (arg === '--latest') {
                latest = true;
                continue;
            }
            if (arg === '--file') {
                const value = argv[index + 1];
                if (value == null || value.startsWith('--')) {
                    usage();
                    process.exit(2);
                }
                file = value;
                index += 1;
                continue;
            }
            usage();
            process.exit(2);
        }
        if (latest && file !== null) {
            stderr.write('Use either --file or --latest.\n');
            process.exit(2);
        }
        return { mode: commandName, yes, json, file, latest };
    }
    if (commandName === 'managed-agent-prompts') {
        if (argv.length === 1 || (argv.length === 2 && argv[1] === '--json')) {
            return { mode: commandName, json: argv.length === 2 };
        }
        usage();
        process.exit(2);
    }
    if (commandName === 'managed-agents-samples') {
        let yes = false;
        let json = false;
        const userIds = [];
        for (let index = 1; index < argv.length; index += 1) {
            const arg = argv[index];
            if (arg === '--yes') {
                yes = true;
                continue;
            }
            if (arg === '--json') {
                json = true;
                continue;
            }
            if (arg === '--user') {
                const value = argv[index + 1];
                if (value == null || value.startsWith('--')) {
                    usage();
                    process.exit(2);
                }
                userIds.push(value);
                index += 1;
                continue;
            }
            usage();
            process.exit(2);
        }
        return { mode: commandName, yes, json, userIds };
    }
    if (commandName === 'swarm-lane-csv') {
        let json = false;
        let userId = null;
        let seed = null;
        let out = null;
        for (let index = 1; index < argv.length; index += 1) {
            const arg = argv[index];
            if (arg === '--json') {
                json = true;
                continue;
            }
            if (arg === '--user' || arg === '--seed' || arg === '--out') {
                const value = argv[index + 1];
                if (value == null || value.startsWith('--')) {
                    usage();
                    process.exit(2);
                }
                if (arg === '--user') userId = value;
                if (arg === '--seed') seed = value;
                if (arg === '--out') out = value;
                index += 1;
                continue;
            }
            usage();
            process.exit(2);
        }
        if (!userId) {
            usage();
            process.exit(2);
        }
        return { mode: commandName, json, userId, seed, out };
    }
    if (commandName === 'post-cloudbbs' || commandName === 'client-agent' || commandName === 'managed-agents-run') {
        let yes = false;
        for (let index = 1; index < argv.length; index += 1) {
            const arg = argv[index];
            if (arg === '--yes') {
                yes = true;
                continue;
            }
            usage();
            process.exit(2);
        }
        return { mode: commandName, yes };
    }
    if (commandName.startsWith('-')) {
        usage();
        process.exit(2);
    }
    const command = findCommand(commandName);
    if (!command) {
        usage();
        process.exit(2);
    }
    const options = { json: false };
    for (let index = 1; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (!arg.startsWith('--')) {
            usage();
            process.exit(2);
        }
        const flag = arg.slice(2);
        if (!FILTER_TO_QUERY[flag]) {
            usage();
            process.exit(2);
        }
        if (!command.filters.includes(flag)) {
            usage();
            process.exit(2);
        }
        const value = argv[index + 1];
        if (value == null || value.startsWith('--')) {
            usage();
            process.exit(2);
        }
        options[flag] = value;
        index += 1;
    }
    return { mode: 'once', command, options };
}

function buildUrl(command, options) {
    const url = new URL(command.path, `${baseUrl()}/`);
    for (const flag of command.filters) {
        const value = options[flag];
        if (value == null || value === '') continue;
        url.searchParams.set(FILTER_TO_QUERY[flag], value);
    }
    return url;
}

function flattenRow(row) {
    const flat = {};
    for (const [key, value] of Object.entries(row)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            for (const [nestedKey, nestedValue] of Object.entries(value)) {
                flat[`${key}.${nestedKey}`] = nestedValue;
            }
        } else {
            flat[key] = value;
        }
    }
    return flat;
}

function printResults(payload, asJson) {
    if (asJson) {
        stdout.write(`${JSON.stringify(payload)}\n`);
        return;
    }
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    if (rows.length === 0) {
        stdout.write('No rows.\n');
    } else {
        console.table(rows.map(flattenRow));
    }
    const meta = payload?.meta || {};
    const page = meta.page ?? 1;
    const pageSize = meta.pageSize || 50;
    const total = meta.total ?? rows.length;
    const pages = Math.max(1, Math.ceil(total / pageSize) || 1);
    stdout.write(`page ${page} of ${pages}, ${total} total\n`);
}

async function runCommand(command, options) {
    const key = process.env.RATE_NINJA_ADMIN_API_KEY;
    const url = buildUrl(command, options);
    let response;
    try {
        response = await fetch(url, {
            method: 'GET',
            headers: { 'X-Admin-API-Key': key }
        });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        stderr.write(`Network failure contacting ${baseUrl()}: ${message}\n`);
        return 1;
    }
    const text = await response.text();
    let body;
    try {
        body = text ? JSON.parse(text) : {};
    } catch {
        body = { error: text || 'invalid_response' };
    }
    if (!response.ok) {
        const errorField = body && body.error != null ? body.error : 'request_failed';
        stderr.write(`${response.status} ${errorField}\n`);
        return 1;
    }
    printResults(body, Boolean(options.json));
    return 0;
}

function createPrompter() {
    // readline/promises question() closes early on ended pipes; iterate lines instead.
    const rl = readline.createInterface({
        input: stdin,
        output: stdout,
        terminal: Boolean(stdin.isTTY),
        crlfDelay: Infinity
    });
    const lines = rl[Symbol.asyncIterator]();
    return {
        async ask(prompt) {
            stdout.write(prompt);
            const next = await lines.next();
            if (next.done) return null;
            return String(next.value);
        },
        close() {
            rl.close();
        }
    };
}

async function promptFilters(ask, command) {
    const options = {};
    for (const flag of command.filters) {
        const answer = await ask(`${flag} (Enter to skip): `);
        if (answer == null) break;
        const trimmed = answer.trim();
        if (trimmed) options[flag] = trimmed;
    }
    return options;
}

function isAffirmative(answer) {
    if (answer == null) return false;
    const trimmed = answer.trim().toLowerCase();
    return trimmed === 'y' || trimmed === 'yes';
}

async function runPostCloudBbs({ confirmed, ask = null }) {
    const settings = cloudBbsSettings();
    if (!settings.token) {
        stderr.write('Set CLOUDBBS_TOKEN in the environment or .env\n');
        return 2;
    }

    const result = await postCloudBbs({
        settings,
        adminKey: process.env.RATE_NINJA_ADMIN_API_KEY,
        source: baseUrl(),
        confirm: confirmed ? undefined : async byteLength => {
            const prompt =
                `Replace the announcement on ${settings.url}/${settings.project} ` +
                `with ${byteLength} bytes? [y/N] `;
            return isAffirmative(ask ? await ask(prompt) : null);
        }
    });
    if (result.cancelled) {
        stdout.write('Cancelled.\n');
        return 0;
    }
    if (!result.ok) {
        stderr.write(`${result.cliMessage}\n`);
        return 1;
    }
    stdout.write(
        `Posted to ${settings.project}: version ${result.version ?? '?'}, updatedAt ${result.updatedAt ?? '?'}\n`
    );
    return 0;
}

function compactName(value) {
    return String(value || '').toLowerCase().replace(/\s+/g, '');
}

function isSamplePreset(user) {
    const names = [compactName(user.displayName), compactName(user.username)];
    const firstWord = String(user.displayName || '').trim().split(/\s+/)[0].toLowerCase();
    return SAMPLE_PRESETS.some(target => names.includes(target) || firstWord === target);
}

function sampleLabel(user) {
    return `${user.displayName || user.username} (${user.username})`;
}

async function adminFetch(pathname, { method = 'GET', body } = {}) {
    const key = process.env.RATE_NINJA_ADMIN_API_KEY;
    let response;
    try {
        response = await fetch(new URL(pathname, `${baseUrl()}/`), {
            method,
            headers: {
                'X-Admin-API-Key': key,
                ...(body === undefined ? {} : { 'content-type': 'application/json' })
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return { ok: false, status: 0, body: { error: message } };
    }
    const text = await response.text();
    let payload;
    try {
        payload = text ? JSON.parse(text) : {};
    } catch {
        payload = { error: 'invalid_response' };
    }
    return { ok: response.ok, status: response.status, body: payload };
}

function sampleError(result) {
    if (result.body && typeof result.body.error === 'string' && result.body.error) return result.body.error;
    if (result.status) return `request failed (${result.status})`;
    return 'request_failed';
}

async function pickSampleUsers(customers, ask) {
    const selected = new Set(customers.filter(isSamplePreset).map(user => user.id));
    while (true) {
        customers.forEach((user, index) => {
            const mark = selected.has(user.id) ? 'x' : ' ';
            stdout.write(`${index + 1}. [${mark}] ${sampleLabel(user)} — ${user.companyName}\n`);
        });
        const answer = await ask('Toggle numbers (comma-separated), or Enter to accept: ');
        if (answer == null) return null;
        const trimmed = answer.trim();
        if (!trimmed) return customers.filter(user => selected.has(user.id));
        let valid = false;
        for (const part of trimmed.split(/[\s,]+/)) {
            if (!part) continue;
            const index = Number(part);
            if (!Number.isInteger(index) || index < 1 || index > customers.length) continue;
            valid = true;
            const id = customers[index - 1].id;
            if (selected.has(id)) selected.delete(id);
            else selected.add(id);
        }
        if (!valid) stdout.write('Enter list numbers separated by commas.\n');
    }
}

function printSamplePreview(plans) {
    const labels = {
        lowball: 'lowball',
        regular: 'regular',
        no_booking: 'no booking',
        slots_over_skip: 'over limit (skip)',
        slots_over_accept: 'over limit (accept max)'
    };
    for (const plan of plans) {
        stdout.write(`${sampleLabel(plan)} — ${plan.companyName}\n`);
        for (const agent of plan.agents) {
            const booking = agent.allowBookingRequest ? 'booking on' : 'booking off';
            const ceiling = agent.allowBookingRequest ? ` ceiling ${agent.priceMax}` : '';
            const slots = agent.acceptMaxSlots === undefined ? '' : ` ${agent.bookingSlots} slots`;
            stdout.write(
                `  ${labels[agent.sampleKind] || agent.sampleKind}  ${agent.originPort} → ${agent.destinationPort}  ` +
                `${agent.sailingDate}  ${agent.containerType}  ${booking}${slots}${ceiling}\n`
            );
        }
    }
}

function laneCsvName(username, today) {
    const safe = String(username || '').replace(/[^A-Za-z0-9._-]/g, '') || 'user';
    return `swarm-lanes-${safe}-${today}.csv`;
}

function defaultLaneCsvPath(filename) {
    const downloads = path.resolve(os.homedir(), 'Downloads');
    return fs.statSync(downloads, { throwIfNoEntry: false })?.isDirectory()
        ? path.join(downloads, filename)
        : filename;
}

async function pickLaneUser(customers, ask) {
    customers.forEach((user, index) => {
        stdout.write(`${index + 1}. ${sampleLabel(user)} — ${user.companyName}\n`);
    });
    while (true) {
        const answer = await ask('User number (Enter to cancel): ');
        if (answer == null || answer.trim() === '') return null;
        const index = Number(answer.trim());
        if (!Number.isInteger(index) || index < 1 || index > customers.length) {
            stdout.write('Enter a list number.\n');
            continue;
        }
        return customers[index - 1];
    }
}

async function runLaneCsv({ ask = null, userId = null, seed = null, out = null, json = false } = {}) {
    let chosenId = userId;
    if (!chosenId) {
        const listed = await adminFetch('/api/admin/v1/managed-agents/customers');
        if (!listed.ok) {
            stderr.write(`${sampleError(listed)}\n`);
            return 1;
        }
        const customers = Array.isArray(listed.body.customers) ? listed.body.customers : [];
        const chosen = await pickLaneUser(customers, ask);
        if (!chosen) return 0;
        chosenId = chosen.id;
    }
    const params = new URLSearchParams({ userId: chosenId });
    if (seed) params.set('seed', seed);
    const result = await adminFetch(`/api/admin/v1/swarm/lane-samples?${params}`);
    if (!result.ok) {
        stderr.write(`${sampleError(result)}\n`);
        return 1;
    }
    const body = result.body || {};
    if (typeof body.csv !== 'string' || typeof body.username !== 'string' || typeof body.today !== 'string') {
        stderr.write('The sample response was incomplete.\n');
        return 1;
    }
    let outPath;
    try {
        const filename = laneCsvName(body.username, body.today);
        outPath = out === null ? defaultLaneCsvPath(filename) : (out || filename);
        fs.writeFileSync(outPath, body.csv);
    } catch (error) {
        const message = error && error.message ? error.message : String(error);
        stderr.write(`${message}\n`);
        return 1;
    }
    if (json) {
        const printed = { ...body, path: outPath };
        delete printed.csv;
        stdout.write(`${JSON.stringify(printed)}\n`);
        return 0;
    }
    stdout.write(`${outPath}\n`);
    stdout.write(`seed ${body.seed}\n`);
    const lanes = Array.isArray(body.lanes) ? body.lanes : [];
    lanes.forEach((lane, index) => {
        const slots = lane.slots === '' || lane.slots == null ? 'none' : lane.slots;
        const limit = lane.laneMaxSlots == null ? 'none' : lane.laneMaxSlots;
        stdout.write(
            `${index + 1}. ${lane.kind}  ${lane.priority}  ${lane.originPort} → ${lane.destinationPort}  ` +
            `${lane.sailingDate}  ${lane.containerType}  slots ${slots}  lane limit ${limit}\n`
        );
    });
    const suggested = body.suggested || {};
    stdout.write(`Total slots cap: ${suggested.totalSlotsCap}\n`);
    stdout.write(`Total spend cap (USD): ${suggested.totalSpendCap}\n`);
    return 0;
}

async function runSampleAgents({ confirmed, ask = null, userIds = [], json = false }) {
    const listed = await adminFetch('/api/admin/v1/managed-agents/customers');
    if (!listed.ok) {
        stderr.write(`${listed.status || ''} ${sampleError(listed)}\n`.trim() + '\n');
        return 1;
    }
    const customers = Array.isArray(listed.body.customers) ? listed.body.customers : [];
    let chosen;
    let failed = false;
    if (userIds.length > 0) {
        const byId = new Map(customers.map(user => [user.id, user]));
        chosen = [];
        for (const id of userIds) {
            const user = byId.get(id);
            if (!user) {
                failed = true;
                stderr.write(`${id}: not an active customer user\n`);
                continue;
            }
            chosen.push(user);
        }
    } else if (ask) {
        chosen = await pickSampleUsers(customers, ask);
        if (chosen == null) return 0;
    } else {
        chosen = customers.filter(isSamplePreset);
    }
    if (chosen.length === 0 && !failed) {
        stdout.write('No customers selected.\n');
        return 0;
    }

    const plans = [];
    for (const user of chosen) {
        const preview = await adminFetch(
            `/api/admin/v1/managed-agents/samples?userId=${encodeURIComponent(user.id)}`
        );
        if (!preview.ok) {
            failed = true;
            stderr.write(`${sampleLabel(user)}: ${sampleError(preview)}\n`);
            continue;
        }
        plans.push(preview.body);
    }
    if (plans.length === 0) return 1;

    if (json && !confirmed) {
        stdout.write(`${JSON.stringify({ preview: plans })}\n`);
    } else if (!json) {
        printSamplePreview(plans);
    }
    if (!confirmed) {
        if (!ask) {
            stderr.write('Not created. Re-run with --yes to queue these agents.\n');
            return failed ? 1 : 0;
        }
        const answer = await ask('Queue these sample agents? [y/N] ');
        if (!isAffirmative(answer)) {
            stdout.write('Cancelled.\n');
            return failed ? 1 : 0;
        }
    }

    const results = [];
    for (const plan of plans) {
        const created = await adminFetch('/api/admin/v1/managed-agents/samples', {
            method: 'POST',
            body: { userId: plan.userId, seed: plan.seed }
        });
        if (!created.ok) {
            failed = true;
            const message = sampleError(created);
            stderr.write(`${sampleLabel(plan)}: ${message}\n`);
            results.push({ userId: plan.userId, agentIds: [], error: message });
            continue;
        }
        const agentIds = Array.isArray(created.body.agents) ? created.body.agents.map(agent => agent.id) : [];
        if (!json) stdout.write(`${sampleLabel(plan)}: ${agentIds.join(', ')}\n`);
        results.push({ userId: plan.userId, agentIds, error: null });
    }
    if (json) stdout.write(`${JSON.stringify({ results })}\n`);
    return failed ? 1 : 0;
}

function benchmarkRateCell(value, rowNumber, field) {
    const text = String(value ?? '').trim();
    if (!text) return null;
    if (!/^\d+(?:\.\d+)?$/.test(text)) {
        throw new Error(`Benchmark CSV row ${rowNumber}: ${field} must be empty or a number`);
    }
    return Number(text);
}

function readBenchmarkCsv(filePath) {
    let buffer;
    try {
        buffer = fs.readFileSync(filePath);
    } catch (error) {
        throw new Error(`Could not read benchmark CSV: ${error.message}`);
    }
    let table;
    try {
        table = parse(buffer, { bom: true, skip_empty_lines: true, relax_column_count: false });
    } catch (error) {
        throw new Error(`Could not read benchmark CSV: ${error.message}`);
    }
    if (!table.length) throw new Error('Benchmark CSV is empty.');
    const header = table[0].map(cell => String(cell ?? ''));
    if (header.length !== BENCHMARK_HEADER.length || header.some((cell, index) => cell !== BENCHMARK_HEADER[index])) {
        throw new Error(`Benchmark CSV header must be ${BENCHMARK_HEADER.join(',')}`);
    }
    return table.slice(1).map((cells, index) => {
        const rowNumber = index + 2;
        if (cells.length !== BENCHMARK_HEADER.length) {
            throw new Error(`Benchmark CSV row ${rowNumber} must have ${BENCHMARK_HEADER.length} columns`);
        }
        const row = {
            originPort: String(cells[0] ?? '').trim(),
            destinationPort: String(cells[1] ?? '').trim(),
            asOf: String(cells[5] ?? '').trim(),
            source: String(cells[6] ?? '')
        };
        BENCHMARK_RATE_FIELDS.forEach((field, offset) => {
            row[field] = benchmarkRateCell(cells[offset + 2], rowNumber, field);
        });
        return row;
    });
}

function printBenchmarkList(rows, showCount = true) {
    if (!Array.isArray(rows) || rows.length === 0) {
        if (showCount) stdout.write('No rate benchmarks.\n');
        return;
    }
    for (const row of rows) {
        const rates = BENCHMARK_RATE_FIELDS.map(field => `${field} ${row[field] ?? 'null'}`).join(', ');
        stdout.write(`${row.originPort} -> ${row.destinationPort}: ${rates}, ${row.asOf}, ${row.source}\n`);
    }
    if (showCount) stdout.write(`${rows.length} rate ${rows.length === 1 ? 'benchmark' : 'benchmarks'}\n`);
}

function newestBenchmarkCsv() {
    const directory = path.resolve(os.homedir(), 'Downloads');
    let entries;
    try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    }
    let newest = null;
    for (const entry of entries) {
        if (!entry.isFile() || !BENCHMARK_FILENAME.test(entry.name)) continue;
        const file = path.join(directory, entry.name);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        if (!newest || stat.mtimeMs > newest.mtime || (stat.mtimeMs === newest.mtime && file > newest.file)) {
            newest = { file, mtime: stat.mtimeMs };
        }
    }
    return newest?.file ?? null;
}

function noBenchmarkCsv() {
    stderr.write('No rate-benchmarks-*.csv file found in Downloads. Use --file PATH to specify a file.\n');
    return 1;
}

function runBenchmarkView(file = null) {
    try {
        const chosen = file ?? newestBenchmarkCsv();
        if (!chosen) return noBenchmarkCsv();
        const rows = readBenchmarkCsv(chosen);
        const dates = [...new Set(rows.map(row => row.asOf))].sort();
        stdout.write(`${chosen}\nAs Of: ${dates.join(', ') || 'none'}\n${rows.length} ${rows.length === 1 ? 'row' : 'rows'}\n`);
        printBenchmarkList(rows, false);
        return 0;
    } catch (error) {
        stderr.write(`${error.message}\n`);
        return 1;
    }
}

async function readBenchmarkLanes() {
    const command = findCommand('rate-date-ranges');
    const lanes = [];
    let pages = 1;
    for (let page = 1; page <= pages; page += 1) {
        const result = await adminFetch(`${command.path}?page=${page}&pageSize=100`);
        if (!result.ok) throw new Error(`Rate date ranges: ${sampleError(result)}`);
        const { data, meta } = result.body ?? {};
        if (!Array.isArray(data) || !Number.isSafeInteger(meta?.total) || meta.total < 0
            || !Number.isInteger(meta.pageSize) || meta.pageSize <= 0 || meta.page !== page) {
            throw new Error('The rate date ranges response was incomplete.');
        }
        const expected = Math.min(meta.pageSize, Math.max(0, meta.total - (page - 1) * meta.pageSize));
        if (data.length !== expected) throw new Error('The rate date ranges response was incomplete.');
        if (data.some(row => typeof row?.originPort !== 'string' || typeof row.destinationPort !== 'string')) {
            throw new Error('The rate date ranges response contained an invalid lane.');
        }
        lanes.push(...data);
        pages = Math.ceil(meta.total / meta.pageSize);
    }
    return lanes;
}

function writeBenchmarkCsv(out, rows) {
    const directory = fs.mkdtempSync(path.join(path.dirname(path.resolve(out)), '.rate-benchmarks-'));
    try {
        const staging = path.join(directory, 'benchmarks.csv');
        fs.writeFileSync(staging, benchmarkCsv(rows));
        fs.renameSync(staging, out);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

async function runBenchmarkDownload({ filePath = null, json = false } = {}) {
    const sourceUrl = benchmarkSourceUrl(process.env.RATE_BENCHMARK_SOURCE_URL);
    if (!sourceUrl) {
        stderr.write('Set RATE_BENCHMARK_SOURCE_URL to a valid HTTPS address without credentials.\n');
        return 2;
    }
    requireAdminKey();
    try {
        const lanes = await readBenchmarkLanes();
        const sourceName = process.env.RATE_BENCHMARK_SOURCE_NAME?.trim() || 'market index';
        const { rows, asOf, mapped, skipped } = await downloadBenchmarks({ lanes, sourceUrl, sourceName });
        const enoughRows = benchmarkDownloadAccepted({ rows, mapped });
        const out = enoughRows ? (filePath ?? defaultLaneCsvPath(`rate-benchmarks-${asOf}.csv`)) : null;
        if (out) writeBenchmarkCsv(out, rows);

        const written = enoughRows ? rows.length : 0;
        if (json) {
            stdout.write(`${JSON.stringify({ path: out, written, skipped })}\n`);
        } else {
            if (out) stdout.write(`${out}\n`);
            stdout.write(`Wrote ${written} ${written === 1 ? 'lane' : 'lanes'}.\n`);
            stdout.write(
                `Skipped: ${skipped.noMapping} no mapping, ${skipped.pageNotFound} page not found, `
                + `${skipped.noFigures} no figures, ${skipped.invalidFigures} figures failed the check.\n`
            );
        }
        if (!enoughRows) {
            if (mapped === 0) stderr.write('No current lanes have both ports mapped. No benchmark CSV was written.\n');
            else stderr.write(`Only ${rows.length} of ${mapped} mapped lanes yielded valid figures. `
                + 'The benchmark page layout may have changed. No benchmark CSV was written.\n');
            return 1;
        }
        return 0;
    } catch (error) {
        stderr.write(`${error.message}\n`);
        return 1;
    }
}

async function runRateBenchmarks({ file = null, confirmed = false, json = false, ask = null } = {}) {
    if (!file) {
        const listed = await adminFetch('/api/admin/v1/data/rate-benchmarks');
        if (!listed.ok || !Array.isArray(listed.body?.rows)) {
            stderr.write(`Rate benchmarks: ${sampleError(listed)}\n`);
            return 1;
        }
        if (json) stdout.write(`${JSON.stringify(listed.body)}\n`);
        else printBenchmarkList(listed.body.rows);
        return 0;
    }
    let rows;
    try {
        rows = readBenchmarkCsv(file);
    } catch (error) {
        stderr.write(`${error.message}\n`);
        return 1;
    }
    const noun = rows.length === 1 ? 'benchmark' : 'benchmarks';
    if (!json) stdout.write(`${rows.length} rate ${noun}\n`);
    if (!confirmed) {
        const answer = ask ? await ask(`Load ${rows.length} rate ${noun}? [y/N] `) : null;
        if (!isAffirmative(answer)) {
            stdout.write('Cancelled.\n');
            return 0;
        }
    }
    const loaded = await adminFetch('/api/admin/v1/data/rate-benchmarks', { method: 'PUT', body: { rows } });
    if (!loaded.ok) {
        const row = Number.isInteger(loaded.body?.row) ? ` row ${loaded.body.row}` : '';
        stderr.write(`Rate benchmarks${row}: ${loaded.body?.message || sampleError(loaded)}\n`);
        return 1;
    }
    if (json) stdout.write(`${JSON.stringify(loaded.body)}\n`);
    else stdout.write(`Loaded ${loaded.body.rowCount} rate ${loaded.body.rowCount === 1 ? 'benchmark' : 'benchmarks'}.\n`);
    return 0;
}

async function refreshBenchmarksBeforeBuild({ json = false } = {}) {
    const sourceUrl = benchmarkSourceUrl(process.env.RATE_BENCHMARK_SOURCE_URL);
    if (!sourceUrl) {
        stderr.write('Set RATE_BENCHMARK_SOURCE_URL to a valid HTTPS address without credentials. '
            + 'Benchmarks were not loaded.\n');
        return false;
    }
    try {
        const lanes = await readBenchmarkLanes();
        const sourceName = process.env.RATE_BENCHMARK_SOURCE_NAME?.trim() || 'market index';
        const downloaded = await downloadBenchmarks({ lanes, sourceUrl, sourceName });
        if (!benchmarkDownloadAccepted(downloaded)) {
            const { rows, mapped } = downloaded;
            const reason = mapped === 0
                ? 'No current lanes have both ports mapped.'
                : `Only ${rows.length} of ${mapped} mapped lanes yielded valid figures. `
                    + 'The benchmark page layout may have changed.';
            stderr.write(`${reason} Benchmarks were not loaded.\n`);
            return false;
        }
        const loaded = await adminFetch('/api/admin/v1/data/rate-benchmarks', {
            method: 'PUT',
            body: { rows: downloaded.rows }
        });
        if (!loaded.ok) {
            const row = Number.isInteger(loaded.body?.row) ? ` row ${loaded.body.row}` : '';
            stderr.write(`Rate benchmarks${row}: ${loaded.body?.message || sampleError(loaded)}. `
                + 'Benchmarks were not loaded.\n');
            return false;
        }
        const count = loaded.body.rowCount;
        const output = json ? stderr : stdout;
        output.write(`Loaded ${count} rate ${count === 1 ? 'benchmark' : 'benchmarks'}.\n`);
        return true;
    } catch (error) {
        stderr.write(`${error.message} Benchmarks were not loaded.\n`);
        return false;
    }
}

async function runAutoPullForward({ confirmed = false, json = false } = {}) {
    const method = confirmed ? 'POST' : 'GET';
    const result = await adminFetch('/api/admin/v1/data/auto-pull-forward', { method });
    if (!result.ok || !Array.isArray(result.body?.owners)) {
        stderr.write(`Automatic pull-forward: ${sampleError(result)}\n`);
        return null;
    }
    const { today, owners } = result.body;
    if (json) {
        stdout.write(`${JSON.stringify(result.body)}\n`);
    } else {
        stdout.write(`Automatic pull-forward ${confirmed ? 'result' : 'plan'} (${today} UTC)\n`);
        if (!owners.length) stdout.write('No contract owners.\n');
        for (const owner of owners) {
            if (owner.status === 'skipped' || owner.status === 'failed') {
                stdout.write(`${owner.ownerId}: ${owner.status} (${owner.reason})\n`);
                continue;
            }
            const rangeText = range => `${range.start} to ${range.end}`;
            const countText = data => `${data.copied} copied, ${data.replaced} replaced`
                + (data.operationId ? ` (operation ${data.operationId})` : '');
            stdout.write(`${owner.ownerId}: ${owner.status}, anchor ${owner.anchorDate}\n`);
            stdout.write(`  Rates ${rangeText(owner.window)}: ${countText(owner.rates)}\n`);
            if (owner.benchmarks) {
                const kept = owner.benchmarks.lanesKept || {};
                stdout.write(
                    `  Benchmarks: ${owner.benchmarks.lanesPriced} priced, ` +
                    `${kept.none ?? 0} kept (none), ${kept.tooOld ?? 0} kept (too old), ` +
                    `oldest ${owner.benchmarks.oldestAsOf || 'none'}\n`
                );
            }
            const sailingRange = owner.fillRange ? rangeText(owner.fillRange) : owner.sailings.reason;
            stdout.write(`  Sailings ${sailingRange}: ${countText(owner.sailings)}\n`);
        }
    }
    return owners;
}

async function runMenu() {
    const prompter = createPrompter();
    try {
        while (true) {
            printMenu();
            const choiceRaw = await prompter.ask('Choice: ');
            if (choiceRaw == null) return;
            const choice = choiceRaw.trim();
            if (!choice) continue;
            if (
                choice === String(QUIT_MENU_INDEX) ||
                choice.toLowerCase() === 'quit' ||
                choice.toLowerCase() === 'q'
            ) {
                return;
            }
            if (choice === String(CLOUDBBS_MENU_INDEX)) {
                await runPostCloudBbs({ confirmed: false, ask: prompter.ask });
                continue;
            }
            if (choice === String(CLIENT_AGENT_MENU_INDEX)) {
                await runClientAgent({ confirmed: false, ask: prompter.ask });
                continue;
            }
            if (choice === String(MANAGED_AGENT_PROMPTS_MENU_INDEX)) {
                await previewManagedAgentPrompts({ baseUrl: baseUrl() });
                continue;
            }
            if (choice === String(MANAGED_AGENTS_RUN_MENU_INDEX)) {
                await runManagedAgents({ ask: prompter.ask });
                continue;
            }
            if (choice === String(SAMPLE_AGENTS_MENU_INDEX)) {
                await runSampleAgents({ confirmed: false, ask: prompter.ask });
                continue;
            }
            if (choice === String(LANE_CSV_MENU_INDEX)) {
                await runLaneCsv({ ask: prompter.ask });
                continue;
            }
            if (choice === String(AUTO_PULL_FORWARD_MENU_INDEX)) {
                const plan = await runAutoPullForward();
                if (plan && isAffirmative(await prompter.ask('Pull rates and sailings forward? [y/N] '))) {
                    await runAutoPullForward({ confirmed: true });
                }
                continue;
            }
            if (choice === String(RATE_BENCHMARKS_MENU_INDEX)) {
                const latest = newestBenchmarkCsv();
                const answer = await prompter.ask(latest ? `Benchmark CSV path: [${latest}] ` : 'Benchmark CSV path: ');
                const file = answer == null ? null : answer.trim() || latest;
                if (file) await runRateBenchmarks({ file, ask: prompter.ask });
                continue;
            }
            if (choice === String(BENCHMARK_DOWNLOAD_MENU_INDEX)) {
                await runBenchmarkDownload();
                continue;
            }
            if (choice === String(BENCHMARK_VIEW_MENU_INDEX)) {
                runBenchmarkView();
                continue;
            }
            const index = Number(choice);
            const command = Number.isInteger(index) && index >= 1 && index <= COMMANDS.length
                ? COMMANDS[index - 1]
                : findCommand(choice);
            if (!command) {
                stdout.write('Unknown choice.\n');
                continue;
            }
            const options = await promptFilters(prompter.ask, command);
            // Print errors but keep the interactive session open.
            await runCommand(command, options);
        }
    } finally {
        prompter.close();
    }
}

async function main() {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.mode === 'client-agent') {
        process.exit(await runClientAgent({ confirmed: Boolean(parsed.yes) }));
    }
    if (parsed.mode === 'rate-benchmarks-download') {
        process.exitCode = await runBenchmarkDownload(parsed);
        return;
    }
    if (parsed.mode === 'rate-benchmarks-view') {
        process.exitCode = runBenchmarkView(parsed.filePath);
        return;
    }
    requireAdminKey();
    if (parsed.mode === 'auto-pull-forward') {
        const refreshFailed = parsed.refreshBenchmarks
            ? !(await refreshBenchmarksBeforeBuild({ json: parsed.json }))
            : false;
        const owners = await runAutoPullForward({ confirmed: parsed.yes, json: parsed.json });
        const buildFailed = !owners || owners.some(owner => owner.status === 'failed');
        process.exitCode = refreshFailed || buildFailed ? 1 : 0;
        return;
    }
    if (parsed.mode === 'rate-benchmarks') {
        let file = parsed.file;
        if (parsed.latest) {
            file = newestBenchmarkCsv();
            if (!file) {
                process.exitCode = noBenchmarkCsv();
                return;
            }
            const output = parsed.json ? stderr : stdout;
            output.write(`Using benchmark CSV: ${file}\n`);
        }
        const prompter = file && !parsed.yes ? createPrompter() : null;
        try {
            process.exitCode = await runRateBenchmarks({
                file,
                confirmed: parsed.yes,
                json: parsed.json,
                ask: prompter?.ask
            });
        } finally {
            prompter?.close();
        }
        return;
    }
    if (parsed.mode === 'managed-agent-prompts') {
        process.exitCode = await previewManagedAgentPrompts({ baseUrl: baseUrl(), json: parsed.json });
        return;
    }
    if (parsed.mode === 'swarm-lane-csv') {
        process.exitCode = await runLaneCsv({
            userId: parsed.userId,
            seed: parsed.seed,
            out: parsed.out,
            json: parsed.json
        });
        return;
    }
    if (parsed.mode === 'managed-agents-samples') {
        process.exitCode = await runSampleAgents({
            confirmed: Boolean(parsed.yes),
            userIds: parsed.userIds,
            json: parsed.json
        });
        return;
    }
    if (parsed.mode === 'managed-agents-run') {
        const prompter = parsed.yes ? null : createPrompter();
        try {
            process.exitCode = await runManagedAgents({ confirmed: parsed.yes, ask: prompter?.ask });
        } finally {
            prompter?.close();
        }
        return;
    }
    if (parsed.mode === 'list') {
        printMenu();
        process.exit(0);
    }
    if (parsed.mode === 'post-cloudbbs') {
        if (!parsed.yes) {
            stderr.write('post-cloudbbs requires --yes\n');
            process.exit(2);
        }
        process.exit(await runPostCloudBbs({ confirmed: true }));
    }
    if (parsed.mode === 'once') {
        process.exit(await runCommand(parsed.command, parsed.options));
    }
    await runMenu();
    process.exit(0);
}

main().catch(error => {
    const message = error && error.message ? error.message : String(error);
    stderr.write(`${message}\n`);
    process.exit(1);
});
