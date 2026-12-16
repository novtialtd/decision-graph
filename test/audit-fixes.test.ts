import { beforeEach, describe, expect, it } from 'vitest';
import { auditAnchor } from '../src/adapters/audit-anchor';
import type { ProposedAction } from '../src/domain/types';
import { MemoryStore } from '../src/storage/memory';
import { withSharedDecisions } from '../src/storage/shared-decisions';
import type { Deps } from '../src/services/context';
import { changeStatus, createDecision, supersedeDecision } from '../src/services/decisions';
import { evaluate, runCheck } from '../src/services/checks';
import { resolveConflict } from '../src/services/reviews';
import { verifyAuditTrail } from '../src/services/audit';
import { evidenceReport } from '../src/services/evidence';
import { setPathOverride } from '../src/services/graph';
import { getSettings, updateSettings } from '../src/services/settings';
import {
  checkForAgent,
  importOutbox,
  MAX_WAITING,
  OUTBOX_PREFIX,
  publishOpenConflicts,
  recordOrQueue,
  requestExceptionForAgent,
  type OwnerNotifier,
} from '../src/services/agent-outbox';
import { FakeProperties } from './fake-properties';
import { action, decision, NOW, OWNER } from './fixtures';

const draft = {
  title: 'No card storage',
  statement: 'Never store card numbers.',
  ownerAccountId: OWNER,
  scope: { projectKeys: ['PAY'] },
  constraints: [{ kind: 'forbid_terms', terms: ['card number', 'plaintext password'] }],
};
const NOBODY = { independentApproval: false, actorIsAdmin: false };

let shared: FakeProperties;
let seq: number;
const install = (local = new MemoryStore()): Deps & { local: MemoryStore } => ({
  local,
  store: withSharedDecisions(local, shared, () => `rev-${++seq}`),
  now: () => NOW,
  newId: () => `id-${++seq}`,
});
const agent = (itemOver: Partial<ProposedAction['item']> = {}) =>
  action({ type: 'proposal', actorType: 'rovo_agent', actorAccountId: 'acc-dev' }, { summary: 'x', proposal: 'Store card numbers', ...itemOver });
const outbox = () => [...shared.data.keys()].filter((k) => k.startsWith(OUTBOX_PREFIX));
const recorder = () => {
  const sent: string[] = [];
  const notify: OwnerNotifier = {
    conflict: async (c) => void sent.push(`conflict ${c.issueKey}`),
    request: async (c, owner, note) => void sent.push(`request ${c.issueKey} ${owner} ${note}`),
  };
  return { sent, notify };
};

beforeEach(() => {
  shared = new FakeProperties();
  seq = 0;
});

describe('#1 a verdict never depends on recording it', () => {
  it('a check whose receipt cannot be written is queued, then recorded later', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    const a = action({}, { summary: 'Store card numbers' });
    const { result, graphAt } = await evaluate(jira, a);
    const insert = jira.local.insertReceipt.bind(jira.local);
    jira.local.insertReceipt = async () => {
      throw new Error('storage down');
    };
    expect(await recordOrQueue(jira, shared, a, result, graphAt)).toBeNull();
    expect(result.verdict).toBe('block');
    jira.local.insertReceipt = insert;
    expect(await importOutbox(jira, shared)).toBe(1);
    expect(jira.local.receipts.map((r) => r.verdict)).toEqual(['block']);
  });

  it('does not throw even when nothing can be written at all', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    const a = action({}, { summary: 'Store card numbers' });
    const { result, graphAt } = await evaluate(jira, a);
    jira.local.insertReceipt = async () => {
      throw new Error('storage down');
    };
    shared.down = true;
    expect(await recordOrQueue(jira, shared, a, result, graphAt)).toBeNull();
  });

  it('keeps enforcing from the local copy when Jira properties are unreachable', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    await jira.store.listDecisions();
    shared.down = true;
    expect((await evaluate(jira, action({}, { summary: 'Store card numbers' }))).result.verdict).toBe('block');
  });

  it('records a burst of simultaneous checks without losing any', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    const { local } = jira;
    const nap = () => new Promise((r) => setTimeout(r, 5 + Math.random() * 5));
    const latest = local.latestReceipt.bind(local);
    const insert = local.insertReceipt.bind(local);
    local.latestReceipt = async () => (await nap(), latest());
    local.insertReceipt = async (r) => (await nap(), insert(r));
    await Promise.all(Array.from({ length: 20 }, (_, i) => runCheck(jira, action({}, { key: `PAY-${i + 1}`, summary: 'fine' }))));
    expect(local.receipts).toHaveLength(20);
    expect((await verifyAuditTrail(jira)).brokenAt).toBeNull();
  }, 30_000);
});

describe('#2 agents outside Jira judge work the way Jira does', () => {
  it('see exceptions granted in Jira', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, draft, OWNER);
    const { conflicts } = await runCheck(jira, action({}, { key: 'PAY-9', summary: 'Store card numbers' }));
    await resolveConflict(jira, { conflictId: conflicts[0].id, resolution: 'grant_exception', note: 'ok' }, OWNER);
    const out = await checkForAgent(confluence, shared, agent({ key: 'PAY-9' }));
    expect([out.result.verdict, out.result.waived.length]).toEqual(['allow', 1]);
  });

  it('see linked decisions, and the links the owner confirmed in Jira', async () => {
    const jira = install();
    const confluence = install();
    const d = await createDecision(jira, { ...draft, scope: {}, sourcePageId: '77' }, OWNER);
    await confluence.store.replaceEdgesFrom('issue:PAY-9', [{ from: 'issue:PAY-9', to: 'page:77', type: 'page_link' }], NOW.toISOString());
    const inferred = await checkForAgent(confluence, shared, agent({ key: 'PAY-9' }), { linksFresh: true });
    expect(inferred.result.verdict).toBe('warn');
    await setPathOverride(jira, { decisionId: d.id, issueKey: 'PAY-9', state: 'confirmed' }, OWNER);
    const confirmed = await checkForAgent(confluence, shared, agent({ key: 'PAY-9' }), { linksFresh: true });
    expect(confirmed.result.verdict).toBe('block');
  });
});

describe('#3 site-wide blocking rules need an administrator', () => {
  const everywhere = { ...draft, scope: {}, ownerAccountId: 'acc-random' };

  it('a non-administrator can only propose one, and cannot accept it', async () => {
    const jira = install();
    const d = await createDecision(jira, everywhere, 'acc-random');
    expect(d.status).toBe('proposed');
    expect((await evaluate(jira, action({}, { projectKey: 'HR', key: 'HR-1', summary: 'card number' }))).result.verdict).toBe('allow');
    await expect(changeStatus(jira, d.id, 'accepted', 'acc-random')).rejects.toThrow(/administrator/);
    expect((await changeStatus(jira, d.id, 'accepted', 'acc-admin', true)).status).toBe('accepted');
    expect((await changeStatus(jira, d.id, 'deprecated', 'acc-admin', true)).status).toBe('deprecated');
  });

  it('agent-only blocks count; warnings, named projects and page-linked decisions do not', async () => {
    const jira = install();
    const make = (o: object) => createDecision(jira, { ...everywhere, ...o }, 'acc-random').then((d) => d.status);
    expect(await make({ enforcement: 'warn', agentPolicy: 'require_human' })).toBe('proposed');
    expect(await make({ scope: { labels: ['x'] } })).toBe('proposed');
    expect(await make({ enforcement: 'warn' })).toBe('accepted');
    expect(await make({ scope: { projectKeys: ['PAY'] } })).toBe('accepted');
    expect(await make({ sourcePageId: '5' })).toBe('accepted');
  });

  it('superseding cannot be used to get around it, and admins gain nothing on ordinary decisions', async () => {
    const jira = install();
    const d = await createDecision(jira, { ...draft, ownerAccountId: 'acc-random' }, 'acc-random');
    await expect(supersedeDecision(jira, d.id, everywhere, 'acc-random')).rejects.toThrow(/administrator/);
    await expect(changeStatus(jira, d.id, 'deprecated', 'acc-admin', true)).rejects.toThrow(/owner/);
  });
});

describe('#4 shared storage stays inside the limits Jira enforces', () => {
  it('holds 400 decisions, 300 exceptions and 50 trials in under 75 properties', async () => {
    const jira = install();
    for (let i = 0; i < 400; i++) await jira.store.insertDecision(decision({ id: `d-${i}`, rationale: 'x'.repeat(600) }));
    for (let i = 0; i < 300; i++)
      await jira.store.insertException({ id: `e-${i}`, decisionId: `d-${i}`, issueKey: `PAY-${i}`, grantedByAccountId: OWNER, reason: 'ok', createdAt: NOW.toISOString() });
    for (let i = 0; i < 50; i++) await runCheck(jira, action({}, { key: `PAY-${i}`, summary: 'tidy' }));
    expect(shared.data.size).toBeLessThan(75);
    const confluence = install();
    expect(await confluence.store.listDecisions()).toHaveLength(400);
    expect(await confluence.store.listExceptions({})).toHaveLength(300);
  }, 60_000);

  it('moves decisions from the old layout, even when it fills all 100 properties', async () => {
    for (let i = 0; i < 100; i++) await shared.put(i < 70 ? `dg-decision-o${i}` : `dg-trial-o${i}`, i < 70 ? decision({ id: `o${i}` }) : { hits: [] });
    const jira = install();
    expect(await jira.store.listDecisions()).toHaveLength(70);
    expect([...shared.data.keys()].filter((k) => k.startsWith('dg-decision-') || k.startsWith('dg-trial-'))).toEqual([]);
    expect(await install().store.listDecisions()).toHaveLength(70);
  });

  it('a decision lost to a simultaneous write comes back by itself', async () => {
    const jira = install();
    const confluence = install();
    const d = await createDecision(jira, draft, OWNER);
    // Another writer replaced the bucket with its own older view.
    const bucket = [...shared.data.keys()].find((k) => k.startsWith('dg-d-'))!;
    await shared.put(bucket, { v: [] });
    await createDecision(confluence, { ...draft, title: 'Another' }, OWNER);
    expect((await jira.store.listDecisions()).map((x) => x.title).sort()).toEqual(['Another', 'No card storage']);
    expect((await confluence.store.listDecisions()).some((x) => x.id === d.id)).toBe(true);
  });

  it('20 decisions created at once from both installations all survive', async () => {
    const jira = install();
    const confluence = install();
    shared.delayMs = 3;
    await Promise.all(Array.from({ length: 20 }, (_, i) => createDecision(i % 2 ? jira : confluence, { ...draft, title: `T${i}` }, OWNER)));
    for (let i = 0; i < 3; i++) {
      await jira.store.listDecisions();
      await confluence.store.listDecisions();
    }
    expect(await jira.store.listDecisions()).toHaveLength(20);
    expect(await confluence.store.listDecisions()).toHaveLength(20);
  }, 30_000);

  it('limits waiting agent checks, telling the agent not to proceed', async () => {
    const confluence = install();
    for (let i = 0; i < MAX_WAITING; i++) await checkForAgent(confluence, shared, agent());
    await expect(checkForAgent(confluence, shared, agent())).rejects.toThrow(/do not carry out the plan/);
  });
});

describe('#5 owners hear about agent work', () => {
  it('once per conflict and per request, even when two readers import', async () => {
    const jira = install();
    const confluence = install();
    const { sent, notify } = recorder();
    await createDecision(jira, draft, OWNER);
    const out = await checkForAgent(confluence, shared, agent({ key: 'PAY-9' }));
    await requestExceptionForAgent(confluence, shared, out.conflicts[0].id, 'Refunds', 'acc-dev');
    const snapshot = new Map(shared.data);
    await importOutbox(jira, shared, notify);
    shared.data = snapshot;
    await importOutbox(jira, shared, notify);
    expect(sent).toEqual(['conflict PAY-9', `request PAY-9 ${OWNER} Refunds`]);
  });

  it('an agent running in Jira records at once', async () => {
    const jira = install();
    const { sent, notify } = recorder();
    await createDecision(jira, draft, OWNER);
    const out = await checkForAgent(jira, shared, agent({ key: 'PAY-9' }), { inJira: { notify } });
    expect(outbox()).toEqual([]);
    expect(jira.local.receipts).toHaveLength(1);
    const c = await requestExceptionForAgent(jira, shared, out.conflicts[0].id, 'Refunds', 'acc-dev', { notify });
    expect(c?.requestNote).toContain('Refunds');
    expect(sent).toHaveLength(2);
  });
});

describe('#6 an agent check never carries the issue text', () => {
  it('fits however long the issue and plan are', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    await checkForAgent(jira, shared, agent({ key: 'PAY-9', description: 'é secret '.repeat(8000), proposal: `Store card numbers ${'y'.repeat(7900)}` }));
    const stored = shared.data.get(outbox()[0])!;
    expect(Buffer.byteLength(stored)).toBeLessThan(4000);
    expect(stored).not.toContain('secret');
  });
});

describe('#10 exception requests on wrong ids are refused', () => {
  it('in Confluence and in Jira', async () => {
    const jira = install();
    const confluence = install();
    await expect(requestExceptionForAgent(confluence, shared, 'made-up', 'please', 'acc-dev')).rejects.toThrow(/no open conflict made-up/);
    await expect(requestExceptionForAgent(jira, shared, 'made-up', 'please', 'acc-dev', {})).rejects.toThrow(/no open conflict made-up/);
    expect(outbox()).toEqual([]);
  });

  it('accepted for a waiting check, an imported one, an aliased one, and one a person raised', async () => {
    const jira = install();
    const confluence = install();
    await createDecision(jira, draft, OWNER);
    const human = await runCheck(jira, action({}, { key: 'PAY-9', summary: 'Store card numbers' }));
    await publishOpenConflicts(jira, shared);
    await requestExceptionForAgent(confluence, shared, human.conflicts[0].id, 'a', 'acc-dev');
    const out = await checkForAgent(confluence, shared, agent({ key: 'PAY-9' }));
    await requestExceptionForAgent(confluence, shared, out.conflicts[0].id, 'b', 'acc-dev');
    await importOutbox(jira, shared);
    await requestExceptionForAgent(confluence, shared, out.conflicts[0].id, 'c', 'acc-dev');
    await importOutbox(jira, shared);
    const open = await jira.store.listConflicts({ status: 'open', limit: 10 });
    expect(open.map((c) => [c.id, c.requestNote])).toEqual([[human.conflicts[0].id, 'c (requested by acc-dev)']]);
  });
});

describe('#7 nobody approves work they tried themselves', () => {
  it('even when someone else hit the conflict first', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    const work = { key: 'PAY-9', summary: 'Store card numbers' };
    await runCheck(jira, action({ actorAccountId: 'acc-dev' }, work));
    const mine = await runCheck(jira, action({ actorAccountId: OWNER }, work));
    const grant = { conflictId: mine.conflicts[0].id, resolution: 'grant_exception' as const, note: 'ok' };
    await expect(resolveConflict(jira, grant, OWNER)).rejects.toThrow(/someone else must approve/);
    await resolveConflict(jira, grant, 'acc-admin', { independentApproval: true, actorIsAdmin: true });
  });

  it('two resolutions at once: one wins, and the loser grants nothing', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    const { conflicts } = await runCheck(jira, action({}, { key: 'PAY-9', summary: 'Store card numbers' }));
    const r = await Promise.allSettled([
      resolveConflict(jira, { conflictId: conflicts[0].id, resolution: 'uphold' }, OWNER),
      resolveConflict(jira, { conflictId: conflicts[0].id, resolution: 'grant_exception', note: 'ok' }, OWNER),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const [c] = await jira.store.listConflicts({ limit: 5 });
    expect(await jira.store.listExceptions({})).toHaveLength(c.status === 'excepted' ? 1 : 0);
  });
});

describe('#8 an exception covers what the owner saw', () => {
  const grant = (d: Deps, id: string) => resolveConflict(d, { conflictId: id, resolution: 'grant_exception', note: 'ok' }, OWNER, NOBODY);

  it('new conflicting content in the same issue needs a new exception', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    const at = (summary: string, description = '') => action({}, { key: 'PAY-9', summary, description });
    const first = await runCheck(jira, at('Store card numbers'));
    await grant(jira, first.conflicts[0].id);
    expect((await evaluate(jira, at('Store card numbers'))).result.verdict).toBe('allow');
    expect((await evaluate(jira, at('Refunds', 'Store card numbers'))).result.verdict).toBe('allow'); // same term, moved
    expect((await evaluate(jira, at('Store plaintext passwords'))).result.verdict).toBe('block');
    const second = await runCheck(jira, at('Store card numbers', 'and plaintext passwords'));
    expect(second.result.verdict).toBe('block');
    await grant(jira, second.conflicts[0].id);
    expect((await evaluate(jira, at('Store card numbers', 'and plaintext passwords'))).result.verdict).toBe('allow');
  });

  it('the open conflict shows the owner everything that was tried', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    await runCheck(jira, action({}, { key: 'PAY-9', summary: 'Store card numbers' }));
    const { conflicts } = await runCheck(jira, action({}, { key: 'PAY-9', summary: 'Store plaintext passwords' }));
    expect(conflicts[0].message).toMatch(/card number.*plaintext password/);
  });

  it('a later attempt adds only what is new to the message (MOBL-61)', async () => {
    const jira = install();
    await createDecision(jira, draft, OWNER);
    await runCheck(jira, action({}, { key: 'PAY-9', summary: 'Store card numbers' }));
    const { conflicts } = await runCheck(jira, action({}, { key: 'PAY-9', summary: 'Store card numbers', description: 'and plaintext passwords' }));
    const m = conflicts[0].message;
    expect(m.match(/card number/g)).toHaveLength(1);
    expect(m).toContain('Later also mentions: "plaintext password" in description.');
  });

  it('a restricted move stays allowed later in the same freeze window', async () => {
    const jira = install();
    await createDecision(jira, { ...draft, constraints: [{ kind: 'restrict_transition', toStatuses: ['Done'], window: { days: [5], fromHour: 12, toHour: 23, timezone: 'Europe/London' } }] }, OWNER);
    const move = action({ type: 'transition', toStatus: 'Done' }, { key: 'PAY-9' });
    const { conflicts } = await runCheck(jira, move);
    await grant(jira, conflicts[0].id);
    const later = { ...jira, now: () => new Date(NOW.getTime() + 3_600_000) };
    expect((await evaluate(later, move)).result.verdict).toBe('allow');
  });

  it('exceptions granted before this existed keep working', async () => {
    const jira = install();
    const d = await createDecision(jira, draft, OWNER);
    await jira.store.insertException({ id: 'old', decisionId: d.id, issueKey: 'PAY-9', grantedByAccountId: OWNER, reason: 'ok', createdAt: NOW.toISOString() });
    expect((await evaluate(jira, action({}, { key: 'PAY-9', summary: 'Store card numbers' }))).result.verdict).toBe('allow');
  });
});

describe('#9 missing receipts are detected', () => {
  const setup = async () => {
    const installed = install();
    const jira = { ...installed, anchor: auditAnchor(installed.local, shared) };
    await createDecision(jira, draft, OWNER);
    for (let i = 0; i < 5; i++) await runCheck(jira, action({}, { key: `PAY-${i + 1}`, summary: 'fine' }));
    return jira;
  };

  it('an untouched trail verifies', async () => {
    expect(await verifyAuditTrail(await setup())).toEqual({ checked: 5, brokenAt: null });
  });
  it('newest deleted', async () => {
    const jira = await setup();
    jira.local.receipts.splice(3);
    expect((await verifyAuditTrail(jira)).brokenAt).toBe(4);
  });
  it('all deleted', async () => {
    const jira = await setup();
    jira.local.receipts.splice(0);
    expect((await verifyAuditTrail(jira)).brokenAt).toBe(1);
  });
  it('oldest deleted', async () => {
    const jira = await setup();
    jira.local.receipts.splice(0, 2);
    expect((await verifyAuditTrail(jira)).brokenAt).toBe(1);
  });
  it('the anchor only moves forward', async () => {
    const jira = await setup();
    const a = auditAnchor(jira.local, shared);
    const head = await a.read();
    await a.advance({ sequence: 2, hash: 'older' });
    expect(await a.read()).toEqual(head);
  });
});

describe('#13 and #14', () => {
  it('audit evidence includes every approval, beyond one page', async () => {
    const jira = install();
    const d = await createDecision(jira, draft, OWNER);
    for (let i = 0; i < 1200; i++)
      jira.local.conflicts.set(`c-${i}`, {
        id: `c-${i}`, decisionId: d.id, issueKey: `PAY-${i}`, projectKey: 'PAY', actorType: 'human', message: '', evidence: [], status: 'excepted',
        receiptId: 'r', createdAt: NOW.toISOString(), resolvedAt: NOW.toISOString(), resolvedByAccountId: OWNER,
      });
    const day = NOW.toISOString().slice(0, 10);
    const r = await evidenceReport(jira, { from: day, to: day });
    expect([r.totals.approvals, r.truncated]).toEqual([1200, false]);
  });

  it('settings changed in Jira apply in Confluence, including ones set before they were shared', async () => {
    const old = new MemoryStore();
    await old.setSetting('approvals.independent', 'false');
    const jira = install(old);
    const confluence = install();
    await jira.store.listDecisions();
    expect((await getSettings(confluence)).independentApproval).toBe(false);
    await updateSettings(jira, { teamworkGraph: true, independentApproval: true }, true);
    expect(await getSettings(confluence)).toMatchObject({ teamworkGraph: true, independentApproval: true });
  });
});
