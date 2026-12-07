import { heading, paragraph, textCell } from '../dom.js';
import { formatDollars } from '../money.js';
import { bookingLabel, laneResultsCsv, laneResultsFilename, latestAgent, refusalWords, resultText, runSteps, searchLabel } from './run-csv.js';
import { formatDuration, formatWhen } from './time.js';

const BOOKING_REQUESTS = '/profile/booking-requests';

function button(text, action, className = '') {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = text;
    if (className) control.className = className;
    if (action) control.addEventListener('click', action);
    return control;
}

function againstCap(booked, cap, money = false) {
    const amount = booked == null ? '0' : String(booked);
    const limit = cap == null ? 'None' : String(cap);
    if (!money) return `${amount} / ${limit}`;
    const shownAmount = booked == null ? formatDollars(0, '0') : formatDollars(booked, amount);
    const shownLimit = cap == null ? 'None' : formatDollars(cap, limit);
    return `${shownAmount} / ${shownLimit}`;
}

function addFact(list, term, value, { className = '', title = '', fullWidth = false } = {}) {
    const item = document.createElement('div');
    if (fullWidth) item.className = 'swarm-run-fact-full';
    const fact = textCell(value == null ? '' : String(value), 'dd', className);
    if (title) fact.setAttribute('title', title);
    item.append(textCell(term, 'dt'), fact);
    list.append(item);
}

function timeOptions(time) {
    return time && typeof time === 'object' ? time : {};
}

function timeText(value, time) {
    return formatWhen(value, timeOptions(time));
}

function timedCell(value, time, tagName = 'td') {
    const when = timeText(value, time);
    const cell = textCell(when.text, tagName);
    if (when.title) cell.setAttribute('title', when.title);
    return cell;
}

function runDuration(run, time) {
    const options = timeOptions(time);
    const running = run.status === 'running' && (run.finishedAt == null || run.finishedAt === '');
    return formatDuration(run.startedAt, running ? null : run.finishedAt, options);
}

function laneText(agent) {
    if (!agent || agent.role === 'master' || agent.lanePosition == null) return '';
    return `${agent.lanePosition}, ${agent.originPort || ''} to ${agent.destinationPort || ''}, ${agent.sailingDate || ''}`;
}

function bookingRequestsLink(onBookingRequests, place) {
    const link = document.createElement('a');
    link.href = BOOKING_REQUESTS;
    link.setAttribute('href', BOOKING_REQUESTS);
    link.textContent = 'Booking requests';
    if (typeof onBookingRequests === 'function') {
        if (place) link.setAttribute('data-demo-booking', place);
        link.addEventListener('click', event => {
            event.preventDefault();
            onBookingRequests(link);
        });
    }
    return link;
}

function bookingCell(value, onBookingRequests) {
    const cell = document.createElement('td');
    if (value == null || value === '') return cell;
    cell.append(document.createTextNode(String(value)));
    cell.append(document.createTextNode(' '), bookingRequestsLink(onBookingRequests, 'agent'));
    return cell;
}

function statusCell(status) {
    const cell = document.createElement('td');
    const badge = document.createElement('span');
    const name = status || '';
    badge.className = name ? `agent-status agent-status-${name}` : 'agent-status';
    badge.textContent = name;
    cell.append(badge);
    return cell;
}

const RUN_STATUSES = ['running', 'completed', 'failed', 'cancelled', 'interrupted'];

function statusBadge(status) {
    const name = typeof status === 'string' ? status : '';
    const badge = document.createElement('span');
    badge.className = RUN_STATUSES.includes(name) ? `agent-status agent-status-${name}` : 'agent-status';
    badge.textContent = name;
    return badge;
}

function present(value) {
    return value != null && value !== '';
}

function runHeader(run, { onCancel, showSwarmName }) {
    const row = document.createElement('div');
    row.className = 'swarm-run-header';
    if (showSwarmName === true) {
        const title = heading(typeof run.swarmName === 'string' ? run.swarmName : '');
        title.className = 'swarm-run-title';
        row.append(title);
    }
    row.append(statusBadge(run.status));
    if (run.status === 'running') {
        const updating = document.createElement('p');
        updating.className = 'swarm-run-updating';
        updating.textContent = 'Updating every 2 seconds';
        row.append(updating);
    }
    if (run.status === 'running' && run.cancelRequested === true) {
        row.append(paragraph('swarm-cancel-requested', 'Cancel requested'));
    }
    if (typeof onCancel === 'function') {
        row.append(button('Cancel', () => onCancel(), 'agent-button'));
    }
    return row;
}

function runFacts(run, { showTokens, time }) {
    const facts = document.createElement('dl');
    facts.className = 'agent-details swarm-run-facts';
    const started = timeText(run.startedAt, time);
    addFact(facts, 'Started', started.text, { title: started.title });
    if (present(run.finishedAt)) {
        const finished = timeText(run.finishedAt, time);
        addFact(facts, 'Finished', finished.text, { title: finished.title });
    }
    addFact(facts, 'Duration', runDuration(run, time), { className: 'swarm-run-duration' });
    if (present(run.summary)) addFact(facts, 'Summary', run.summary, { className: 'swarm-summary', fullWidth: true });
    if (present(run.failureReason)) {
        addFact(facts, 'Failure reason', run.failureReason, { className: 'swarm-failure-reason', fullWidth: true });
    }
    addFact(facts, 'Spend', againstCap(run.spendBooked, run.totalSpendCap, true));
    addFact(facts, 'Slots', againstCap(run.slotsBooked, run.totalSlotsCap));
    addFact(facts, 'Master turns', run.masterTurns == null ? '' : String(run.masterTurns));
    if (showTokens === true) {
        addFact(facts, 'Input tokens', run.inputTokens, { className: 'swarm-input-tokens' });
        addFact(facts, 'Output tokens', run.outputTokens, { className: 'swarm-output-tokens' });
    }
    return facts;
}

const STEP_SPIN_MS = 1600;

function runStep(step) {
    const item = document.createElement('li');
    item.className = `swarm-run-step swarm-run-step-${step.state}`;
    const mark = document.createElement('span');
    mark.className = 'swarm-run-step-mark';
    mark.setAttribute('aria-hidden', 'true');
    if (step.state === 'active') {
        mark.setAttribute('style', `animation-delay: -${Date.now() % STEP_SPIN_MS}ms`);
    }
    const words = document.createElement('span');
    words.className = 'swarm-run-step-words';
    words.textContent = step.detail ? `${step.label} ${step.detail}` : step.label;
    const state = document.createElement('span');
    state.className = 'visually-hidden';
    state.textContent = step.stateWord;
    item.append(mark, words, document.createTextNode(' '), state);
    return item;
}

function runProgress(run) {
    const view = runSteps(run);
    const block = document.createElement('div');
    block.className = 'swarm-run-progress';
    const steps = document.createElement('ol');
    steps.className = 'swarm-run-steps';
    for (const step of view.steps) steps.append(runStep(step));
    block.append(steps);
    if (view.now) block.append(paragraph('swarm-run-now', view.now));
    const progress = document.createElement('progress');
    progress.max = view.bar.max;
    progress.value = view.bar.value;
    progress.setAttribute('aria-label', view.bar.label);
    const counts = document.createElement('ul');
    counts.className = 'swarm-run-progress-counts';
    for (const line of view.counts) counts.append(textCell(line, 'li'));
    block.append(paragraph('swarm-run-progress-label', view.bar.label), progress, counts);
    return block;
}

function scrollTable(table, className) {
    const wrap = document.createElement('div');
    wrap.className = `agent-grid-scroll ${className}`;
    wrap.append(table);
    return wrap;
}

function downloadLaneResults(run, parent) {
    const blob = new Blob([laneResultsCsv(run)], { type: 'text/csv' });
    const link = document.createElement('a');
    const filename = laneResultsFilename(run);
    link.download = filename;
    link.setAttribute('download', filename);
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const url = URL.createObjectURL(blob);
    link.href = url;
    parent.append(link);
    if (typeof link.click === 'function') link.click();
    link.remove();
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
}

const LANE_STATUS_COLORS = {
    'Rate found': 'completed',
    Searching: 'running',
    Booking: 'running',
    Failed: 'failed'
};

function laneStatusCell(label, className, requested = false) {
    const cell = textCell('', 'td', className);
    if (label) {
        const color = requested ? 'completed' : LANE_STATUS_COLORS[label];
        cell.append(textCell(label, 'span', color ? `agent-status agent-status-${color}` : 'agent-status'));
    }
    return cell;
}

function latestRefusal(run, position) {
    const rows = Array.isArray(run?.refusedBookings) ? run.refusedBookings : [];
    let chosen = null;
    for (const row of rows) {
        if (row && row.lanePosition === position) chosen = row;
    }
    return chosen;
}

function refusedBookingCell(refusal) {
    const cell = document.createElement('td');
    cell.className = 'swarm-lane-booking';
    const badge = document.createElement('span');
    badge.className = 'agent-status';
    badge.textContent = 'Not booked';
    const reason = document.createElement('span');
    reason.className = 'swarm-refusal-reason';
    reason.textContent = refusalWords(refusal.reason);
    cell.append(badge, document.createTextNode(' '), reason);
    return cell;
}

function masterNotes(run, time) {
    const notes = Array.isArray(run?.notes) ? run.notes : [];
    if (!notes.length) return null;
    const block = document.createElement('section');
    block.className = 'swarm-run-notes';
    const title = heading('Master agent notes');
    title.className = 'swarm-notes-heading';
    const list = document.createElement('ol');
    list.className = 'swarm-notes-list';
    for (const item of notes) {
        const row = document.createElement('li');
        row.className = 'swarm-run-note';
        const when = timeText(item?.at, time);
        const stamp = document.createElement('time');
        stamp.className = 'swarm-note-time';
        stamp.textContent = when.text;
        if (when.title) stamp.setAttribute('title', when.title);
        if (item?.at != null && item.at !== '') stamp.setAttribute('datetime', String(item.at));
        const body = document.createElement('p');
        body.className = 'swarm-note-text';
        body.textContent = item?.note == null ? '' : String(item.note);
        row.append(stamp, body);
        list.append(row);
    }
    block.append(title, list);
    return block;
}

function bookingLaneCell(label, onBookingRequests) {
    const cell = laneStatusCell(label.text, 'swarm-lane-booking', label.link);
    if (!label.link) return cell;
    cell.append(document.createTextNode(' '));
    cell.append(bookingRequestsLink(onBookingRequests, 'lane'));
    return cell;
}

function renderLaneTable(lanes, run, onBookingRequests) {
    const agents = Array.isArray(run.agents) ? run.agents : [];
    const title = heading(`Lane results (${lanes.length} lanes)`);
    title.className = 'swarm-lane-heading';
    const headingRow = document.createElement('div');
    headingRow.className = 'swarm-lane-heading-row';
    headingRow.append(title);
    if (lanes.length > 0) {
        headingRow.append(button('Download CSV', () => downloadLaneResults(run, headingRow), 'agent-button swarm-lane-csv'));
    }
    const table = document.createElement('table');
    table.className = 'agent-grid swarm-lane-table';
    const head = document.createElement('tr');
    for (const label of ['#', 'Lane', 'Sailing date', 'Container', 'Priority', 'Search', 'Price', 'Booking', 'Result']) {
        head.append(textCell(label, 'th'));
    }
    const body = document.createElement('tbody');
    for (const lane of lanes) {
        const search = latestAgent(agents, lane.position, 'search');
        const booking = latestAgent(agents, lane.position, 'booking');
        const refusal = booking ? null : latestRefusal(run, lane.position);
        const row = document.createElement('tr');
        const price = search && search.price != null && search.price !== ''
            ? formatDollars(search.price, '')
            : '';
        const result = textCell(resultText(search, booking), 'td', 'swarm-lane-result');
        row.append(
            textCell(lane.position == null ? '' : String(lane.position), 'td'),
            textCell(`${lane.rateType || ''}, ${lane.originPort || ''} to ${lane.destinationPort || ''}`, 'td', 'swarm-lane-name'),
            textCell(lane.sailingDate || '', 'td'),
            textCell(lane.containerType || '', 'td'),
            textCell(lane.priority || '', 'td'),
            laneStatusCell(searchLabel(search, run.status), 'swarm-lane-search'),
            textCell(price, 'td', 'swarm-lane-price'),
            refusal ? refusedBookingCell(refusal) : bookingLaneCell(bookingLabel(lane, booking), onBookingRequests),
            result
        );
        body.append(row);
    }
    table.append(head, body);
    return [headingRow, scrollTable(table, 'swarm-lane-scroll')];
}

export function renderRunTable(host, runs, { onOpen, time } = {}) {
    host.replaceChildren();
    const rows = Array.isArray(runs) ? runs : [];
    if (!rows.length) {
        host.append(paragraph('agent-empty', 'No runs yet.'));
        return;
    }
    const table = document.createElement('table');
    table.className = 'agent-grid swarm-run-table';
    const head = document.createElement('tr');
    for (const label of ['Swarm', 'Status', 'Started', 'Duration', 'Lanes', 'Spend booked', 'Slots booked']) {
        head.append(textCell(label, 'th'));
    }
    head.append(textCell('', 'th'));
    const body = document.createElement('tbody');
    for (const run of rows) {
        const row = document.createElement('tr');
        row.append(
            textCell(run.swarmName || '', 'td', 'swarm-run-name'),
            statusCell(run.status || ''),
            timedCell(run.startedAt, time),
            textCell(runDuration(run, time), 'td', 'swarm-run-duration'),
            textCell(run.laneCount == null ? '' : String(run.laneCount), 'td', 'swarm-run-lanes'),
            textCell(againstCap(run.spendBooked, run.totalSpendCap, true), 'td'),
            textCell(againstCap(run.slotsBooked, run.totalSlotsCap), 'td')
        );
        const actions = document.createElement('td');
        actions.append(button('Open', () => {
            if (typeof onOpen === 'function') return onOpen(run);
        }, 'agent-button'));
        row.append(actions);
        body.append(row);
    }
    table.append(head, body);
    host.append(table);
}

export function renderRunDetail(host, run, { onCancel, showTokens, showSwarmName, time, onBookingRequests } = {}) {
    const previous = host.swarmRunDetail;
    const sameRun = run?.id != null && previous?.id === run.id && host.children[0] === previous.header;
    const laneScroll = sameRun ? previous.laneWrapper?.scrollLeft ?? 0 : 0;
    const agentScroll = sameRun ? previous.agentWrapper.scrollLeft ?? 0 : 0;
    const focus = sameRun && document.activeElement;
    const cancelFocused = focus && focus === previous.cancel;
    const csvFocused = focus && focus === previous.csv;

    host.replaceChildren();
    delete host.swarmRunDetail;
    if (!run) return;
    const header = runHeader(run, { onCancel, showSwarmName });
    host.append(header);
    if (Array.isArray(run.lanes) && run.lanes.length > 0) host.append(runProgress(run));
    host.append(runFacts(run, { showTokens, time }));
    const notes = masterNotes(run, time);
    if (notes) host.append(notes);
    let laneHeading;
    let laneWrapper;
    if (Array.isArray(run.lanes)) {
        [laneHeading, laneWrapper] = renderLaneTable(run.lanes, run, onBookingRequests);
        host.append(laneHeading, laneWrapper);
    }
    const activity = heading('Agent activity');
    activity.className = 'swarm-agent-heading';
    const table = document.createElement('table');
    table.className = 'agent-grid swarm-agent-table';
    const head = document.createElement('tr');
    for (const label of ['Role', 'Lane', 'Attempt', 'Status', 'Started', 'Finished', 'Report', 'Rate id', 'Price', 'Slots', 'Booking request id']) {
        head.append(textCell(label, 'th'));
    }
    const body = document.createElement('tbody');
    const agents = Array.isArray(run.agents) ? run.agents : [];
    for (const agent of agents) {
        const row = document.createElement('tr');
        row.append(
            textCell(agent.role || '', 'td'),
            textCell(laneText(agent), 'td', 'swarm-agent-lane'),
            textCell(agent.attempt == null ? '' : String(agent.attempt), 'td'),
            textCell(agent.status || '', 'td'),
            timedCell(agent.startedAt, time),
            timedCell(agent.finishedAt, time),
            textCell(agent.report || '', 'td', 'swarm-report'),
            textCell(agent.rateId || '', 'td'),
            textCell(agent.price == null || agent.price === '' ? '' : formatDollars(agent.price, ''), 'td'),
            textCell(agent.slots == null ? '' : String(agent.slots), 'td'),
            bookingCell(agent.bookingRequestId, onBookingRequests)
        );
        body.append(row);
    }
    table.append(head, body);
    const agentWrapper = scrollTable(table, 'swarm-agent-scroll');
    host.append(activity, agentWrapper);
    const cancel = typeof onCancel === 'function' ? header.children[header.children.length - 1] : null;
    const csv = laneHeading?.children[1];
    host.swarmRunDetail = { id: run.id, header, laneWrapper, agentWrapper, cancel, csv };
    if (cancelFocused) cancel?.focus({ preventScroll: true });
    if (csvFocused) csv?.focus({ preventScroll: true });
    if (laneWrapper) laneWrapper.scrollLeft = laneScroll;
    agentWrapper.scrollLeft = agentScroll;
}
