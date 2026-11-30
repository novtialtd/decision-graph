import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/sql', () => ({ sql: {}, migrationRunner: {} }));
vi.mock('@forge/events', () => ({ Queue: class {} }));
vi.mock('@forge/api', () => ({ default: {}, route: () => '', getAppContext: () => ({}) }));

const h = vi.hoisted(() => ({ deps: undefined as unknown, failClosed: false }));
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
  statusName: async () => 'In Progress',
  accountInfo: async () => null,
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
import { decision, NOW } from './fixtures';

let store: MemoryStore;
const move = () => validateTransition({ issue: { key: 'PAY-42' }, transition: { to: { id: '3' } } }, { accountId: 'acc-dev' });

beforeEach(async () => {
  store = new MemoryStore();
  let n = 0;
  h.deps = { store, now: () => NOW, newId: () => `id-${++n}` };
  h.failClosed = false;
  await store.insertDecision(decision());
});

describe('workflow validator', () => {
  it('blocks, records and survives a failing owner notification', async () => {
    expect((await move()).result).toBe(false);
    expect(store.receipts).toHaveLength(1);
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
