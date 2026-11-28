import { describe, expect, it, beforeEach } from 'vitest';
import { MemoryStore } from '../src/storage/memory';
import { withSharedDecisions, DECISIONS_REV_KEY, type SharedProperties } from '../src/storage/shared-decisions';
import type { Deps } from '../src/services/context';
import { createDecision, changeStatus, supersedeDecision, listDecisions } from '../src/services/decisions';
import { runCheck } from '../src/services/checks';
import { action, decision, NOW, OWNER } from './fixtures';

/** In-memory stand-in for Jira app properties; values round-trip as JSON like the real API. */
class FakeProperties implements SharedProperties {
  data = new Map<string, string>();
  calls = 0;
  async listKeys() {
    this.calls++;
    return [...this.data.keys()];
  }
  async get(key: string) {
    this.calls++;
    const v = this.data.get(key);
    return v === undefined ? null : JSON.parse(v);
  }
  async put(key: string, value: unknown) {
    this.calls++;
    this.data.set(key, JSON.stringify(value));
  }
  async remove(key: string) {
    this.calls++;
    this.data.delete(key);
  }
}

const draft = {
  title: 'No direct card storage',
  statement: 'We never store card numbers.',
  ownerAccountId: OWNER,
  scope: { projectKeys: ['PAY'] },
  constraints: [{ kind: 'forbid_terms', terms: ['store card', 'card number'] }],
};

let shared: FakeProperties;
let seq: number;
const install = (local = new MemoryStore()): Deps => ({
  store: withSharedDecisions(local, shared, () => `rev-${++seq}`),
  now: () => NOW,
  newId: () => `id-${++seq}`,
});

beforeEach(() => {
  shared = new FakeProperties();
  seq = 0;
});

describe('decisions shared between installations', () => {
  it('a decision recorded from Confluence is enforced by the Jira check at once', async () => {
    const confluence = install();
    const jira = install();
    expect(await listDecisions(jira)).toEqual([]);

    const d = await createDecision(confluence, { ...draft, enforcement: 'block' }, OWNER);
    const out = await runCheck(jira, action({}, { summary: 'Store card number in the orders table' }));
    expect(out.result.verdict).toBe('block');
    expect(out.result.violations.map((v) => v.decisionId)).toEqual([d.id]);
  });

  it('status changes and supersession made in one installation show in the other', async () => {
    const confluence = install();
    const jira = install();
    const p = await createDecision(confluence, draft, 'acc-pm');
    expect((await listDecisions(jira, { statuses: ['proposed'] })).map((x) => x.id)).toEqual([p.id]);

    await changeStatus(jira, p.id, 'accepted', OWNER);
    expect((await listDecisions(confluence, { statuses: ['accepted'] })).map((x) => x.id)).toEqual([p.id]);

    const { replacement } = await supersedeDecision(confluence, p.id, { ...draft, title: 'Vault tokens only' }, OWNER);
    const accepted = await listDecisions(jira, { statuses: ['accepted'] });
    expect(accepted.map((x) => x.id)).toEqual([replacement.id]);
  });

  it('rejects a write based on an out-of-date version from another installation', async () => {
    const confluence = install();
    const jira = install();
    const d = await createDecision(confluence, draft, OWNER);
    const stale = (await jira.store.getDecision(d.id))!;
    await changeStatus(confluence, d.id, 'deprecated', OWNER);
    await expect(jira.store.updateDecision({ ...stale, title: 'x', version: stale.version + 1 }, stale.version)).rejects.toThrow(/changed by someone else/);
  });

  it('uploads decisions an installation stored before sharing, without losing them', async () => {
    const legacy = new MemoryStore();
    await legacy.insertDecision(decision({ id: 'old-1' }));
    const jira = install(legacy);
    const confluence = install();
    // Confluence reads first: the shared copy is empty, and that must not wipe Jira's local rows.
    expect(await listDecisions(confluence)).toEqual([]);
    expect((await listDecisions(jira)).map((d) => d.id)).toEqual(['old-1']);
    expect((await listDecisions(confluence)).map((d) => d.id)).toEqual(['old-1']);
  });

  it('does not reload the cache while the shared revision is unchanged', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    await listDecisions(jira);
    const before = shared.calls;
    await listDecisions(jira);
    expect(shared.calls - before).toBe(1); // just the revision check
  });

  it('drops decisions from the cache that no longer exist in the shared copy', async () => {
    const jira = install();
    const d = await createDecision(jira, draft, OWNER);
    expect(await listDecisions(jira)).toHaveLength(1);
    shared.data.delete(`dg-decision-${d.id}`);
    await shared.put(DECISIONS_REV_KEY, { rev: 'manual' });
    expect(await listDecisions(jira)).toEqual([]);
  });

  it('trial hits recorded by the Jira check are visible to the Confluence macro', async () => {
    const confluence = install();
    const jira = install();
    const d = await createDecision(confluence, { ...draft, trialDays: 7 }, OWNER);
    const out = await runCheck(jira, action({}, { summary: 'Store card number in the orders table' }));
    expect(out.result.verdict).toBe('allow');
    const hits = await confluence.store.listConflicts({ status: 'shadow', ownerDecisionIds: [d.id], limit: 50 });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ decisionId: d.id, issueKey: 'PAY-42', status: 'shadow' });
    // Jira sees its own copy once, not twice.
    expect(await jira.store.listConflicts({ status: 'shadow', ownerDecisionIds: [d.id], limit: 50 })).toHaveLength(1);
  });

  it('refuses a duplicate id and an oversized decision', async () => {
    const jira = install();
    await jira.store.insertDecision(decision({ id: 'dup' }));
    await expect(jira.store.insertDecision(decision({ id: 'dup' }))).rejects.toThrow(/already exists/);
    await expect(jira.store.insertDecision(decision({ id: 'big', rationale: 'x'.repeat(40_000) }))).rejects.toThrow(/too large/);
  });
});
