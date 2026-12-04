'use strict';

const { customerPrice } = require('../../lib/pricing');
const { insertRate, utcDay } = require('./r1-19');

const OWNER = 'managed-owner';
const MARGIN = { marginPercent: 7, marginNumber: 0 };

function customerOf(base) {
    return customerPrice(base, MARGIN);
}

function insertLaneRates(db, { destination, bases, origin = 'SHA', rateType = 'Port to Port', from = utcDay(-1), until = utcDay(40) }) {
    return bases.map((base, index) => {
        const id = `r188-${destination}-${index}`;
        insertRate(db, {
            id, owner: OWNER, origin, destination, carrier: 'MSC',
            rate20: base, rate40: base, rate40hc: base, effective: from, expiration: until
        });
        db.prepare('UPDATE rates SET rate_type = ? WHERE id = ?').run(rateType, id);
        return { id, base, price: customerOf(base) };
    });
}

function insertRun(db, { id, swarmId, companyId, userId, status, snapshot }) {
    db.prepare(`
        INSERT INTO swarm_runs (
            id, swarm_id, company_id, started_by_user_id, status, snapshot, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        id, swarmId, companyId, userId, status, JSON.stringify(snapshot),
        '2026-12-04T12:00:00.000Z', status === 'running' ? null : '2026-12-04T12:05:00.000Z'
    );
}

function insertSearch(db, row) {
    const status = row.status || 'completed';
    db.prepare(`
        INSERT INTO swarm_run_agents (
            id, run_id, role, lane_position, attempt, status, origin_port, destination_port, sailing_date,
            started_at, finished_at, report, rate_id, price
        ) VALUES (?, ?, 'search', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        row.id, row.runId, row.position, row.attempt || 1, status, row.origin || 'SHA', row.destination, row.sailingDate,
        '2026-12-04T12:01:00.000Z', status === 'running' ? null : '2026-12-04T12:02:00.000Z',
        row.report, row.rateId, row.price
    );
}

function snapshotLane(position, priority, destination, sailingDate) {
    return {
        position, priority, rateType: 'Port to Port', originPort: 'SHA', destinationPort: destination,
        sailingDate, containerType: '40HC', allowBookingRequest: false, allowAlternativeRoutes: false,
        acceptMaxSlots: false, priceMin: null, priceMax: null, bookingSlots: null, dateFlexDays: 0
    };
}

module.exports = { customerOf, insertLaneRates, insertRun, insertSearch, snapshotLane };
