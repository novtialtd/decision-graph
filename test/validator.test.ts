import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/sql', () => ({ sql: {}, migrationRunner: {} }));
vi.mock('@forge/events', () => ({ Queue: class {} }));
vi.mock('@forge/api', () => ({ default: { asApp: () => ({ requestJira: h.requestJira }) }, route: () => '', getAppContext: () => ({}) }));

const h = vi.hoisted(() => ({ deps: undefined as unknown, failClosed: false, requestJira: vi.fn() }));
vi.mock('../src/handlers/runtime', () => ({
  deps: () => h.deps,
  failClosed: () => h.failClosed,
  installContextOf: () => undefined,
  syncAgentChecks: async () => undefined,
}));
vi.mock('../src/adapters/app-properties', () => ({
  jiraAppProperties: {
    listKeys: async () => [],
    get: async () => null,
    put: async () => {
      throw new Error('properties down');
    },
    remove: async () => undefined,
  },
}));
vi.mock('../src/adapters/jira', async (original) => ({
  ...(await original<typeof import('../src/adapters/jira')>()),
  accountInfo: async (accountId: string | undefined) => accountId ? {
    accountId,
    accountType: accountId === 'automation-account' ? 'app' : 'atlassian',
    displayName: accountId === 'automation-account' ? 'Automation for Jira' : 'Person',
    active: true,
  } : null,
  fetchWorkItem: async () => ({ key: 'PAY-42', projectKey: 'PAY', summary: 'Store card numbers', labels: [], components: [], fields: {} }),
  jiraNotifier: {
    conflict: async () => {
      throw new Error('comment failed');
    },
    request: async () => undefined,
  },
}));

import { validateTransition } from '../src/handlers/jira-events';
import { MemoryStore } from '../src/storage/memory';
import { resolveConflict } from '../src/services/reviews';
import { decision, NOW, OWNER } from './fixtures';

let store: MemoryStore;
const move = (accountId = 'acc-dev', statusId = '3') => validateTransition({ issue: { key: 'PAY-42' }, user: { accountId }, transition: { to: { id: statusId } } });

beforeEach(async () => {
  store = new MemoryStore();
  let n = 0;
  h.deps = { store, now: () => NOW, newId: () => `id-${++n}` };
  h.failClosed = false;
  h.requestJira.mockResolvedValue({ ok: true, json: async () => ({ name: 'In Progress' }) });
  await store.insertDecision(decision());
});

describe('workflow validator', () => {
  it('blocks, records and survives a failing owner notification', async () => {
    expect((await move()).result).toBe(false);
    expect(store.receipts).toHaveLength(1);
    expect(store.receipts[0].actorAccountId).toBe('acc-dev');
  });

  it('blocks automation using the actor in the documented validator payload', async () => {
    await store.updateDecision(decision({ enforcement: 'warn', agentPolicy: 'require_human', version: 2 }), 1);
    expect((await move('automation-account')).result).toBe(false);
    expect(store.receipts[0]).toMatchObject({ actorAccountId: 'automation-account', actorType: 'automation', verdict: 'block' });
  });

  it('keeps connected metadata in the audit record and omits it from transition errors', async () => {
    await store.updateDecision(decision({ sourcePageId: '99', reach: 'connected', scope: { projectKeys: [], issueTypes: [], labels: [], components: [] }, agentPolicy: 'require_human', version: 2 }), 1);
    await store.setSetting('graph.refreshedAt', NOW.toISOString());
    await store.replaceEdgesFrom('issue:PAY-42', [{ from: 'issue:PAY-42', to: 'issue:SECRET-7', type: 'parent' }]);
    await store.replaceEdgesFrom('issue:SECRET-7', [{ from: 'issue:SECRET-7', to: 'page:99', type: 'page_link', toLabel: 'Confidential acquisition targets' }]);
    const response = await move('automation-account');
    expect(response.result).toBe(false);
    expect(response.errorMessage).toContain('Blocked by team decisions');
    expect(response.errorMessage).not.toContain('SECRET-7');
    expect(response.errorMessage).not.toContain('Confidential acquisition targets');
    expect(store.receipts[0].paths?.join(' ')).toContain('SECRET-7');
    expect(store.receipts[0].paths?.join(' ')).toContain('Confidential acquisition targets');
  });

  it('remembers an owner transition so the owner cannot approve their own exception', async () => {
    await move(OWNER);
    const conflict = [...store.conflicts.values()][0];
    await expect(resolveConflict(h.deps as Parameters<typeof resolveConflict>[0], { conflictId: conflict.id, resolution: 'grant_exception', note: 'Approve' }, OWNER)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each([429, 503])('honors closed failure mode when status lookup returns HTTP %s', async (status) => {
    h.requestJira.mockResolvedValue({ ok: false, status });
    h.failClosed = true;
    expect((await move('acc-dev', String(status))).result).toBe(false);
    expect(store.receipts).toHaveLength(0);
  });

  it('honors closed failure mode when Jira omits the status name', async () => {
    h.requestJira.mockResolvedValue({ ok: true, json: async () => ({}) });
    h.failClosed = true;
    expect((await move('acc-dev', 'missing-name')).result).toBe(false);
    expect(store.receipts).toHaveLength(0);
  });

  it('still blocks when neither the receipt nor the queue can be written', async () => {
    store.insertReceipt = async () => {
      throw new Error('storage down');
    };
    const r = await move();
    expect(r.result).toBe(false);
    expect(r.errorMessage).toContain('Blocked by team decisions');
  });

  it('follows FAIL_MODE only when the check itself cannot run', async () => {
    store.listDecisions = async () => {
      throw new Error('storage down');
    };
    expect((await move()).result).toBe(true);
    h.failClosed = true;
    expect((await move()).result).toBe(false);
  });
});
