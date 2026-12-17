import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../src/services/context';

const h = vi.hoisted(() => ({
  deps: undefined as unknown as Deps,
  accountId: '',
  userStatus: 200,
  userBody: undefined as unknown,
  networkFailure: false,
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

import { accountInfo } from '../src/adapters/jira';
import { onIssueEvent, validateTransition } from '../src/handlers/jira-events';
import { MemoryStore } from '../src/storage/memory';
import { decision, NOW } from './fixtures';

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
const rawIssue = {
  key: 'PAY-42',
  fields: { summary: 'Store card numbers', project: { key: 'PAY' }, issuetype: { name: 'Story' }, labels: [], components: [] },
};
let store: MemoryStore;
let accountSequence = 0;
const move = (withActor = true) => validateTransition({
  issue: { key: 'PAY-42' },
  ...(withActor ? { user: { accountId: h.accountId } } : {}),
  transition: { to: { id: 'actor-check-done' } },
});
const issueEvent = () => onIssueEvent({
  eventType: 'avi:jira:updated:issue', issue: { key: 'PAY-42' }, atlassianId: h.accountId,
  changelog: { items: [{ field: 'summary' }] },
});

beforeEach(async () => {
  vi.stubEnv('FAIL_MODE', 'closed');
  store = new MemoryStore();
  let id = 0;
  h.deps = { store, now: () => NOW, newId: () => `actor-failure-${++id}` };
  h.accountId = `actor-lookup-${++accountSequence}`;
  h.userStatus = 200;
  h.userBody = { accountId: h.accountId, accountType: 'app', displayName: 'Automation for Jira', active: true };
  h.networkFailure = false;
  h.jira.mockReset();
  h.jira.mockImplementation(async (url: string) => {
    if (url.includes('/user?')) {
      if (h.networkFailure) throw new Error('User API temporarily unavailable');
      return h.userStatus === 200 ? ok(h.userBody) : { ok: false, status: h.userStatus };
    }
    if (url.includes('/status/')) return ok({ name: 'Done' });
    if (url.includes('/remotelink')) return ok([]);
    if (url.includes('/comment')) return ok({});
    if (url.includes('/issue/PAY-42')) return ok(rawIssue);
    throw new Error(`Unexpected Jira request: ${url}`);
  });
  await store.insertDecision(decision({ enforcement: 'warn', agentPolicy: 'require_human' }));
});

afterEach(() => vi.unstubAllEnvs());

describe('actor lookup failures during enforcement', () => {
  it.each([401, 403, 404, 429, 500, 503])('honors closed failure mode for HTTP %s and recovers in the same runtime', async (status) => {
    h.userStatus = status;
    expect(await move()).toMatchObject({ result: false, errorMessage: expect.stringContaining('could not check') });
    expect(store.receipts).toEqual([]);
    h.userStatus = 200;
    expect(await move()).toMatchObject({ result: false, errorMessage: expect.stringContaining('Blocked by team decisions') });
    expect(store.receipts).toHaveLength(1);
    expect(store.receipts[0]).toMatchObject({ actorAccountId: h.accountId, actorType: 'automation', verdict: 'block' });
    expect(h.jira.mock.calls.filter(([url]) => url.includes('/user?'))).toHaveLength(2);
  });

  it('retries a thrown lookup failure rather than caching a human classification', async () => {
    h.networkFailure = true;
    expect((await move()).result).toBe(false);
    expect(store.receipts).toEqual([]);
    h.networkFailure = false;
    expect((await move()).result).toBe(false);
    expect(store.receipts[0]).toMatchObject({ actorType: 'automation', verdict: 'block' });
  });

  it.each([
    null,
    { accountId: 'another-account', accountType: 'atlassian' },
    { accountType: 'atlassian' },
    { accountId: '$current' },
    { accountId: '$current', accountType: '' },
    { accountId: '$current', accountType: 'unknown' },
    {},
  ])('does not default incomplete or mismatched account information to human: %j', async (body) => {
    h.userBody = body?.accountId === '$current' ? { ...body, accountId: h.accountId } : body;
    expect((await move()).result).toBe(false);
    expect(store.receipts).toEqual([]);
    h.userBody = { accountId: h.accountId, accountType: 'app', displayName: 'Automation for Jira' };
    expect((await move()).result).toBe(false);
    expect(store.receipts[0]).toMatchObject({ actorType: 'automation', verdict: 'block' });
  });

  it('uses the configured open failure mode without recording an unverified human verdict', async () => {
    vi.stubEnv('FAIL_MODE', 'open');
    h.userStatus = 503;
    expect(await move()).toEqual({ result: true });
    expect(store.receipts).toEqual([]);
    h.userStatus = 200;
    expect((await move()).result).toBe(false);
    expect(store.receipts[0].actorType).toBe('automation');
  });

  it('does not assume a missing actor is human in closed failure mode', async () => {
    expect((await move(false)).result).toBe(false);
    expect(store.receipts).toEqual([]);
    expect(h.jira.mock.calls.some(([url]) => url.includes('/user?'))).toBe(false);
  });

  it('keeps normal warning behavior for a verified human', async () => {
    h.userBody = { accountId: h.accountId, accountType: 'atlassian', displayName: 'Developer' };
    expect((await move()).result).toBe(true);
    expect(store.receipts[0]).toMatchObject({ actorType: 'human', verdict: 'warn' });
  });

  it('continues to block verified app accounts that are not Jira Automation', async () => {
    h.userBody = { accountId: h.accountId, accountType: 'app', displayName: 'Decision assistant' };
    expect((await move()).result).toBe(false);
    expect(store.receipts[0]).toMatchObject({ actorType: 'rovo_agent', verdict: 'block' });
  });

  it('does not record an issue-event actor as human during an outage and retries on the next event', async () => {
    h.userStatus = 503;
    await issueEvent();
    expect(store.receipts).toEqual([]);
    h.userStatus = 200;
    await issueEvent();
    expect(store.receipts[0]).toMatchObject({ actorType: 'automation', verdict: 'block' });
  });

  it('keeps optional account enrichment nullable and retries after recovery', async () => {
    h.userStatus = 503;
    expect(await accountInfo(h.accountId)).toBeNull();
    h.userStatus = 200;
    expect(await accountInfo(h.accountId)).toMatchObject({ accountType: 'app' });
  });
});
