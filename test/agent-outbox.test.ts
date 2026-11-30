import { describe, expect, it, beforeEach } from 'vitest';
import { MemoryStore } from '../src/storage/memory';
import { withSharedDecisions, type SharedProperties } from '../src/storage/shared-decisions';
import type { Deps } from '../src/services/context';
import { createDecision } from '../src/services/decisions';
import { runCheck } from '../src/services/checks';
import { myReviewQueue, resolveConflict } from '../src/services/reviews';
import { verifyChain } from '../src/domain/receipt';
import { checkForAgent, importOutbox, requestExceptionForAgent, OUTBOX_PREFIX } from '../src/services/agent-outbox';
import { action, NOW, OWNER } from './fixtures';

class FakeProperties implements SharedProperties {
  data = new Map<string, string>();
  /** Jira returns the stored value as a JSON string. */
  asText = false;
  async listKeys() {
    return [...this.data.keys()];
  }
  async get(key: string) {
    const v = this.data.get(key);
    if (v === undefined) return null;
    return this.asText ? v : JSON.parse(v);
  }
  async put(key: string, value: unknown) {
    this.data.set(key, JSON.stringify(value));
  }
  async remove(key: string) {
    this.data.delete(key);
  }
}

let shared: FakeProperties;
let seq: number;
let clock: number;
const install = (local = new MemoryStore()): Deps & { local: MemoryStore } => ({
  local,
  store: withSharedDecisions(local, shared, () => `rev-${++seq}`),
  now: () => new Date(NOW.getTime() + ++clock * 1000),
  newId: () => `id-${++seq}`,
});
const outbox = () => [...shared.data.keys()].filter((k) => k.startsWith(OUTBOX_PREFIX));
const agentPlan = (itemOver = {}) =>
  action({ type: 'proposal', actorType: 'rovo_agent', actorName: 'Decision Keeper', actorAccountId: 'acc-dev' }, { key: undefined, summary: undefined, proposal: 'Store card numbers in Redis', ...itemOver });

beforeEach(() => {
  shared = new FakeProperties();
  seq = 0;
  clock = 0;
});

describe('agent checks reach the Jira installation', () => {
  it('a check by the Confluence agent lands in the Jira audit trail and review queue, with the id the agent gave out', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'Never store card numbers.', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);

    const out = await checkForAgent(confluence, shared, agentPlan());
    expect(out.result.verdict).toBe('block');
    expect(out.conflicts).toHaveLength(1);
    expect(confluence.local.receipts).toEqual([]); // nothing kept in Confluence's own database

    expect(await importOutbox(jira, shared)).toBe(1);
    expect(outbox()).toEqual([]);
    expect(jira.local.receipts.map((r) => [r.id, r.actorType, r.verdict])).toEqual([[out.receiptId, 'rovo_agent', 'block']]);
    const queue = await myReviewQueue(jira, OWNER);
    expect(queue.map((c) => [c.id, c.actorName])).toEqual([[out.conflicts[0].id, 'Decision Keeper']]);
  });

  it("the agent's exception request reaches the owner, after the check it belongs to", async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'x', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);
    const out = await checkForAgent(confluence, shared, agentPlan());
    await requestExceptionForAgent(confluence, shared, out.conflicts[0].id, 'Legacy import, one week only', 'acc-dev');

    await importOutbox(jira, shared);
    const [c] = await myReviewQueue(jira, OWNER);
    expect(c.requestNote).toContain('Legacy import, one week only');
  });

  it('imports entries that Jira returns as JSON text', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'x', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);
    shared.asText = true;
    const out = await checkForAgent(confluence, shared, agentPlan());
    await requestExceptionForAgent(confluence, shared, out.conflicts[0].id, 'One week only', 'acc-dev');
    expect(await importOutbox(jira, shared)).toBe(2);
    const [c] = await myReviewQueue(jira, OWNER);
    expect(c.id).toBe(out.conflicts[0].id);
    expect(c.requestNote).toContain('One week only');
    expect(outbox()).toEqual([]);
  });

  it('keeps an entry it cannot read, and still imports the rest', async () => {
    const jira = install();
    const bad = `${OUTBOX_PREFIX}000000000000001-bad`;
    await shared.put(bad, 'not an entry');
    await checkForAgent(jira, shared, agentPlan());
    expect(await importOutbox(jira, shared)).toBe(1);
    expect(outbox()).toEqual([bad]);
    expect(jira.local.receipts).toHaveLength(1);
  });

  it('dates the conflict when the agent checked, not when Jira imported it', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'x', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);
    const out = await checkForAgent(confluence, shared, agentPlan());
    clock += 3600;
    await importOutbox(jira, shared);
    expect((await myReviewQueue(jira, OWNER))[0].createdAt).toBe(out.result.evaluatedAt);
  });

  it('importing twice, or from two pages at once, records each check once and keeps the chain intact', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'x', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);
    await runCheck(jira, action({}, { summary: 'Add Apple Pay' })); // a human check already in the chain
    await checkForAgent(confluence, shared, agentPlan());
    await checkForAgent(jira, shared, agentPlan({ proposal: 'Tidy up logging' }));

    // Two readers see the same outbox before either removes anything.
    const snapshot = new Map(shared.data);
    await importOutbox(jira, shared);
    shared.data = snapshot;
    await importOutbox(jira, shared);

    expect(jira.local.receipts.map((r) => r.sequence)).toEqual([1, 2, 3]);
    expect(verifyChain(jira.local.receipts)).toBeNull();
    expect(await myReviewQueue(jira, OWNER)).toHaveLength(1);
  });

  it('a reader that finds the receipt already imported still creates conflicts the first reader did not get to', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'x', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);
    const out = await checkForAgent(confluence, shared, agentPlan());
    const snapshot = new Map(shared.data);
    await importOutbox(jira, shared);
    jira.local.conflicts.clear(); // the first reader stopped after writing the receipt
    shared.data = snapshot;
    await importOutbox(jira, shared);
    expect(jira.local.receipts).toHaveLength(1);
    expect((await myReviewQueue(jira, OWNER)).map((c) => c.id)).toEqual([out.conflicts[0].id]);
  });

  it('when the work already has an open conflict, the id the agent gave out still finds it', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'x', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);
    const human = await runCheck(jira, action({}, { summary: 'Store card number for refunds' }));
    const existing = human.conflicts[0].id;

    const out = await checkForAgent(confluence, shared, agentPlan({ key: 'PAY-42', summary: 'Store card number for refunds' }));
    await requestExceptionForAgent(confluence, shared, out.conflicts[0].id, 'Refunds need it', 'acc-dev');
    await importOutbox(jira, shared);

    const queue = await myReviewQueue(jira, OWNER);
    expect(queue.map((c) => c.id)).toEqual([existing]); // not a second conflict for the same work
    expect(queue[0].requestNote).toContain('Refunds need it');
  });

  it('a request for a conflict that is already resolved is dropped, and the rest of the outbox still imports', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, { title: 'No card storage', statement: 'x', ownerAccountId: OWNER, scope: { projectKeys: ['PAY'] }, constraints: [{ kind: 'forbid_terms', terms: ['card number'] }] }, OWNER);
    const out = await checkForAgent(confluence, shared, agentPlan());
    await importOutbox(jira, shared);
    await resolveConflict(jira, { conflictId: out.conflicts[0].id, resolution: 'uphold' }, OWNER);

    await requestExceptionForAgent(confluence, shared, out.conflicts[0].id, 'please', 'acc-dev');
    await checkForAgent(confluence, shared, agentPlan({ proposal: 'Add Apple Pay' }));
    expect(await importOutbox(jira, shared)).toBe(2);
    expect(jira.local.receipts).toHaveLength(2);
    expect(outbox()).toEqual([]);
  });
});
