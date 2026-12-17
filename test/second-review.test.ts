import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ refreshed: [] as string[] }));
vi.mock('@forge/sql', () => ({ sql: {}, migrationRunner: {}, ForgeSQLAPIError: class extends Error {} }));
vi.mock('@forge/api', () => ({ default: {}, route: () => '' }));
vi.mock('@forge/events', () => ({ Queue: class { push() { return Promise.resolve(); } } }));
vi.mock('../src/services/graph', async (orig) => ({
  ...(await orig<typeof import('../src/services/graph')>()),
  refreshNeighbourhood: async (_d: unknown, _s: unknown, id: string) => { h.refreshed.push(id); },
}));

import { MemoryStore } from '../src/storage/memory';
import { runCheck } from '../src/services/checks';
import { openKeyOf } from '../src/storage/sql';
import { onIssueLinkEvent, changesWatchedField } from '../src/handlers/jira-events';
import { toWorkItem } from '../src/adapters/jira';
import { check } from '../src/domain/engine';
import { SharedMap } from '../src/storage/shared-map';
import { auditAnchor } from '../src/adapters/audit-anchor';
import { issuesReaching, redactPath, pathIssueKeys, REACH_CAP, type Edge } from '../src/domain/graph';
import { selfHealing } from '../src/handlers/runtime';
import type { Deps } from '../src/services/context';
import { FakeProperties } from './fake-properties';
import { action, decision, NOW } from './fixtures';

describe('one open conflict per decision and issue', () => {
  let store: MemoryStore;
  let deps: Deps;
  beforeEach(async () => {
    store = new MemoryStore();
    let n = 0;
    deps = { store, now: () => NOW, newId: () => `id-${++n}` };
    await store.insertDecision(decision());
  });

  it('a simultaneous first check joins the open conflict instead of opening a second', async () => {
    const work = { key: 'PAY-9', summary: 'Store card numbers' };
    const first = await runCheck(deps, action({}, work));
    // The second check read the conflicts before the first one was written.
    const list = store.listConflicts.bind(store);
    let stale = true;
    store.listConflicts = async (f) => (stale ? ((stale = false), []) : list(f));
    await runCheck(deps, action({ actorAccountId: 'acc-other' }, work));

    const open = await list({ status: 'open', issueKey: 'PAY-9', limit: 10 });
    expect(open).toHaveLength(1);
    expect(open[0].id).toBe(first.conflicts[0].id);
    expect(open[0].raisedBy).toContain('acc-other');
  });

  it('the store refuses a second open conflict, but allows one once the first is closed', async () => {
    const c = (id: string, status: 'open' | 'upheld' = 'open') => ({
      id, decisionId: 'd-card', issueKey: 'PAY-1', projectKey: 'PAY', actorType: 'human' as const, actorAccountId: 'a',
      message: 'm', evidence: [], status, receiptId: 'r', createdAt: NOW.toISOString(),
    });
    await store.insertConflict(c('a'));
    await expect(store.insertConflict(c('b'))).rejects.toThrow(/already exists/);
    await store.insertConflict(c('closed', 'upheld'));
    expect(openKeyOf(c('a'))).toBe('d-card|PAY-1');
    expect(openKeyOf(c('closed', 'upheld'))).toBeNull();
  });
});

describe('connected-issue paths', () => {
  it('hide issues the viewer cannot open, and keep the rest', () => {
    const path = ['PAY-1', 'parent PAY-2', 'blocks SECRET-7', 'page "Card data policy"'];
    expect(pathIssueKeys(path)).toEqual(['PAY-1', 'PAY-2', 'SECRET-7']);
    expect(redactPath(path, new Set(['PAY-1', 'PAY-2']))).toEqual(['PAY-1', 'parent PAY-2', 'blocks an issue you cannot view', 'decision page']);
  });
});

describe('Jira events', () => {
  it('reads issue-link IDs from the root of the event, as Forge sends them', async () => {
    h.refreshed = [];
    await onIssueLinkEvent({ eventType: 'avi:jira:created:issuelink', sourceIssueId: '10001', destinationIssueId: 10002 });
    expect(h.refreshed).toEqual(['10001', '10002']);
  });

  it('rechecks edits that change which decisions apply', () => {
    for (const field of ['issuetype', 'project', 'IssueParentAssociation']) expect(changesWatchedField([{ field }])).toBe(true);
    expect(changesWatchedField([{ field: 'priority' }])).toBe(false);
  });
});

describe('require_field', () => {
  it('sees standard fields such as components', () => {
    const d = decision({ constraints: [{ kind: 'require_field', id: 'c', field: 'components', fieldLabel: 'Component', whenEnteringStatuses: ['Done'] }] });
    const issue = { key: 'PAY-1', fields: { summary: 's', project: { key: 'PAY' }, status: { name: 'In Progress' }, labels: [], components: [{ name: 'Checkout' }] } };
    const item = toWorkItem(issue as never);
    expect(item.fields.components).toEqual([{ name: 'Checkout' }]);
    const run = (it: typeof item) => check({ action: { type: 'transition', actorType: 'human', actorAccountId: 'a', toStatus: 'Done', item: it }, decisions: [d], exceptions: [], now: NOW } as never);
    expect(run(item).violations).toHaveLength(0);
    expect(run({ ...item, fields: { ...item.fields, components: [] } }).violations).toHaveLength(1);
  });
});

describe('SharedMap eviction', () => {
  type Rec = { id: string; at: number; pad: string };
  const rec = (id: string, at: number): Rec => ({ id, at, pad: 'x'.repeat(10_000) });
  const map = (shared: FakeProperties, keep?: (r: Rec) => boolean) =>
    new SharedMap<Rec>(shared, { prefix: 't-', buckets: 2, idOf: (r) => r.id, newer: (a, b) => a.at > b.at, whenFull: 'drop_oldest', keep });

  it('uses a spare bucket before evicting anything', async () => {
    const shared = new FakeProperties();
    const m = map(shared);
    const [first, spare] = (m as unknown as { probeKeys(id: string): string[] }).probeKeys('new');
    shared.data.set(first, JSON.stringify({ v: [rec('a', 1), rec('b', 2), rec('c', 3)] }));
    await m.put(rec('new', 4));
    expect(JSON.parse(shared.data.get(first)!).v.map((r: Rec) => r.id)).toEqual(['a', 'b', 'c']);
    expect(JSON.parse(shared.data.get(spare)!).v.map((r: Rec) => r.id)).toEqual(['new']);
  });

  it('never evicts protected records; refuses instead', async () => {
    const shared = new FakeProperties();
    const m = map(shared, () => true);
    for (const k of (m as unknown as { probeKeys(id: string): string[] }).probeKeys('new')) {
      shared.data.set(k, JSON.stringify({ v: [rec(`${k}a`, 1), rec(`${k}b`, 2), rec(`${k}c`, 3)] }));
    }
    await expect(m.put(rec('new', 4))).rejects.toThrow(/no room/);
  });
});

describe('audit anchor', () => {
  it('keeps working from SQL when the old shared property is unavailable', async () => {
    const store = new MemoryStore();
    const shared = new FakeProperties();
    let id = 0;
    const initial = { store, anchor: auditAnchor(store, shared), now: () => NOW, newId: () => `persist-${++id}` };
    for (let i = 0; i < 4; i++) await runCheck(initial, action());
    shared.down = true;
    const anchor = auditAnchor(store, shared);
    expect((await anchor.read())?.sequence).toBe(4);
    await runCheck({ ...initial, anchor }, action());
    expect((await store.readAuditHead())?.sequence).toBe(5);
  });

  it('still refuses to read before a first upgrade has imported the old head', async () => {
    const shared = new FakeProperties();
    shared.down = true;
    await expect(auditAnchor(new MemoryStore(), shared).read()).rejects.toThrow(/unavailable/);
  });
});

describe('impact search limit', () => {
  it('stops at the cap, so the report can say it was cut off', async () => {
    const edges: Edge[] = Array.from({ length: REACH_CAP + 50 }, (_, i) => ({ from: `issue:PAY-${i}`, to: 'page:1', type: 'page_link' }));
    const found = await issuesReaching('1', async (nodes) => edges.filter((e) => nodes.includes(e.to)));
    expect(found.size).toBe(REACH_CAP);
  });
});

describe('selfHealing', () => {
  it('retries a migration that failed, instead of repeating the failure', async () => {
    let calls = 0;
    let migrated = false;
    const migrate = vi.fn(async () => { if (++calls === 1) throw new Error('SQL busy'); migrated = true; });
    const s = selfHealing({ async get() { if (!migrated) throw new Error("Table 'decisions' doesn't exist"); return 'ok'; } }, migrate);
    await expect(s.get()).rejects.toThrow('SQL busy');
    expect(await s.get()).toBe('ok');
    expect(migrate).toHaveBeenCalledTimes(2);
  });
});
