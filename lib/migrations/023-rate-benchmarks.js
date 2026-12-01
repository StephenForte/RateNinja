'use strict';

function up(db) {
    db.exec(`
        CREATE TABLE rate_benchmarks (
            id TEXT PRIMARY KEY,
            origin_port TEXT NOT NULL,
            destination_port TEXT NOT NULL,
            rate_20d REAL,
            rate_40d REAL,
            rate_40hc REAL,
            as_of TEXT NOT NULL,
            source TEXT NOT NULL,
            loaded_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX rate_benchmarks_lane
            ON rate_benchmarks (lower(origin_port), lower(destination_port));
    `);
}

module.exports = { id: '023', description: 'Store one rate benchmark per lane.', up };
