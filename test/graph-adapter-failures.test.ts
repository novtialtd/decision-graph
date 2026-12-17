import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../src/services/context';

const h = vi.hoisted(() => ({
  deps: undefined as unknown as Deps,
  remoteStatus: 200,
  networkFailure: false,
  pageLinked: true,
  jira: vi.fn(),
}));

vi.mock('@forge/sql', () => ({ sql: {}, migrationRunner: {}, ForgeSQLAPIError: class extends Error {} }));
vi.mock('@forge/events', () => ({ Queue: class {} }));
vi.mock('@forge/api', () => ({
  default: { asApp: () => ({ requestJira: h.jira }), asUser: () => ({ requestJira: h.jira }) },
  route: (parts: TemplateStringsArray, ...values: unknown[]) => parts.reduce((out, part, i) => out + part + (values[i] ?? ''), ''),
  getAppContext: () => ({}),
}));
vi.mock('../src/handlers/runtime', async (original) => ({
  ...(await original<typeof import('../src/handlers/runtime')>()),
  deps: () => h.deps,
}));

import { forgeGraphSource } from '../src/adapters/jira';
import { validateTransition } from '../src/handlers/jira-events';
import { failClosed } from '../src/handlers/runtime';
import { GRAPH_REFRESHED_KEY, refreshNeighbourhood, sweep } from '../src/services/graph';
import { MemoryStore } from '../src/storage/memory';
import { decision, NOW, OWNER } from './fixtures';

const rawIssue = {
  key: 'PAY-42',
  fields: { summary: 'Store card numbers', project: { key: 'PAY' }, issuetype: { name: 'Story' }, labels: [], components: [], status: { name: 'To Do' } },
};
const pageEdge = { from: 'issue:PAY-42', to: 'page:123', type: 'page_link' as const, toLabel: 'Payments policy' };
const previousRefresh = new Date(NOW.getTime() - 3_600_000).toISOString();
const move = () => validateTransition({ issue: { key: 'PAY-42' }, user: { accountId: 'graph-developer' }, transition: { to: { id: 'graph-done' } } });
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
let store: MemoryStore;

beforeEach(async () => {
  vi.stubEnv('FAIL_MODE', 'closed');
  store = new MemoryStore();
  let id = 0;
  h.deps = { store, now: () => NOW, newId: () => `graph-failure-${++id}` };
  h.remoteStatus = 200;
  h.networkFailure = false;
  h.pageLinked = true;
  h.jira.mockReset();
  h.jira.mockImplementation(async (url: string) => {
    if (url.includes('/remotelink')) {
      if (h.networkFailure) throw new Error('Temporary remote-link network failure');
      if (h.remoteStatus !== 200) return { ok: false, status: h.remoteStatus };
      return ok(h.pageLinked ? [{ application: { type: 'com.atlassian.confluence' }, object: { url: 'https://example.atlassian.net/wiki/spaces/ARCH/pages/123/Policy', title: 'Payments policy' } }] : []);
    }
    if (url.includes('/search/jql')) return ok({ issues: [rawIssue], isLast: true });
    if (url.includes('/status/')) return ok({ name: 'Done' });
    if (url.includes('/user?')) return ok({ accountId: 'graph-developer', accountType: 'atlassian', displayName: 'Developer', active: true });
    if (url.includes('/comment')) return ok({});
    if (url.includes('/issue/PAY-42')) return ok(rawIssue);
    throw new Error(`Unexpected Jira request: ${url}`);
  });
  await store.insertDecision(decision({ sourcePageId: '123', sourceUrl: 'https://example.atlassian.net/wiki/spaces/ARCH/pages/123/Policy', reach: 'connected' }));
  await store.replaceEdgesFrom('issue:PAY-42', [pageEdge]);
  await store.putOverride({ decisionId: 'd-card', issueKey: 'PAY-42', state: 'confirmed', byAccountId: OWNER, at: NOW.toISOString() });
  await store.setSetting(GRAPH_REFRESHED_KEY, previousRefresh);
});

afterEach(() => vi.unstubAllEnvs());

describe('remote-link refresh failures', () => {
  it.each([429, 503])('keeps a confirmed block and the previous graph after remote-link HTTP %s', async (status) => {
    expect(failClosed()).toBe(true);
    expect((await move()).result).toBe(false);
    h.remoteStatus = status;
    await expect(forgeGraphSource.issueEdges('PAY-42')).rejects.toMatchObject({ status });
    await expect(refreshNeighbourhood(h.deps, forgeGraphSource, 'PAY-42')).rejects.toThrow(`HTTP ${status}`);
    expect(await sweep(h.deps, forgeGraphSource, { days: 2, cap: 500 })).toEqual({ refreshed: 0, failed: 1 });
    expect(await store.listEdgesFrom(['issue:PAY-42'])).toEqual([pageEdge]);
    expect(await store.getSetting(GRAPH_REFRESHED_KEY)).toBe(previousRefresh);
    const result = await move();
    expect(result.result).toBe(false);
    expect(result.errorMessage).toContain('Blocked by team decisions');
  });

  it('preserves the cached graph when fetching remote links throws', async () => {
    h.networkFailure = true;
    await expect(refreshNeighbourhood(h.deps, forgeGraphSource, 'PAY-42')).rejects.toThrow(/remote-link network failure/);
    expect(await sweep(h.deps, forgeGraphSource, { days: 2, cap: 500 })).toEqual({ refreshed: 0, failed: 1 });
    expect(await store.listEdgesFrom(['issue:PAY-42'])).toEqual([pageEdge]);
    expect(await store.getSetting(GRAPH_REFRESHED_KEY)).toBe(previousRefresh);
    expect((await move()).result).toBe(false);
  });

  it('does not mark an initial failed refresh as fresh', async () => {
    const empty = new MemoryStore();
    h.remoteStatus = 429;
    expect(await sweep({ ...h.deps, store: empty }, forgeGraphSource, { days: 30, cap: 1000 })).toEqual({ refreshed: 0, failed: 1 });
    expect(await empty.getSetting(GRAPH_REFRESHED_KEY)).toBeNull();
    expect(await empty.listEdgesFrom(['issue:PAY-42'])).toEqual([]);
  });

  it('still removes cached links after a successful response confirms there are none', async () => {
    expect((await move()).result).toBe(false);
    h.pageLinked = false;
    expect(await sweep(h.deps, forgeGraphSource, { days: 2, cap: 500 })).toEqual({ refreshed: 1, failed: 0 });
    expect(await store.listEdgesFrom(['issue:PAY-42'])).toEqual([]);
    expect(await store.getSetting(GRAPH_REFRESHED_KEY)).toBe(NOW.toISOString());
    expect((await move()).result).toBe(true);
  });
});
