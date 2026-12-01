'use strict';

function postedMasterNotes(writes) {
    const notes = [];
    let current = null;
    for (const body of writes.map(row => row.body)) {
        const match = /^Master note(?: \(part (\d+) of (\d+)\))?\n/.exec(body);
        if (!match) continue;
        const index = match[1] ? Number(match[1]) : 1;
        if (index === 1) {
            current = [];
            notes.push(current);
        }
        current.push(body.slice(match[0].length));
    }
    return notes.map(parts => JSON.parse(parts.join('')));
}

function sameToolBytes(content, keys) {
    const parsed = JSON.parse(content);
    const rebuilt = {};
    for (const key of keys) rebuilt[key] = parsed[key];
    return { parsed, equal: content === JSON.stringify(rebuilt), keys: Object.keys(parsed) };
}

module.exports = { postedMasterNotes, sameToolBytes };
