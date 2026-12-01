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
        SESSION_SECRET: 'r181-synthetic-session-secret-required-for-boot',
        OAUTH_SIGNING_SECRET: 'r181-synthetic-signing-secret-required-for-boot',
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

it('adds one benchmark row per lane without changing rates already stored', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rateninja-r181-migration-'));
    const dbPath = path.join(directory, 'app.db');
    const prior = path.join(directory, 'migrations');
    let db;
    try {
        fs.mkdirSync(prior);
        fs.copyFileSync(path.join(root, 'lib', 'limits.js'), path.join(directory, 'limits.js'));
        for (const name of fs.readdirSync(migrations).filter(name => /^\d{3}-.+\.js$/.test(name) && name < '023')) {
            fs.copyFileSync(path.join(migrations, name), path.join(prior, name));
        }
        boot(dbPath, prior);
        db = new DatabaseSync(dbPath);
        assert.equal(db.prepare('SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1').get().id, '022');
        db.prepare(`
            INSERT INTO companies (id, company_name, company_type, company_type_id)
            VALUES ('kept-owner', 'Kept Owner', 'Contract Owner', 'contract_owner')
        `).run();
        db.prepare(`
            INSERT INTO rates (
                id, owner_company_id, origin_port, destination_port, carrier, rate_20d, rate_40hc,
                rate_effective_date, rate_expiration_date
            ) VALUES ('kept-rate', 'kept-owner', 'Port Example', 'Port Sample', 'Carrier A', 111, 333,
                '2026-11-20', '2026-12-14')
        `).run();
        const rates = () => digest(db.prepare('SELECT * FROM rates ORDER BY id').all());
        const companies = () => digest(db.prepare('SELECT * FROM companies ORDER BY id').all());
        const beforeRates = rates();
        const beforeCompanies = companies();
        db.close();
        db = null;

        boot(dbPath, migrations);
        db = new DatabaseSync(dbPath);
        assert.equal(db.prepare("SELECT id FROM schema_migrations WHERE id = '023'").get().id, '023');
        assert.equal(rates(), beforeRates);
        assert.equal(companies(), beforeCompanies);
        assert.deepEqual(
            db.prepare('PRAGMA table_info(rate_benchmarks)').all().map(column => column.name),
            ['id', 'origin_port', 'destination_port', 'rate_20d', 'rate_40d', 'rate_40hc', 'as_of', 'source', 'loaded_at']
        );
        const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'rate_benchmarks_lane'").get();
        assert.match(index.sql, /lower\(origin_port\), lower\(destination_port\)/);
        db.prepare(`
            INSERT INTO rate_benchmarks (
                id, origin_port, destination_port, rate_20d, rate_40d, rate_40hc, as_of, source, loaded_at
            ) VALUES ('lane', 'Port Example', 'Port Sample', 111, NULL, 333, '2026-11-01', 'example-fixture', 't')
        `).run();
        assert.throws(() => db.prepare(`
            INSERT INTO rate_benchmarks (
                id, origin_port, destination_port, rate_20d, as_of, source, loaded_at
            ) VALUES ('again', 'port example', 'PORT SAMPLE', 50, '2026-11-01', 'example-fixture', 't')
        `).run(), /UNIQUE/);
        assert.equal(db.prepare('SELECT count(*) AS n FROM rates').get().n, 1);
        assert.equal(db.prepare('SELECT rate_20d FROM rates WHERE id = ?').get('kept-rate').rate_20d, 111);
    } finally {
        db?.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
