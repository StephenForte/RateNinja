'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { it } = require('node:test');

const root = path.resolve(__dirname, '..');
const migrations = path.join(root, 'lib', 'migrations');

function environment(dbPath, migrationsDir) {
    return {
        ...process.env,
        NODE_ENV: 'test',
        SQLITE_DB_PATH: dbPath,
        MIGRATIONS_DIR: migrationsDir,
        SESSION_SECRET: 'r179-synthetic-session-secret-required-for-boot',
        OAUTH_SIGNING_SECRET: 'r179-synthetic-signing-secret-required-for-boot',
        FORTEL2_RECEIPT_PRIVATE_KEY: '',
        PORT: '0',
        HOST: '127.0.0.1'
    };
}

function boot(dbPath, migrationsDir) {
    execFileSync(process.execPath, ['-e', "require('./lib/db').db.close()"], {
        cwd: root,
        env: environment(dbPath, migrationsDir),
        stdio: 'pipe'
    });
}

const digest = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

it('adds swarm run events to a database that already holds runs and agents', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rateninja-r179-migration-'));
    const dbPath = path.join(directory, 'app.db');
    const prior = path.join(directory, 'migrations');
    let db;
    try {
        fs.mkdirSync(prior);
        fs.copyFileSync(path.join(root, 'lib', 'limits.js'), path.join(directory, 'limits.js'));
        for (const name of fs.readdirSync(migrations).filter(name => /^\d{3}-.+\.js$/.test(name) && name < '022')) {
            fs.copyFileSync(path.join(migrations, name), path.join(prior, name));
        }
        boot(dbPath, prior);
        db = new DatabaseSync(dbPath);
        assert.equal(db.prepare('SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1').get().id, '021');
        db.prepare(`
            INSERT INTO swarm_runs (
                id, swarm_id, company_id, started_by_user_id, status, snapshot, started_at, summary
            ) VALUES ('kept-run', 'kept-swarm', 'kept-company', 'kept-user', 'completed', '{"lanes":[]}', 't', 'kept')
        `).run();
        db.prepare(`
            INSERT INTO swarm_run_agents (id, run_id, role, attempt, status, started_at, report)
            VALUES ('kept-agent', 'kept-run', 'master', 1, 'completed', 't', 'kept report')
        `).run();
        const runs = () => digest(db.prepare('SELECT * FROM swarm_runs ORDER BY id').all());
        const agents = () => digest(db.prepare('SELECT * FROM swarm_run_agents ORDER BY id').all());
        const beforeRuns = runs();
        const beforeAgents = agents();
        db.close();
        db = null;

        boot(dbPath, migrations);
        db = new DatabaseSync(dbPath);
        assert.equal(db.prepare("SELECT id FROM schema_migrations WHERE id = '022'").get().id, '022');
        assert.equal(runs(), beforeRuns);
        assert.equal(agents(), beforeAgents);
        assert.deepEqual(
            db.prepare('PRAGMA table_info(swarm_run_events)').all().map(column => column.name),
            ['id', 'run_id', 'kind', 'lane_position', 'rate_id', 'reason', 'note', 'created_at']
        );
        const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'swarm_run_events_run_created'").get();
        assert.match(index.sql, /swarm_run_events\(run_id, created_at\)/);
        assert.throws(() => db.prepare(`
            INSERT INTO swarm_run_events (id, run_id, kind, created_at)
            VALUES ('bad', 'kept-run', 'other', 't')
        `).run(), /CHECK/);

        db.prepare(`
            INSERT INTO swarm_run_events (id, run_id, kind, note, created_at)
            VALUES ('kept-note', 'kept-run', 'master_note', 'kept note', 't')
        `).run();
        db.exec('PRAGMA foreign_keys = ON');
        db.prepare("DELETE FROM swarm_runs WHERE id = 'kept-run'").run();
        assert.equal(db.prepare("SELECT count(*) AS n FROM swarm_run_events").get().n, 0);
        assert.equal(db.prepare("SELECT count(*) AS n FROM swarm_run_agents").get().n, 0);
    } finally {
        db?.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
