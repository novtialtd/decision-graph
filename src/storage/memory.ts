import { DomainError } from '../domain/lifecycle';
import type { Decision, DecisionException } from '../domain/types';
import type { Receipt } from '../domain/receipt';
import { canonicalJson } from '../domain/receipt';
import type { Edge, PathOverride } from '../domain/graph';
import type { Conflict, DecisionFilter, Store } from './store';
import type { AuditHead } from '../services/context';

const clone = <T>(v: T): T => structuredClone(v);

export class MemoryStore implements Store {
  decisions = new Map<string, Decision>();
  exceptions: DecisionException[] = [];
  receipts: Receipt[] = [];
  conflicts = new Map<string, Conflict>();
  settings = new Map<string, string>();
  edges: Edge[] = [];
  overrides: PathOverride[] = [];
  auditHead: AuditHead | null = null;
  /** Mirrors SQL's unique open_key; old rows inserted directly into conflicts have no claim. */
  private conflictReservations = new Map<string, string>();

  async replaceEdgesFrom(from: string, edges: Edge[]) {
    if (edges.some((e) => e.from !== from)) throw new DomainError('Edge does not start at the replaced node.', 'INVALID');
    this.edges = [...this.edges.filter((e) => e.from !== from), ...edges.map(clone)];
  }
  async listEdgesFrom(nodes: string[]) {
    const set = new Set(nodes);
    return this.edges.filter((e) => set.has(e.from)).map(clone);
  }
  async listEdgesTo(nodes: string[]) {
    return (await this.listEdgesToResult(nodes)).edges;
  }
  async listEdgesToResult(nodes: string[]) {
    const set = new Set(nodes);
    const edges = this.edges.filter((e) => set.has(e.to));
    return { edges: edges.slice(0, 2000).map(clone), truncated: edges.length > 2000 };
  }
  async listOverrides(f: { issueKey?: string; decisionId?: string }) {
    return this.overrides.filter((o) => (!f.issueKey || o.issueKey === f.issueKey) && (!f.decisionId || o.decisionId === f.decisionId)).map(clone);
  }
  async putOverride(o: PathOverride) {
    const existing = this.overrides.find((x) => x.decisionId === o.decisionId && x.issueKey === o.issueKey);
    if (o.state === 'reported' && existing && existing.state !== 'reported') return;
    this.overrides = [...this.overrides.filter((x) => !(x.decisionId === o.decisionId && x.issueKey === o.issueKey)), clone(o)];
  }

  async getSetting(key: string) {
    return this.settings.get(key) ?? null;
  }
  async setSetting(key: string, value: string) {
    this.settings.set(key, value);
  }

  async listDecisions(f: DecisionFilter = {}): Promise<Decision[]> {
    return [...this.decisions.values()]
      .filter((d) => !f.statuses || f.statuses.includes(d.status))
      .filter((d) => !f.ownerAccountId || d.ownerAccountId === f.ownerAccountId)
      .filter((d) => !f.sourcePageId || d.sourcePageId === f.sourcePageId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(clone);
  }
  async replaceAllDecisions(ds: Decision[]) {
    this.decisions = new Map(ds.map((d) => [d.id, clone(d)]));
  }
  async upsertDecision(d: Decision) {
    this.decisions.set(d.id, clone(d));
  }
  async getDecision(id: string) {
    const d = this.decisions.get(id);
    return d ? clone(d) : null;
  }
  async insertDecision(d: Decision) {
    if (this.decisions.has(d.id)) throw new DomainError('Decision already exists.', 'CONFLICT');
    this.decisions.set(d.id, clone(d));
  }
  async updateDecision(d: Decision, expectedVersion: number) {
    const cur = this.decisions.get(d.id);
    if (!cur) throw new DomainError('Decision not found.', 'NOT_FOUND');
    if (cur.version !== expectedVersion) throw new DomainError('Decision was changed by someone else. Reload and try again.', 'CONFLICT');
    this.decisions.set(d.id, clone(d));
  }

  async listExceptions(f: { issueKey?: string; decisionId?: string }) {
    return this.exceptions
      .filter((e) => (!f.issueKey || e.issueKey === f.issueKey) && (!f.decisionId || e.decisionId === f.decisionId))
      .map(clone);
  }
  async insertException(e: DecisionException) {
    const existing = this.exceptions.find((x) => x.id === e.id);
    if (existing) {
      if (canonicalJson(existing) === canonicalJson(e)) return;
      throw new DomainError('This exception id already belongs to another grant.', 'CONFLICT');
    }
    this.exceptions.push(clone(e));
  }

  async latestReceipt() {
    const r = this.receipts.at(-1);
    return r ? clone(r) : null;
  }
  async getReceipt(id: string) {
    const r = this.receipts.find((r) => r.id === id);
    return r ? clone(r) : null;
  }
  async readAuditHead(): Promise<AuditHead | null> {
    return this.auditHead ? clone(this.auditHead) : null;
  }
  async advanceAuditHead(head: AuditHead): Promise<void> {
    if (!this.auditHead || head.sequence > this.auditHead.sequence) this.auditHead = clone(head);
  }
  async insertReceipt(r: Receipt) {
    if (this.receipts.some((x) => x.sequence === r.sequence || x.id === r.id)) throw new DomainError('Receipt sequence taken.', 'CONFLICT');
    this.receipts.push(clone(r));
    this.receipts.sort((a, b) => a.sequence - b.sequence);
  }
  async listReceipts(o: { fromSequence?: number; limit: number; issueKey?: string }) {
    return this.receipts
      .filter((r) => (o.fromSequence === undefined || r.sequence >= o.fromSequence) && (!o.issueKey || r.issueKey === o.issueKey))
      .slice(0, Math.min(500, o.limit))
      .map(clone);
  }

  async insertConflict(c: Conflict) {
    if (this.conflicts.has(c.id)) throw new DomainError('Conflict already exists.', 'CONFLICT');
    const open = (x: Conflict) => x.status === 'open' && x.issueKey ? `${x.decisionId}|${x.issueKey}` : null;
    const k = open(c);
    if (k && [...this.conflicts.values()].some((x) => open(x) === k)) {
      throw new DomainError('An open conflict already exists for this decision and issue.', 'CONFLICT');
    }
    this.conflicts.set(c.id, clone(c));
    if (k) this.conflictReservations.set(k, c.id);
  }
  async getConflict(id: string) {
    const c = this.conflicts.get(id);
    return c ? clone(c) : null;
  }
  async getConflictReservation(decisionId: string, issueKey: string) {
    const id = this.conflictReservations.get(`${decisionId}|${issueKey}`);
    return id ? this.getConflict(id) : null;
  }
  async updateConflict(c: Conflict, expectedStatus: Conflict['status'], expectedVersion: number) {
    const cur = this.conflicts.get(c.id);
    if (!cur) throw new DomainError('Conflict not found.', 'NOT_FOUND');
    if (cur.status !== expectedStatus) throw new DomainError('This conflict is already resolved.', 'CONFLICT');
    if ((cur.version ?? 0) !== expectedVersion) throw new DomainError('This conflict changed. Reload and try again.', 'CONFLICT');
    const key = `${c.decisionId}|${c.issueKey}`;
    if (c.status === 'open' && c.issueKey) {
      const reserved = this.conflictReservations.get(key);
      if (reserved && reserved !== c.id) throw new DomainError('Another open conflict holds this issue reservation.', 'CONFLICT');
      this.conflictReservations.set(key, c.id);
    } else {
      const oldKey = `${cur.decisionId}|${cur.issueKey}`;
      if (this.conflictReservations.get(oldKey) === c.id) this.conflictReservations.delete(oldKey);
    }
    this.conflicts.set(c.id, clone({ ...c, version: expectedVersion + 1 }));
  }
  async listConflicts(f: { status?: Conflict['status']; ownerDecisionIds?: string[]; issueKey?: string; limit: number; offset?: number }) {
    const from = f.offset ?? 0;
    return [...this.conflicts.values()]
      .filter((c) => !f.status || c.status === f.status)
      .filter((c) => !f.ownerDecisionIds || f.ownerDecisionIds.includes(c.decisionId))
      .filter((c) => !f.issueKey || c.issueKey === f.issueKey)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      // The real store never returns more than 500 rows at once.
      .slice(from, from + Math.min(500, f.limit))
      .map(clone);
  }
}
