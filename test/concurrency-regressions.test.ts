import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/storage/memory';
import type { Deps } from '../src/services/context';
import { runCheck } from '../src/services/checks';
import { myReviewQueue, requestException, resolveConflict } from '../src/services/reviews';
import { checkForAgent, importOutbox } from '../src/services/agent-outbox';
import { evidenceReport } from '../src/services/evidence';
import { FakeProperties } from './fake-properties';
import { action, decision, NOW, OWNER } from './fixtures';

let store: MemoryStore;
let deps: Deps;
const work = { key: 'PAY-9', summary: 'Store card numbers' };

beforeEach(async () => {
  store = new MemoryStore();
  let id = 0;
  deps = { store, now: () => NOW, newId: () => `id-${++id}` };
  await store.insertDecision(decision());
});

/** Hold the first update until another writer has committed its own view. */
function holdFirstUpdate() {
  const update = store.updateConflict.bind(store);
  let held = false;
  let unblock!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const release = new Promise<void>((resolve) => { unblock = resolve; });
  store.updateConflict = async (c, status, version) => {
    if (!held) {
      held = true;
      entered();
      await release;
    }
    return update(c, status, version);
  };
  return { waiting, unblock };
}

describe('conflict concurrency and participation', () => {
  it('merges concurrent attempts without losing owner participation or evidence', async () => {
    const { conflicts } = await runCheck(deps, action({}, work));
    const gate = holdFirstUpdate();
    const ownerAttempt = runCheck(deps, action({ actorAccountId: OWNER }, work));
    await gate.waiting;
    await runCheck(deps, action({ actorAccountId: 'acc-other' }, { ...work, summary: 'Log raw PAN' }));
    gate.unblock();
    await ownerAttempt;

    const saved = await store.getConflict(conflicts[0].id);
    expect(saved?.raisedBy).toEqual(expect.arrayContaining([OWNER, 'acc-other']));
    expect(saved?.evidence.some((e) => e.includes('PAN'))).toBe(true);
    expect(saved?.evidence.some((e) => e.includes('card number'))).toBe(true);
    await expect(resolveConflict(deps, { conflictId: conflicts[0].id, resolution: 'grant_exception', note: 'ok' }, OWNER)).rejects.toThrow(/someone else must approve/);
  });

  it('an exception request retries its stale view without erasing a concurrent attempt', async () => {
    const { conflicts } = await runCheck(deps, action({}, work));
    const gate = holdFirstUpdate();
    const request = requestException(deps, conflicts[0].id, 'Please review', 'acc-dev');
    await gate.waiting;
    await runCheck(deps, action({ actorAccountId: OWNER }, work));
    gate.unblock();
    await request;
    const saved = await store.getConflict(conflicts[0].id);
    expect(saved?.raisedBy).toContain(OWNER);
    expect(saved?.requestNote).toContain('Please review');
  });

  it('rejects approval based on a stale conflict after the owner also tries the work', async () => {
    const { conflicts } = await runCheck(deps, action({}, work));
    const gate = holdFirstUpdate();
    const approval = resolveConflict(deps, { conflictId: conflicts[0].id, resolution: 'grant_exception', note: 'ok' }, OWNER);
    const rejected = expect(approval).rejects.toThrow(/changed/);
    await gate.waiting;
    await runCheck(deps, action({ actorAccountId: OWNER }, work));
    gate.unblock();
    await rejected;
    expect(await store.listExceptions({})).toEqual([]);
    expect((await store.getConflict(conflicts[0].id))?.status).toBe('open');
  });

  it('keeps owner participation after more than fifty other actors and flags self approval', async () => {
    const { conflicts } = await runCheck(deps, action({}, work));
    await runCheck(deps, action({ actorAccountId: OWNER }, work));
    for (let i = 0; i < 55; i++) await runCheck(deps, action({ actorAccountId: `acc-${i}` }, work));
    const grant = { conflictId: conflicts[0].id, resolution: 'grant_exception' as const, note: 'ok' };
    await expect(resolveConflict(deps, grant, OWNER)).rejects.toThrow(/someone else must approve/);
    await resolveConflict(deps, grant, OWNER, { independentApproval: false, actorIsAdmin: false });
    const day = NOW.toISOString().slice(0, 10);
    const report = await evidenceReport(deps, { from: day, to: day });
    expect(report.totals.selfApproved).toBe(1);
  });

  it('handles a legacy conflict without a version, then rejects a stale update', async () => {
    const { conflicts } = await runCheck(deps, action({}, work));
    const legacy = conflicts[0];
    expect(legacy.version).toBeUndefined();
    await requestException(deps, legacy.id, 'First note', 'acc-dev');
    await expect(store.updateConflict({ ...legacy, requestNote: 'Stale note' }, 'open', 0)).rejects.toThrow(/changed/);
  });
});

describe('independent administrator review queue', () => {
  it('shows owner-raised work to independent administrators only', async () => {
    const ownerConflict = (await runCheck(deps, action({ actorAccountId: OWNER }, work))).conflicts[0];
    expect(await myReviewQueue(deps, 'acc-admin')).toEqual([]);
    expect(await myReviewQueue(deps, 'acc-admin', { independentApproval: false, actorIsAdmin: true })).toEqual([]);
    expect((await myReviewQueue(deps, 'acc-admin', { independentApproval: true, actorIsAdmin: true })).map((c) => c.id)).toEqual([ownerConflict.id]);
    await runCheck(deps, action({ actorAccountId: OWNER }, { ...work, key: undefined }));
    expect((await myReviewQueue(deps, 'acc-admin', { independentApproval: true, actorIsAdmin: true })).map((c) => c.id)).toEqual([ownerConflict.id]);
    await runCheck(deps, action({ actorAccountId: 'acc-admin' }, work));
    expect(await myReviewQueue(deps, 'acc-admin', { independentApproval: true, actorIsAdmin: true })).toEqual([]);
  });
});

describe('durable agent replay', () => {
  it('replays a previously recorded outbox entry after many newer receipts', async () => {
    const shared = new FakeProperties();
    await checkForAgent(deps, shared, action());
    const waiting = new Map(shared.data);
    await importOutbox(deps, shared);
    // The receipt committed, but deletion of its outbox property failed.
    shared.data = waiting;
    for (let i = 0; i < 20; i++) await runCheck(deps, action());
    await checkForAgent(deps, shared, action());
    expect(await importOutbox(deps, shared)).toBe(2);
    expect(store.receipts).toHaveLength(22);
    expect([...shared.data.keys()].filter((k) => k.startsWith('dg-outbox-'))).toEqual([]);
  });
});
