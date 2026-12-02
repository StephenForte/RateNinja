import { csvField } from './lane-csv.js';

const COLUMNS = [
    '#',
    'Rate Type',
    'Origin',
    'Destination',
    'Sailing Date',
    'Container',
    'Priority',
    'Search',
    'Price USD',
    'Booking',
    'Slots Requested',
    'Booking Request Id',
    'Result'
];

const FORMULA_START = /^[=+\-@\t\r]/;

export function latestAgent(agents, position, role) {
    let chosen = null;
    for (const agent of agents) {
        if (agent.role !== role || agent.lanePosition !== position) continue;
        if (!chosen || Number(agent.attempt) > Number(chosen.attempt)) chosen = agent;
    }
    return chosen;
}

export function searchLabel(agent, runStatus) {
    if (!agent) return runStatus === 'running' ? 'Waiting' : 'Not searched';
    if (agent.status === 'running') return 'Searching';
    if (agent.status === 'completed') return agent.rateId ? 'Rate found' : 'No rate';
    if (agent.status === 'failed') return 'Failed';
    if (agent.status === 'cancelled') return 'Cancelled';
    return '';
}

export function bookingLabel(lane, agent) {
    if (lane.allowBookingRequest !== true) return { text: 'Not allowed', link: false };
    if (!agent) return { text: 'Not attempted', link: false };
    if (agent.bookingRequestId) {
        const slots = agent.slots == null ? '0' : String(agent.slots);
        return { text: `Requested, ${slots} slots`, link: true };
    }
    if (agent.status === 'running') return { text: 'Booking', link: false };
    if (agent.status === 'completed') return { text: 'Not booked', link: false };
    if (agent.status === 'failed') return { text: 'Failed', link: false };
    if (agent.status === 'cancelled') return { text: 'Cancelled', link: false };
    return { text: '', link: false };
}

export function refusalWords(reason) {
    if (reason === 'slots_cap') return 'total slots cap reached';
    if (reason === 'spend_cap') return 'total spend cap reached';
    if (reason === 'price_out_of_range') return 'price outside your range';
    return 'booking was refused';
}

const FINISHED = new Set(['completed', 'failed', 'cancelled']);
const STATE_WORDS = { waiting: 'waiting', active: 'in progress', done: 'done', stopped: 'stopped' };

function isFinished(agent) {
    return FINISHED.has(agent?.status);
}

function laneRefused(run, position) {
    const rows = Array.isArray(run?.refusedBookings) ? run.refusedBookings : [];
    return rows.some(row => row && row.lanePosition === position);
}

export function runSteps(run) {
    const lanes = Array.isArray(run?.lanes) ? run.lanes : [];
    const agents = Array.isArray(run?.agents) ? run.agents : [];
    const status = run?.status;
    const total = lanes.length;
    let searched = 0;
    let bookable = 0;
    let bookingsTried = 0;
    let refusedLanes = 0;
    for (const lane of lanes) {
        const firstSearchFinished = agents.some(agent => agent.role === 'search'
            && agent.lanePosition === lane.position
            && Number(agent.attempt) === 1
            && isFinished(agent));
        if (firstSearchFinished) searched += 1;
        const search = latestAgent(agents, lane.position, 'search');
        if (lane.allowBookingRequest === true && search?.status === 'completed' && search.rateId) {
            bookable += 1;
            const booking = latestAgent(agents, lane.position, 'booking');
            // A retry after an agent starts stores already_booked or
            // booking_agent_already_started. That lane was booked, not refused.
            const refused = !booking && laneRefused(run, lane.position);
            if (isFinished(booking) || refused) bookingsTried += 1;
            if (refused) refusedLanes += 1;
        }
    }
    const secondSearches = agents.filter(agent => agent.role === 'search' && Number(agent.attempt) === 2);
    const secondFinished = secondSearches.filter(isFinished).length;
    const runningSearches = agents.filter(agent => agent.role === 'search' && agent.status === 'running').length;
    const runningBookings = agents.filter(agent => agent.role === 'booking' && agent.status === 'running').length;
    const bookingAgent = agents.some(agent => agent.role === 'booking');
    const bookingStep = lanes.some(lane => lane.allowBookingRequest === true);
    // A failed, cancelled, or interrupted run closes any agent that was still running,
    // giving it the run's finish time. Those rows are finished in the count, and the
    // step they belonged to was in progress.
    const closedStatus = status === 'cancelled' ? 'cancelled' : 'failed';
    const runEnded = status === 'failed' || status === 'cancelled' || status === 'interrupted';
    const closedByRun = agent => runEnded
        && agent.status === closedStatus
        && run.finishedAt != null
        && agent.finishedAt === run.finishedAt;
    const firstClosed = agents.some(agent => agent.role === 'search' && Number(agent.attempt) === 1 && closedByRun(agent));
    const searchDone = searched === total && !firstClosed;
    const bookingLive = runningBookings > 0 || agents.some(agent => agent.role === 'booking' && closedByRun(agent));

    const settle = state => {
        if (runEnded) return state === 'active' ? 'stopped' : state;
        if (status === 'completed' && state === 'active') return 'done';
        return state;
    };

    const steps = [{
        label: 'Search lanes',
        detail: `${searched} of ${total}`,
        state: settle(searchDone ? 'done' : 'active')
    }];
    if (secondSearches.length >= 1) {
        const running = secondSearches.some(agent => agent.status === 'running' || closedByRun(agent));
        steps.push({
            label: 'Second searches',
            detail: `${secondFinished} of ${secondSearches.length}`,
            state: settle(running ? 'active' : 'done')
        });
    }
    if (bookingStep) {
        let state = 'active';
        if (status === 'completed' || (bookable >= 1 && bookingsTried === bookable && !bookingLive)) state = 'done';
        else if (!searchDone && !bookingAgent) state = 'waiting';
        const counted = `${bookingsTried} of ${bookable}`;
        const detail = bookable === 0 && searchDone
            ? 'no lane has a rate to book'
            : refusedLanes > 0 ? `${counted}, ${refusedLanes} refused` : counted;
        steps.push({ label: 'Request bookings', detail, state: settle(state) });
    }
    steps.push({
        label: 'Summary',
        detail: '',
        state: status === 'completed' ? 'done' : 'waiting'
    });

    let now = null;
    if (status === 'running') {
        const parts = [];
        if (runningSearches > 0) {
            parts.push(`Searching ${runningSearches} ${runningSearches === 1 ? 'lane' : 'lanes'}`);
        }
        if (runningBookings > 0) {
            parts.push(`Booking ${runningBookings} ${runningBookings === 1 ? 'lane' : 'lanes'}`);
        }
        now = parts.length ? parts.join(', ') : 'Master agent is deciding the next step';
    }

    const bar = !searchDone || !bookingStep || bookable === 0
        ? { label: `Searched ${searched} of ${total} lanes`, value: Math.min(searched, total), max: total }
        : {
            label: `Bookings tried ${bookingsTried} of ${bookable} lanes`,
            value: Math.min(bookingsTried, bookable),
            max: bookable
        };
    const progress = laneProgress(run);
    return {
        steps: steps.map(step => ({ ...step, stateWord: STATE_WORDS[step.state] })),
        now,
        bar,
        counts: [
            ...Object.entries(progress.counts).map(([name, count]) => `${name} ${count}`),
            `Bookings requested ${progress.bookingsRequested}`
        ]
    };
}

export function laneProgress(run) {
    const lanes = Array.isArray(run?.lanes) ? run.lanes : [];
    const agents = Array.isArray(run?.agents) ? run.agents : [];
    const counts = { Searching: 0, Waiting: 0, 'Rate found': 0, 'No rate': 0, Failed: 0 };
    let searched = 0;
    let bookingsRequested = 0;
    for (const lane of lanes) {
        const search = latestAgent(agents, lane.position, 'search');
        const label = searchLabel(search, run.status);
        if (Object.hasOwn(counts, label)) counts[label] += 1;
        if (['completed', 'failed', 'cancelled'].includes(search?.status)) searched += 1;
        const booking = latestAgent(agents, lane.position, 'booking');
        // Count a recorded request even when lane policy masks it in the table.
        if (bookingLabel(lane, booking).link || booking?.bookingRequestId) bookingsRequested += 1;
    }
    return { total: lanes.length, searched, counts, bookingsRequested };
}

export function resultText(searchAgent, bookingAgent) {
    const search = searchAgent && searchAgent.report ? String(searchAgent.report) : '';
    const booking = bookingAgent && bookingAgent.report ? String(bookingAgent.report) : '';
    if (search && booking) return `${search}\n${booking}`;
    return search || booking;
}

function plainPrice(agent) {
    if (!agent || agent.price == null || agent.price === '') return '';
    return String(agent.price);
}

function bookingFields(agent) {
    if (!agent || !agent.bookingRequestId) return ['', ''];
    const slots = agent.slots == null || agent.slots === '' ? '' : String(agent.slots);
    return [slots, String(agent.bookingRequestId)];
}

function guardField(value) {
    const text = value == null ? '' : String(value);
    return FORMULA_START.test(text) ? `'${text}` : text;
}

function csvCell(value) {
    return csvField(guardField(value));
}

function latestRefusal(run, position) {
    const rows = Array.isArray(run?.refusedBookings) ? run.refusedBookings : [];
    let chosen = null;
    for (const row of rows) {
        if (row && row.lanePosition === position) chosen = row;
    }
    return chosen;
}

function csvBookingText(lane, booking, run) {
    const text = bookingLabel(lane, booking).text;
    if (text !== 'Not attempted') return text;
    const refusal = latestRefusal(run, lane.position);
    if (!refusal) return text;
    return `Not booked: ${refusalWords(refusal.reason)}`;
}

function laneRow(lane, run, agents) {
    const search = latestAgent(agents, lane.position, 'search');
    const booking = latestAgent(agents, lane.position, 'booking');
    const [slots, bookingRequestId] = bookingFields(booking);
    const values = [
        lane.position == null ? '' : String(lane.position),
        lane.rateType || '',
        lane.originPort || '',
        lane.destinationPort || '',
        lane.sailingDate || '',
        lane.containerType || '',
        lane.priority || '',
        searchLabel(search, run.status),
        plainPrice(search),
        csvBookingText(lane, booking, run),
        slots,
        bookingRequestId,
        resultText(search, booking)
    ];
    return values.map(csvCell).join(',');
}

export function laneResultsCsv(run) {
    const lanes = Array.isArray(run && run.lanes) ? run.lanes : [];
    const agents = Array.isArray(run && run.agents) ? run.agents : [];
    const lines = [COLUMNS.map(csvCell).join(',')];
    for (const lane of lanes) lines.push(laneRow(lane, run || {}, agents));
    return `\uFEFF${lines.map(line => `${line}\r\n`).join('')}`;
}

function swarmSlug(name) {
    const slug = String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40)
        .replace(/^-+|-+$/g, '');
    return slug;
}

function startDate(run) {
    const value = run && typeof run.startedAt === 'string' ? run.startedAt.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
    return value;
}

export function laneResultsFilename(run) {
    const parts = ['swarm-run', swarmSlug(run && run.swarmName), startDate(run)].filter(Boolean);
    return `${parts.join('-')}.csv`;
}
