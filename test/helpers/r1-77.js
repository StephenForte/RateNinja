'use strict';

const { lane } = require('./r1-70');
const { runRecord } = require('./r1-65');
const { nodeWithClass, tableRows } = require('./r1-75');

const FINISHED = new Set(['completed', 'failed', 'cancelled']);
const STATE_WORD = {
    waiting: 'waiting',
    active: 'in progress',
    done: 'done',
    stopped: 'stopped'
};

function lanes(count, allow) {
    return Array.from({ length: count }, (_, index) => lane(index + 1, {
        allowBookingRequest: typeof allow === 'function' ? allow(index) : allow
    }));
}

function agent(role, position, attempt, status, extra = {}) {
    return {
        role,
        lanePosition: position,
        attempt,
        status,
        originPort: 'SHA',
        destinationPort: 'LAX',
        sailingDate: '2026-12-01',
        ...extra
    };
}

function stepsRun({ status = 'running', laneCount = 1, allow = () => false, agents = [], ...rest }) {
    return runRecord({
        status,
        finishedAt: status === 'running' ? null : '2026-11-23T01:05:00.000Z',
        summary: status === 'completed' ? 'Finished the lanes.' : null,
        lanes: lanes(laneCount, allow),
        agents,
        ...rest
    });
}

function readSteps(host) {
    const list = nodeWithClass(host, 'swarm-run-steps');
    if (!list) return [];
    return list.children.map(item => {
        const names = String(item.className).split(/\s+/);
        const state = Object.keys(STATE_WORD).find(name => names.includes(`swarm-run-step-${name}`)) || '';
        const words = item.children.find(node => node.className === 'swarm-run-step-words');
        return {
            state,
            word: STATE_WORD[state] || '',
            words: words ? words.textContent : '',
            text: item.textContent,
            className: item.className
        };
    });
}

function agentRows(host) {
    return nodeWithClass(host, 'swarm-agent-table').children.find(node => node.tag === 'tbody').children;
}

function countedFromTables(host) {
    const laneRows = tableRows(host).map(row => ({
        position: Number(row.children[0].textContent),
        search: row.children[5].textContent,
        booking: row.children[7].textContent
    }));
    const agents = agentRows(host).map(row => ({
        role: row.children[0].textContent,
        position: Number(/^(\d+)/.exec(row.children[1].textContent)?.[1]),
        attempt: row.children[2].textContent,
        status: row.children[3].textContent
    })).filter(row => row.role === 'search' || row.role === 'booking');
    const seconds = agents.filter(row => row.role === 'search' && row.attempt === '2');
    const bookable = laneRows.filter(row => row.search === 'Rate found' && !row.booking.startsWith('Not allowed'));
    const finishedBooking = row => {
        const bookings = agents.filter(item => item.role === 'booking' && item.position === row.position);
        const latest = bookings.reduce((best, item) => (
            !best || Number(item.attempt) > Number(best.attempt) ? item : best
        ), null);
        return Boolean(latest && FINISHED.has(latest.status));
    };
    return {
        N: laneRows.length,
        S: laneRows.filter(row => agents.some(item => item.role === 'search'
            && item.position === row.position
            && item.attempt === '1'
            && FINISHED.has(item.status))).length,
        R: seconds.length,
        Rf: seconds.filter(item => FINISHED.has(item.status)).length,
        Y: bookable.length,
        X: bookable.filter(finishedBooking).length,
        bookingStep: laneRows.some(row => !row.booking.startsWith('Not allowed'))
    };
}

module.exports = {
    FINISHED, STATE_WORD, agent, stepsRun, readSteps, countedFromTables
};
