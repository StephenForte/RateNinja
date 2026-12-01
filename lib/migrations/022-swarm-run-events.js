'use strict';

function up(db) {
    db.exec(`
        CREATE TABLE swarm_run_events (
            id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES swarm_runs(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('master_note', 'booking_refused')),
            lane_position INTEGER,
            rate_id TEXT,
            reason TEXT,
            note TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX swarm_run_events_run_created ON swarm_run_events(run_id, created_at);
    `);
}

module.exports = { id: '022', description: 'Add swarm run notes and refused bookings.', up };
