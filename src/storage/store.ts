import type { Covered, Decision, DecisionException, DecisionStatus } from '../domain/types';
import type { Receipt } from '../domain/receipt';
import type { Edge, EdgeBatch, PathOverride } from '../domain/graph';

/** `shadow` = recorded during a decision's trial run; never notified or enforced. */
export type ConflictStatus = 'open' | 'upheld' | 'excepted' | 'superseded' | 'withdrawn' | 'shadow';

/** A grant approved against a frozen view of the conflict, then durably recorded. */
export interface ConflictGrant {
  exception: DecisionException;
  /** Everyone who had tried the work when this grant was approved. */
  participants: string[];
}

/** A conflict waiting for, or resolved by, the decision owner. */
export interface Conflict {
  id: string;
  /** Optimistic concurrency token. Rows created before versioning have version 0. */
  version?: number;
  decisionId: string;
  issueKey?: string;
  projectKey: string;
  actorType: Receipt['actorType'];
  actorAccountId?: string;
  actorName?: string;
  message: string;
  evidence: string[];
  /** What was found, per rule: an exception granted from this conflict covers exactly this. */
  covers?: Covered[];
  /** Other people who tried the same conflicting work. None of them may approve their own exception. */
  raisedBy?: string[];
  /** For connected matches: the path from the work to the decision's page. */
  path?: string[];
  status: ConflictStatus;
  requestNote?: string;
  resolutionNote?: string;
  resolvedByAccountId?: string;
  receiptId: string;
  createdAt: string;
  resolvedAt?: string;
  /** Legacy duplicate retained for history; reads and actions follow this canonical conflict. */
  mergedInto?: string;
  /** Historical conflict IDs that still refer to this active conflict. */
  aliasIds?: string[];
  /** The issue reservation stays held until this exact exception has been durably inserted. */
  pendingGrant?: ConflictGrant;
  /** Completed grants, including partial approvals when later attempts added more evidence. */
  completedGrants?: ConflictGrant[];
}

export interface DecisionFilter {
  statuses?: DecisionStatus[];
  ownerAccountId?: string;
  sourcePageId?: string;
}

/**
 * Persistence port. The Forge SQL implementation is used in production;
 * the in-memory one backs tests and local development.
 */
export interface Store {
  listDecisions(filter?: DecisionFilter): Promise<Decision[]>;
  getDecision(id: string): Promise<Decision | null>;
  insertDecision(d: Decision): Promise<void>;
  /** Optimistic concurrency: fails with CONFLICT if the stored version is not `expectedVersion`. */
  updateDecision(d: Decision, expectedVersion: number): Promise<void>;

  listExceptions(filter: { issueKey?: string; decisionId?: string }): Promise<DecisionException[]>;
  insertException(e: DecisionException): Promise<void>;

  latestReceipt(): Promise<Receipt | null>;
  getReceipt(id: string): Promise<Receipt | null>;
  /** Fails with CONFLICT if the sequence is already taken (concurrent writer). */
  insertReceipt(r: Receipt): Promise<void>;
  listReceipts(opts: { fromSequence?: number; limit: number; issueKey?: string }): Promise<Receipt[]>;

  insertConflict(c: Conflict): Promise<void>;
  getConflict(id: string): Promise<Conflict | null>;
  /** The conflict holding the unique open key, if any (legacy rows may not hold it yet). */
  getConflictReservation(decisionId: string, issueKey: string): Promise<Conflict | null>;
  /** Fails with CONFLICT if the status or version changed; the saved version increments by one. */
  updateConflict(c: Conflict, expectedStatus: ConflictStatus, expectedVersion: number): Promise<void>;
  listConflicts(filter: { status?: ConflictStatus; ownerDecisionIds?: string[]; issueKey?: string; limit: number; offset?: number }): Promise<Conflict[]>;

  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;

  /** Replace every edge leaving `from` with `edges` (all must have that `from`). */
  replaceEdgesFrom(from: string, edges: Edge[], at: string): Promise<void>;
  listEdgesFrom(nodes: string[]): Promise<Edge[]>;
  listEdgesTo(nodes: string[]): Promise<Edge[]>;
  listEdgesToResult(nodes: string[]): Promise<EdgeBatch>;

  listOverrides(filter: { issueKey?: string; decisionId?: string }): Promise<PathOverride[]>;
  /** One override per decision and issue; a new one replaces the old. */
  putOverride(o: PathOverride): Promise<void>;
}
