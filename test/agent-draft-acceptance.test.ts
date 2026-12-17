import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deps } from '../src/services/context';

const h = vi.hoisted(() => ({ deps: undefined as unknown }));
vi.mock('@forge/api', () => ({ default: {}, route: () => '' }));
vi.mock('../src/handlers/runtime', () => ({
  deps: () => h.deps,
  safely: async (fn: () => Promise<unknown>) => {
    try { return { ok: true, data: await fn() }; }
    catch (error) { return { ok: false, error: (error as Error).message }; }
  },
}));

import { draftDecision } from '../src/handlers/rovo';
import { changeStatus, createDecision, proposeDecision } from '../src/services/decisions';
import { check } from '../src/domain/engine';
import { MemoryStore } from '../src/storage/memory';
import { action, NOW, OWNER } from './fixtures';

let store: MemoryStore;
let deps: Deps;
const constraint = { kind: 'forbid_labels', labels: ['legacy'] };
const payload = {
  title: 'No legacy work',
  statement: 'New work must not use the legacy integration.',
  projectKeys: 'PAY',
  constraintsJson: JSON.stringify([constraint]),
};
const draft = { title: payload.title, statement: payload.statement, ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [constraint] };

beforeEach(() => {
  store = new MemoryStore();
  let n = 0;
  deps = { store, now: () => NOW, newId: () => `draft-${++n}` };
  h.deps = deps;
});

describe('agent drafts require human acceptance', () => {
  it.each([undefined, OWNER, `${OWNER}:agent`, 'another-owner'])('keeps the draft proposed when the requested owner is %s', async (ownerAccountId) => {
    const response = await draftDecision({ ...payload, ...(ownerAccountId ? { ownerAccountId } : {}) }, { principal: { accountId: OWNER } });
    const [saved] = await store.listDecisions();
    expect(saved.status).toBe('proposed');
    expect(saved.ownerAccountId).toBe(ownerAccountId ?? OWNER);
    expect(response).toContain(`decision ${saved.id}`);
    expect(response).toContain(`as ${saved.status.toUpperCase()}`);
    expect(check({ action: action({}, { labels: ['legacy'] }), decisions: [saved], exceptions: [], now: NOW }).verdict).toBe('allow');
  });

  it('does not accept even when the caller supplies a requested status or actor', async () => {
    await draftDecision({ ...payload, ownerAccountId: `${OWNER}:agent`, status: 'accepted', actorAccountId: `${OWNER}:agent` }, { principal: { accountId: OWNER } });
    expect((await store.listDecisions())[0].status).toBe('proposed');
  });

  it('requires a trusted requesting identity', async () => {
    const response = await draftDecision({ ...payload, accountId: OWNER, ownerAccountId: OWNER });
    expect(response).toContain('Could not identify the requesting user');
    expect(await store.listDecisions()).toEqual([]);
  });

  it('the proposal service cannot be instructed to accept a decision', async () => {
    const saved = await proposeDecision(deps, { ...draft, status: 'accepted', trialDays: 7 });
    expect(saved.status).toBe('proposed');
    expect(saved.trialUntil).toBeUndefined();
  });

  it('the named human owner can accept a draft, after which its rule is enforced', async () => {
    await draftDecision(payload, { principal: { accountId: OWNER } });
    const [saved] = await store.listDecisions();
    await expect(changeStatus(deps, saved.id, 'accepted', 'another-user')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const accepted = await changeStatus(deps, saved.id, 'accepted', OWNER);
    expect(accepted.status).toBe('accepted');
    expect(check({ action: action({}, { labels: ['legacy'] }), decisions: [accepted], exceptions: [], now: NOW }).verdict).toBe('block');
  });

  it('ordinary owner-created UI decisions retain immediate scoped acceptance', async () => {
    expect((await createDecision(deps, draft, OWNER)).status).toBe('accepted');
  });
});
