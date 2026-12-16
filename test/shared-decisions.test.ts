import { describe, expect, it, beforeEach } from 'vitest';
import { MemoryStore } from '../src/storage/memory';
import { DECISIONS_REV_KEY, withSharedDecisions } from '../src/storage/shared-decisions';
import type { Deps } from '../src/services/context';
import { createDecision, changeStatus, supersedeDecision, listDecisions } from '../src/services/decisions';
import { runCheck } from '../src/services/checks';
import { setPathOverride } from '../src/services/graph';
import type { PathOverride } from '../src/domain/graph';
import { FakeProperties } from './fake-properties';
import { action, decision, NOW, OWNER } from './fixtures';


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

  it.each(['confirmed', 'excluded'] as const)('a delayed report cannot replace an owner %s judgement across installations', async (state) => {
    const jira = install();
    const confluence = install();
    await jira.store.insertDecision(decision());
    await confluence.store.listOverrides({});
    const put = shared.put.bind(shared);
    let releaseReport!: () => void;
    let reportWaiting!: () => void;
    const blocked = new Promise<void>((resolve) => { reportWaiting = resolve; });
    const release = new Promise<void>((resolve) => { releaseReport = resolve; });
    shared.put = async (key, value) => {
      const records = (value as { v?: PathOverride[] })?.v;
      if (records?.some((o) => o.state === 'reported')) {
        reportWaiting();
        await release;
      }
      return put(key, value);
    };
    // Give the report the later timestamp too: owner judgement takes precedence over recency.
    const reporter = { ...confluence, now: () => new Date(NOW.getTime() + 1000) };
    const report = setPathOverride(reporter, { decisionId: 'd-card', issueKey: 'PAY-42', state: 'reported', note: 'Not relevant' }, 'acc-dev');
    await blocked;
    await setPathOverride(jira, { decisionId: 'd-card', issueKey: 'PAY-42', state }, OWNER);
    releaseReport();
    expect((await report).state).toBe(state);
    for (const installation of [jira, confluence, install()]) {
      expect(await installation.store.listOverrides({ issueKey: 'PAY-42' })).toMatchObject([{ state, byAccountId: OWNER }]);
    }
  });

  it('migrates mixed legacy override buckets while preserving owner precedence', async () => {
    const owner: PathOverride = { decisionId: 'd-card', issueKey: 'PAY-42', state: 'confirmed', byAccountId: OWNER, at: NOW.toISOString() };
    const report: PathOverride = { ...owner, state: 'reported', byAccountId: 'acc-dev', at: new Date(NOW.getTime() + 1000).toISOString() };
    await shared.put('dg-o-00', { v: [owner] });
    await shared.put('dg-o-01', { v: [report] });
    await shared.put(DECISIONS_REV_KEY, { rev: 'before-migration' });
    const previousInstall = new MemoryStore();
    await previousInstall.setSetting('shared_rev_v2', 'before-migration');
    await previousInstall.putOverride(report);
    const jira = install(previousInstall);
    expect(await jira.store.listOverrides({})).toEqual([owner]);
    expect([...shared.data.keys()].some((key) => key.startsWith('dg-o-'))).toBe(false);
    expect([...shared.data.keys()].some((key) => key.startsWith('dg-oo-'))).toBe(true);
    expect(await install().store.listOverrides({})).toEqual([owner]);
  });

  it('keeps an already synced installation usable if Jira is offline during migration', async () => {
    const previousInstall = new MemoryStore();
    await previousInstall.insertDecision(decision());
    await previousInstall.setSetting('shared_rev_v2', 'before-migration');
    shared.down = true;
    expect(await install(previousInstall).store.listDecisions()).toEqual([decision()]);
  });
});
