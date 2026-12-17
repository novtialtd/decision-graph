import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../src/services/context';
import type { Conflict } from '../src/storage/store';

const h = vi.hoisted(() => ({
  deps: undefined as unknown,
  handlers: {} as Record<string, (request: unknown) => Promise<any>>,
  visibleIssues: new Set<string>(),
  visibleProjects: new Set<string>(),
  admin: false,
  jira: vi.fn(),
}));

vi.mock('@forge/resolver', () => ({ default: class {
  define(name: string, fn: (request: unknown) => Promise<any>) { h.handlers[name] = fn; }
  getDefinitions() { return h.handlers; }
} }));
vi.mock('@forge/api', () => ({
  default: { asUser: () => ({ requestJira: h.jira }), asApp: () => ({ requestJira: h.jira }) },
  route: (parts: TemplateStringsArray, ...values: unknown[]) => parts.reduce((out, part, i) => out + part + (values[i] ?? ''), ''),
  getAppContext: () => ({}),
}));
vi.mock('../src/handlers/runtime', () => ({
  deps: () => h.deps,
  syncAgentChecks: async () => undefined,
  safely: async (fn: () => Promise<unknown>) => {
    try { return { ok: true, data: await fn() }; }
    catch (error) { const e = error as { message: string; code?: string }; return { ok: false, error: e.message, code: e.code ?? 'INTERNAL' }; }
  },
}));

import '../src/handlers/resolvers';
import { browsableIssues } from '../src/adapters/jira';
import { MemoryStore } from '../src/storage/memory';
import { runCheck } from '../src/services/checks';
import { INDEPENDENT_APPROVAL_KEY } from '../src/services/settings';
import { decision, NOW, OWNER, action } from './fixtures';

let store: MemoryStore;
let deps: Deps;
const conflict = (over: Partial<Conflict> = {}): Conflict => ({
  id: 'conflict-1', decisionId: 'd-card', issueKey: 'PAY-1', projectKey: 'PAY',
  actorType: 'human', actorAccountId: 'developer', message: 'Conflict', evidence: ['Private evidence'],
  requestNote: 'Private request', status: 'open', receiptId: 'receipt-1', createdAt: NOW.toISOString(), ...over,
});
const invoke = (name: string, payload: Record<string, unknown> = {}, me = OWNER) => h.handlers[name]({ payload, context: { accountId: me } });

beforeEach(async () => {
  store = new MemoryStore();
  let n = 0;
  deps = { store, now: () => NOW, newId: () => `id-${++n}` };
  h.deps = deps;
  h.visibleIssues = new Set(['PAY-1']);
  h.visibleProjects = new Set(['PAY']);
  h.admin = false;
  h.jira.mockReset();
  h.jira.mockImplementation(async (url: string) => {
    if (url.includes('/mypermissions')) return { ok: true, json: async () => ({ permissions: { ADMINISTER: { havePermission: h.admin } } }) };
    if (url.includes('/project/search')) {
      const keys = new URLSearchParams(url.split('?')[1]).getAll('keys');
      return { ok: true, json: async () => ({ values: keys.filter((key) => h.visibleProjects.has(key)).map((key) => ({ key })) }) };
    }
    const key = /\/issue\/([^?]+)/.exec(url)?.[1];
    return { ok: Boolean(key && h.visibleIssues.has(key)), status: 404, json: async () => ({ key, fields: { project: { key: 'PAY' }, labels: [], components: [] } }) };
  });
  await store.insertDecision(decision());
});

describe('Jira issue visibility in owner surfaces', () => {
  it.each([false, true])('filters queues and reports using current issue access, including for owner/admin=%s', async (admin) => {
    h.admin = admin;
    await store.insertConflict(conflict());
    await store.insertConflict(conflict({ id: 'hidden', issueKey: 'PAY-2', requestNote: 'Secret issue request' }));
    await store.insertConflict(conflict({ id: 'secret-project', issueKey: 'SECRET-1', projectKey: 'SECRET' }));
    await store.insertConflict(conflict({ id: 'proposal', issueKey: undefined }));
    await store.insertConflict(conflict({ id: 'secret-proposal', issueKey: undefined, projectKey: 'SECRET' }));
    for (const issueKey of ['PAY-1', 'PAY-2']) await store.putOverride({ decisionId: 'd-card', issueKey, state: 'reported', byAccountId: 'developer', note: `Report ${issueKey}`, at: NOW.toISOString() });
    const result = await invoke('reviewQueue');
    expect(result.ok).toBe(true);
    expect(result.data.conflicts.map((c: Conflict) => c.id)).toEqual(['conflict-1', 'proposal']);
    expect(result.data.reports.map((r: { issueKey: string }) => r.issueKey)).toEqual(['PAY-1']);
    expect(JSON.stringify(result)).not.toContain('Secret issue request');
    expect(Object.keys(result.data.conflictActions)).toEqual(['conflict-1', 'proposal']);
  });

  it.each([false, true])('filters trial hits even when owner/admin=%s can browse the project', async (admin) => {
    h.admin = admin;
    await store.insertConflict(conflict({ status: 'shadow' }));
    await store.insertConflict(conflict({ id: 'hidden', issueKey: 'PAY-2', status: 'shadow' }));
    const result = await invoke('trialHits', { id: 'd-card' });
    expect(result.data.map((c: Conflict) => c.id)).toEqual(['conflict-1']);
  });

  it('redacts receipts for issues hidden by issue security', async () => {
    await runCheck(deps, action({}, { key: 'PAY-2', summary: 'Store card numbers' }));
    h.admin = true;
    const result = await invoke('recentReceipts');
    expect(result.data[0]).toMatchObject({ projectKey: 'Hidden' });
    expect(result.data[0].issueKey).toBeUndefined();
    expect(result.data[0].actorAccountId).toBeUndefined();
  });

  it.each(['requestException', 'resolveConflict', 'setPathOverride'])('rejects %s for an inaccessible issue', async (name) => {
    await store.insertConflict(conflict({ issueKey: 'PAY-2' }));
    const result = await invoke(name, { conflictId: 'conflict-1', decisionId: 'd-card', issueKey: 'PAY-2', resolution: 'grant_exception', state: 'confirmed', note: 'Allow it' });
    expect(result).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect((await store.getConflict('conflict-1'))?.status).toBe('open');
    expect(store.overrides).toHaveLength(0);
  });

  it('treats permission API errors as hidden', async () => {
    h.jira.mockRejectedValue(new Error('Jira unavailable'));
    expect(await browsableIssues(['PAY-1'])).toEqual(new Set());
  });
});

describe('independent administrator approval', () => {
  it('gives an independent administrator an actionable queue and permits the grant', async () => {
    h.admin = true;
    await store.insertConflict(conflict({ actorAccountId: OWNER }));
    const result = await invoke('reviewQueue', {}, 'independent-admin');
    expect(result.data.conflicts.map((c: Conflict) => c.id)).toEqual(['conflict-1']);
    expect(result.data.conflictActions['conflict-1']).toMatchObject({ uphold: false, grantException: true, supersede: false });
    expect(await invoke('resolveConflict', { conflictId: 'conflict-1', resolution: 'grant_exception', note: 'Independent approval' }, 'independent-admin')).toMatchObject({ ok: true });
  });

  it('hides self-approval and rejects it in the backend', async () => {
    h.admin = true;
    await store.insertConflict(conflict({ actorAccountId: OWNER }));
    const result = await invoke('reviewQueue');
    expect(result.data.conflictActions['conflict-1']).toMatchObject({ uphold: true, grantException: false, needsIndependentApproval: true });
    expect(await invoke('resolveConflict', { conflictId: 'conflict-1', resolution: 'grant_exception', note: 'Self approval' })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('does not offer stand-in approval to an administrator who also tried the work', async () => {
    h.admin = true;
    await store.insertConflict(conflict({ actorAccountId: OWNER, raisedBy: ['independent-admin'] }));
    const result = await invoke('reviewQueue', {}, 'independent-admin');
    expect(result.data.conflicts).toEqual([]);
  });

  it('keeps the owner queue when independent approval is disabled', async () => {
    h.admin = true;
    await store.setSetting(INDEPENDENT_APPROVAL_KEY, 'false');
    await store.insertConflict(conflict({ actorAccountId: OWNER }));
    expect((await invoke('reviewQueue', {}, 'independent-admin')).data.conflicts).toEqual([]);
    expect((await invoke('reviewQueue')).data.conflictActions['conflict-1'].grantException).toBe(true);
  });

  it('offers only the original owner approver a retry while a grant is pending', async () => {
    await store.insertConflict(conflict({ raisedBy: [OWNER], pendingGrant: {
      exception: { id: 'grant-1', decisionId: 'd-card', issueKey: 'PAY-1', grantedByAccountId: OWNER, reason: 'Previously approved', createdAt: NOW.toISOString() },
      participants: ['developer'],
    } }));
    const response = await invoke('reviewQueue');
    expect(response.data.conflictActions['conflict-1']).toMatchObject({ grantException: true, uphold: false, withdraw: false, supersede: false });
    h.admin = true;
    const unrelated = await invoke('reviewQueue', {}, 'unrelated-admin');
    expect(unrelated.data.conflictActions['conflict-1']?.grantException ?? false).toBe(false);
    expect(unrelated.data.conflictActions['conflict-1']?.uphold ?? false).toBe(false);
    expect(unrelated.data.conflictActions['conflict-1']?.withdraw ?? false).toBe(false);
    expect(unrelated.data.conflictActions['conflict-1']?.supersede ?? false).toBe(false);
  });

  it('keeps a pending administrator retry available after a later attempt', async () => {
    h.admin = true;
    await store.insertConflict(conflict({ actorAccountId: OWNER, raisedBy: ['independent-admin'], pendingGrant: {
      exception: { id: 'grant-1', decisionId: 'd-card', issueKey: 'PAY-1', grantedByAccountId: 'independent-admin', reason: 'Independent approval', createdAt: NOW.toISOString() },
      participants: [OWNER],
    } }));
    const response = await invoke('reviewQueue', {}, 'independent-admin');
    expect(response.data.conflicts.map((c: Conflict) => c.id)).toEqual(['conflict-1']);
    expect(response.data.conflictActions['conflict-1']).toMatchObject({ grantException: true, uphold: false, withdraw: false, supersede: false });
  });
});
