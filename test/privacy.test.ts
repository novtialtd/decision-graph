import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../src/services/context';
import type { GraphSource } from '../src/services/graph';
import type { SharedProperties } from '../src/storage/shared-map';
import type { WorkSearch } from '../src/adapters/jira';

const h = vi.hoisted(() => ({
  deps: undefined as unknown,
  graph: undefined as unknown,
  shared: undefined as unknown,
  handlers: {} as Record<string, (request: unknown) => Promise<any>>,
  visibleIssues: new Set<string>(),
  jira: vi.fn(),
  search: vi.fn(),
}));

vi.mock('@forge/resolver', () => ({ default: class {
  define(name: string, fn: (request: unknown) => Promise<any>) { h.handlers[name] = fn; }
  getDefinitions() { return h.handlers; }
} }));
vi.mock('@forge/api', () => ({
  default: { asUser: () => ({ requestJira: h.jira }) },
  route: (parts: TemplateStringsArray, ...values: unknown[]) => parts.reduce((out, part, i) => out + part + (values[i] ?? ''), ''),
  getAppContext: () => ({}),
}));
vi.mock('../src/adapters/jira', async (original) => ({
  ...(await original<typeof import('../src/adapters/jira')>()),
  forgeGraphSource: { issueEdges: (key: string) => (h.graph as GraphSource).issueEdges(key) },
  forgeWorkSearch: { search: (...args: Parameters<WorkSearch['search']>) => h.search(...args) },
  jiraNotifier: { conflict: async () => undefined, request: async () => undefined },
}));
vi.mock('../src/adapters/app-properties', () => ({ jiraAppProperties: {
  listKeys: () => (h.shared as SharedProperties).listKeys(),
  get: (key: string) => (h.shared as SharedProperties).get(key),
  put: (key: string, value: unknown) => (h.shared as SharedProperties).put(key, value),
  remove: (key: string) => (h.shared as SharedProperties).remove(key),
} }));
vi.mock('../src/handlers/runtime', () => ({
  deps: () => h.deps,
  runsInJira: () => true,
  syncAgentChecks: async () => undefined,
  safely: async (fn: () => Promise<unknown>) => {
    try { return { ok: true, data: await fn() }; }
    catch (error) { const e = error as { message: string; code?: string }; return { ok: false, error: e.message, code: e.code ?? 'INTERNAL' }; }
  },
}));

import '../src/handlers/resolvers';
import { checkPlanMcp, checkPlanRovo } from '../src/handlers/rovo';
import { withVisiblePaths } from '../src/adapters/jira';
import { MemoryStore } from '../src/storage/memory';
import { runCheck } from '../src/services/checks';
import { verifyChain } from '../src/domain/receipt';
import { FakeProperties } from './fake-properties';
import { action, decision, NOW, OWNER } from './fixtures';

const PRIVATE_KEY = 'SECRET-7';
const PRIVATE_PAGE = 'Confidential acquisition targets';
let store: MemoryStore;
let deps: Deps;
let conflictId: string;

const invoke = (name: string, payload: Record<string, unknown> = {}) => h.handlers[name]({
  payload,
  context: { accountId: OWNER, extension: { issue: { key: 'PUB-1' } } },
});
const expectPrivateMetadataHidden = (value: unknown) => {
  expect(JSON.stringify(value)).not.toContain(PRIVATE_KEY);
  expect(JSON.stringify(value)).not.toContain(PRIVATE_PAGE);
};

beforeEach(async () => {
  store = new MemoryStore();
  let n = 0;
  deps = { store, now: () => NOW, newId: () => `privacy-${++n}` };
  h.deps = deps;
  h.shared = new FakeProperties();
  h.visibleIssues = new Set(['PUB-1']);
  const publicEdges = [{ from: 'issue:PUB-1', to: `issue:${PRIVATE_KEY}`, type: 'issue_link' as const, linkType: 'Blocks', toLabel: 'blocks' }];
  const privateEdges = [{ from: `issue:${PRIVATE_KEY}`, to: 'page:99', type: 'page_link' as const, toLabel: PRIVATE_PAGE }];
  h.graph = {
    issueEdges: async (key: string) => key === 'PUB-1' ? { key, edges: publicEdges } : key === PRIVATE_KEY ? { key, edges: privateEdges } : null,
    recentlyUpdated: async () => [],
  } satisfies GraphSource;
  await store.replaceEdgesFrom('issue:PUB-1', publicEdges);
  await store.replaceEdgesFrom(`issue:${PRIVATE_KEY}`, privateEdges);
  await store.setSetting('graph.refreshedAt', NOW.toISOString());
  await store.setSetting('graph.strongIssueLinks', JSON.stringify(['Blocks']));
  await store.insertDecision(decision({ sourcePageId: '99', reach: 'connected', enforcement: 'warn', scope: { projectKeys: [], issueTypes: [], labels: [], components: [] } }));
  const work = { key: 'PUB-1', projectKey: 'PUB', summary: 'Store card numbers', labels: [], components: [], fields: {} };
  const checked = await runCheck(deps, action({ actorAccountId: 'developer' }, work));
  conflictId = checked.conflicts[0].id;
  h.jira.mockReset();
  h.jira.mockImplementation(async (url: string) => {
    if (url.includes('/mypermissions')) return { ok: true, json: async () => ({ permissions: { ADMINISTER: { havePermission: false } } }) };
    const key = /\/issue\/([^?]+)/.exec(url)?.[1];
    return { ok: Boolean(key && h.visibleIssues.has(key)), status: 404, json: async () => ({ key, fields: { summary: work.summary, project: { key: 'PUB' }, labels: [], components: [] } }) };
  });
  h.search.mockReset();
  // Jira search runs as the caller and includes only the public work item.
  h.search.mockResolvedValue({ items: [work], truncated: false });
});

describe('public projections of connected work', () => {
  it.each(['issuePanel', 'reviewQueue', 'trialHits'])('redacts paths returned by %s', async (name) => {
    if (name === 'trialHits') await store.insertConflict({ ...(await store.getConflict(conflictId))!, id: 'trial-hit', status: 'shadow' });
    const response = await invoke(name, { id: 'd-card', visibleIssues: [PRIVATE_KEY] });
    expect(response.ok).toBe(true);
    expectPrivateMetadataHidden(response.data);
    expect((await store.getConflict(conflictId))!.path!.join(' ')).toContain(PRIVATE_PAGE);
  });

  it.each(['waived', 'shadow'] as const)('redacts the issue panel %s branch', async (branch) => {
    if (branch === 'waived') {
      await store.insertException({ id: 'exception', decisionId: 'd-card', issueKey: 'PUB-1', grantedByAccountId: OWNER, reason: 'Allowed', createdAt: NOW.toISOString() });
    } else {
      const current = (await store.getDecision('d-card'))!;
      await store.updateDecision({ ...current, version: current.version + 1, trialUntil: new Date(NOW.getTime() + 86_400_000).toISOString() }, current.version);
    }
    const response = await invoke('issuePanel');
    expect(response.data.result[branch]).not.toHaveLength(0);
    expectPrivateMetadataHidden(response.data);
  });

  it('omits receipt paths without rewriting stored receipts or their hashes', async () => {
    const before = await store.latestReceipt();
    const response = await invoke('recentReceipts');
    expect(response.data[0]).not.toHaveProperty('paths');
    expect(response.data[0].hash).toBe(before!.hash);
    expectPrivateMetadataHidden(response.data);
    expect(await store.latestReceipt()).toEqual(before);
    expect(before!.paths!.join(' ')).toContain(PRIVATE_KEY);
    expect(verifyChain(store.receipts)).toBeNull();
  });

  it('redacts exception request responses', async () => {
    const response = await invoke('requestException', { conflictId, note: 'Please review' });
    expect(response.ok).toBe(true);
    expectPrivateMetadataHidden(response.data);
  });

  it.each(['uphold', 'grant_exception', 'withdraw'])('redacts %s mutation responses', async (resolution) => {
    const response = await invoke('resolveConflict', { conflictId, resolution, note: 'Reviewed by owner' });
    expect(response.ok).toBe(true);
    expectPrivateMetadataHidden(response.data);
  });

  it.each(['decisionImpact', 'previewImpact'])('redacts %s paths and omits the internal query', async (name) => {
    const draft = (await store.getDecision('d-card'))!;
    const response = await invoke(name, { id: 'd-card', draft });
    expect(response.ok).toBe(true);
    expect(response.data.affected).toHaveLength(1);
    expect(response.data).not.toHaveProperty('jql');
    expectPrivateMetadataHidden(response.data);
  });

  it.each([checkPlanMcp, checkPlanRovo])('redacts agent answers using Jira access rather than caller claims', async (checkPlan) => {
    const answer = await checkPlan({ plan: 'Store card numbers', issueKey: 'PUB-1', visibleIssues: [PRIVATE_KEY] }, { principal: { accountId: 'developer' }, installContext: 'ari:cloud:jira::site/test' });
    expect(answer).toContain('Verdict: WARN');
    expectPrivateMetadataHidden(answer);
    expect((await store.latestReceipt())!.paths!.join(' ')).toContain(PRIVATE_KEY);
  });

  it('omits page titles even when a path has no issue keys', async () => {
    expect(await withVisiblePaths([{ path: [`page "${PRIVATE_PAGE}"`] }])).toEqual([{ path: ['decision page'] }]);
  });

  it('keeps an intermediate issue key only once Jira confirms access', async () => {
    h.visibleIssues.add(PRIVATE_KEY);
    const shown = await withVisiblePaths([{ path: ['PUB-1', `blocks ${PRIVATE_KEY}`, `page "${PRIVATE_PAGE}"`] }]);
    expect(shown[0].path).toEqual(['PUB-1', `blocks ${PRIVATE_KEY}`, 'decision page']);
  });
});
