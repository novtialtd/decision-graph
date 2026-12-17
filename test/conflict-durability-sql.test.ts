import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const database = vi.hoisted(() => ({ db: undefined as unknown as DatabaseSync }));
vi.mock('@forge/sql', () => ({
  sql: {
    prepare(query: string) {
      return { bindParams: (...params: (string | number | null)[]) => ({ execute: async () => {
        // SQLite executes the actual conflict INSERT/UPDATE/unique-index constraints. Settings
        // use its equivalent UPSERT spelling; no concurrency behavior is emulated here.
        const q = query.startsWith('INSERT INTO settings ')
          ? query.replace(/ON DUPLICATE KEY UPDATE.*$/, 'ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at')
          : query;
        try {
          const statement = database.db.prepare(q);
          return /^SELECT/i.test(q) ? { rows: statement.all(...params) } : { rows: { affectedRows: Number(statement.run(...params).changes) } };
        } catch (e) {
          if (/UNIQUE constraint failed/.test((e as Error).message)) {
            throw Object.assign(new Error('Duplicate entry'), { context: { debug: { code: 'ER_DUP_ENTRY' } } });
          }
          throw e;
        }
      } }) };
    },
    async executeRaw(query: string) { return { rows: database.db.prepare(query).all() }; },
  },
  migrationRunner: {},
}));

import { SqlStore } from '../src/storage/sql';
import { MemoryStore } from '../src/storage/memory';
import type { Conflict, Store } from '../src/storage/store';
import type { Deps } from '../src/services/context';
import { action, decision, NOW, OWNER } from './fixtures';
import { evaluate, runCheck } from '../src/services/checks';
import { recoverPendingGrants, resolveConflict } from '../src/services/reviews';
import { evidenceReport } from '../src/services/evidence';
import { loadConflict } from '../src/services/conflict-groups';

let sql: SqlStore;
let store: Store;
let deps: Deps;
let overrides: Partial<Store>;
const card = { key: 'PAY-9', summary: 'Store card numbers' };
const pan = { key: 'PAY-9', summary: 'Log raw PAN' };
const grant = (conflictId: string) => ({ conflictId, resolution: 'grant_exception' as const, note: 'Approved card data' });
const day = NOW.toISOString().slice(0, 10);

beforeEach(async () => {
  database.db = new DatabaseSync(':memory:');
  database.db.exec(`
    CREATE TABLE conflicts (
      id TEXT PRIMARY KEY, decision_id TEXT, issue_key TEXT, status TEXT, created_at TEXT,
      version INTEGER NOT NULL DEFAULT 0, open_key TEXT, body TEXT
    );
    CREATE UNIQUE INDEX idx_conf_open_key ON conflicts(open_key);
    CREATE TABLE decision_exceptions (id TEXT PRIMARY KEY, decision_id TEXT, issue_key TEXT, created_at TEXT, body TEXT);
    CREATE TABLE settings (setting_key TEXT PRIMARY KEY, setting_value TEXT, updated_at TEXT);
  `);
  sql = new SqlStore();
  const local = new MemoryStore();
  overrides = {};
  const sqlMethods = new Set(['insertConflict', 'getConflict', 'getConflictReservation', 'updateConflict', 'listConflicts', 'insertException', 'listExceptions', 'getSetting', 'setSetting']);
  store = new Proxy(local, { get(target, property) {
    if (property in overrides) return overrides[property as keyof Store];
    const object = sqlMethods.has(String(property)) ? sql : target;
    const value = Reflect.get(object, property);
    return typeof value === 'function' ? value.bind(object) : value;
  } });
  let sequence = 0;
  deps = { store, now: () => NOW, newId: () => `id-${++sequence}` };
  await store.insertDecision(decision());
});

afterEach(() => { database.db.close(); });

function seedLegacy(c: Conflict) {
  database.db.prepare('INSERT INTO conflicts (id, decision_id, issue_key, status, created_at, version, open_key, body) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)')
    .run(c.id, c.decisionId, c.issueKey ?? null, c.status, c.createdAt, c.version ?? 0, JSON.stringify(c));
}

function oldConflict(id: string, actorAccountId: string, evidence: string): Conflict {
  return {
    id, decisionId: 'd-card', issueKey: 'PAY-9', projectKey: 'PAY', actorType: 'human', actorAccountId,
    message: evidence, evidence: [evidence], covers: [{ constraintId: 'c1', evidence: [evidence] }],
    status: 'open', receiptId: 'old-receipt', createdAt: id === 'old-owner' ? '2026-01-01T00:00:00Z' : '2026-01-02T00:00:00Z',
  };
}

describe('legacy conflict repair against a real unique index', () => {
  it('joins simultaneous first checks under the SQL constraint and preserves independent approval', async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    overrides.listConflicts = async (filter) => {
      if (filter.status === 'open' && filter.issueKey === card.key && reads < 2) {
        reads++;
        if (reads === 2) release();
        await gate;
        return []; // both initial reads happened before either insert
      }
      return sql.listConflicts(filter);
    };
    await Promise.all([
      runCheck(deps, action({ actorAccountId: OWNER }, card)),
      runCheck(deps, action({ actorAccountId: 'acc-dev' }, card)),
    ]);
    const open = await sql.listConflicts({ status: 'open', issueKey: card.key, limit: 10 });
    expect(open).toHaveLength(1);
    expect([open[0].actorAccountId, ...(open[0].raisedBy ?? [])]).toEqual(expect.arrayContaining([OWNER, 'acc-dev']));
    await expect(resolveConflict(deps, grant(open[0].id), OWNER)).rejects.toThrow(/someone else must approve/);
  });

  it('repairs NULL-key duplicates before approval and keeps old IDs, actors and evidence', async () => {
    seedLegacy(oldConflict('old-owner', OWNER, '"card number" in summary'));
    seedLegacy(oldConflict('old-dev', 'acc-dev', '"PAN" in summary'));

    await expect(resolveConflict(deps, grant('old-dev'), OWNER)).rejects.toThrow(/someone else must approve/);
    const canonical = await loadConflict(store, 'old-dev');
    expect(canonical?.id).toBe('old-owner');
    expect(canonical?.raisedBy).toContain('acc-dev');
    expect(canonical?.evidence).toEqual(expect.arrayContaining(['"card number" in summary', '"PAN" in summary']));
    expect(canonical?.aliasIds).toContain('old-dev');
    expect((await store.getConflict('old-dev'))?.mergedInto).toBe('old-owner');
    expect(await store.getSetting('conflict_alias_old-dev')).toBe('old-owner');
    expect((await store.listConflicts({ status: 'open', limit: 10 }))).toHaveLength(1);
    expect((await store.getConflictReservation('d-card', 'PAY-9'))?.id).toBe('old-owner');

    const result = await resolveConflict(deps, grant('old-dev'), 'independent-admin', { independentApproval: true, actorIsAdmin: true });
    expect(result.exception?.covers).toHaveLength(2);
    expect(await store.getConflictReservation('d-card', 'PAY-9')).toBeNull();
    expect(database.db.prepare('SELECT COUNT(*) AS n FROM conflicts').get()).toEqual({ n: 2 });
  });

  it('cannot approve after a repair stops between merging and retiring duplicate rows', async () => {
    seedLegacy(oldConflict('old-owner', OWNER, '"card number" in summary'));
    seedLegacy(oldConflict('old-dev', 'acc-dev', '"PAN" in summary'));
    let interrupt = true;
    overrides.updateConflict = async (c, status, version) => {
      if (c.mergedInto && interrupt) { interrupt = false; throw new Error('process stopped during repair'); }
      return sql.updateConflict(c, status, version);
    };
    await expect(resolveConflict(deps, grant('old-dev'), OWNER)).rejects.toThrow(/process stopped/);
    expect((await store.getConflictReservation('d-card', 'PAY-9'))?.evidence).toHaveLength(2);
    expect(await store.listExceptions({})).toEqual([]);
    delete overrides.updateConflict;
    await sql.repairLegacyConflicts();
    await expect(resolveConflict(deps, grant('old-dev'), OWNER)).rejects.toThrow(/someone else must approve/);
    expect((await store.listConflicts({ status: 'open', limit: 10 }))).toHaveLength(1);
  });
});

describe('pending grants retain the issue reservation until durable publication', () => {
  it('keeps a failed grant open, merges new attempts, and records a frozen partial grant exactly once', async () => {
    const c = (await runCheck(deps, action({}, card))).conflicts[0];
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const paused = new Promise<void>((resolve) => { release = resolve; });
    overrides.insertException = async () => { entered(); await paused; throw new Error('shared capacity exhausted'); };
    const approval = resolveConflict(deps, grant(c.id), OWNER);
    const failure = expect(approval).rejects.toThrow(/capacity/);
    await waiting;
    const pending = (await store.getConflict(c.id))!.pendingGrant!;
    await runCheck(deps, action({ actorAccountId: OWNER }, pan));
    release();
    await failure;

    const stillOpen = (await store.getConflict(c.id))!;
    expect(stillOpen.status).toBe('open');
    expect(stillOpen.raisedBy).toContain(OWNER);
    expect(stillOpen.pendingGrant?.exception.id).toBe(pending.exception.id);
    expect((await store.listConflicts({ status: 'open', limit: 10 }))).toHaveLength(1);
    expect((await store.getConflictReservation('d-card', 'PAY-9'))?.id).toBe(c.id);
    expect(await store.listExceptions({})).toEqual([]);
    expect((await evidenceReport(deps, { from: day, to: day })).totals.approvals).toBe(0);
    await expect(resolveConflict(deps, { conflictId: c.id, resolution: 'uphold' }, OWNER)).rejects.toThrow(/still being recorded/);

    delete overrides.insertException;
    const finished = await resolveConflict(deps, grant(c.id), OWNER);
    expect(finished.exception?.id).toBe(pending.exception.id);
    expect(finished.exception?.covers).toEqual(pending.exception.covers);
    expect(finished.conflict.status).toBe('open'); // the later PAN evidence is still waiting
    expect(finished.conflict.pendingGrant).toBeUndefined();
    expect((await evaluate(deps, action({}, card))).result.verdict).toBe('allow');
    expect((await evaluate(deps, action({}, pan))).result.verdict).toBe('block');
    const partialReport = await evidenceReport(deps, { from: day, to: day });
    expect(partialReport.totals.approvals).toBe(1);
    expect(partialReport.approvals[0]).toMatchObject({ approvalId: pending.exception.id, resolvedBy: OWNER, selfApproved: false });
    await expect(resolveConflict(deps, grant(c.id), OWNER)).rejects.toThrow(/someone else must approve/);
    await resolveConflict(deps, grant(c.id), 'independent-admin', { independentApproval: true, actorIsAdmin: true });
    expect((await evidenceReport(deps, { from: day, to: day })).totals.approvals).toBe(2);
  });

  it('recovers after the exception committed but finalizing the conflict failed', async () => {
    const c = (await runCheck(deps, action({}, card))).conflicts[0];
    let fail = true;
    overrides.updateConflict = async (next, status, version) => {
      if (next.completedGrants && fail) { fail = false; throw new Error('process stopped after exception commit'); }
      return sql.updateConflict(next, status, version);
    };
    await expect(resolveConflict(deps, grant(c.id), OWNER)).rejects.toThrow(/process stopped/);
    const pendingId = (await store.getConflict(c.id))!.pendingGrant!.exception.id;
    expect(await store.listExceptions({})).toHaveLength(1);
    expect((await store.getConflictReservation('d-card', 'PAY-9'))?.id).toBe(c.id);
    delete overrides.updateConflict;
    expect(await recoverPendingGrants(deps)).toBe(1);
    expect(await recoverPendingGrants(deps)).toBe(0);
    expect((await store.getConflict(c.id))?.status).toBe('excepted');
    expect(await store.getConflictReservation('d-card', 'PAY-9')).toBeNull();
    expect((await store.listExceptions({})).map((e) => e.id)).toEqual([pendingId]);
    expect((await evidenceReport(deps, { from: day, to: day })).totals.approvals).toBe(1);
  });
});
