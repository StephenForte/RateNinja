'use strict';

const { sailing } = require('./r1-80');

function dates(start, end) {
    const result = [];
    for (let time = Date.parse(start); time <= Date.parse(end); time += 86_400_000) {
        result.push(new Date(time).toISOString().slice(0, 10));
    }
    return result;
}

function seedDepartures(db, owner) {
    for (const day of ['03', '05', '06', '07', '08', '09', '11', '12']) {
        // Two services on Thursdays check that the entire source day travels together.
        const times = day === '03' ? ['07', '19'] : ['13'];
        for (const hour of times) {
            const arrival = String(Number(day) + 2).padStart(2, '0');
            sailing(db, owner, `voyage-${day}-${hour}`, `2026-12-${day}T${hour}:25:01.125Z`,
                `2026-12-${arrival} ${hour}:05:59`);
        }
    }
}

module.exports = { dates, seedDepartures };
