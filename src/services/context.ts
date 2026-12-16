import type { Store } from '../storage/store';

/**
 * Where the newest receipt is, kept outside the receipt table. Without it, deleting the newest
 * receipts would leave a shorter chain that still verifies.
 */
export interface AuditHead {
  sequence: number;
  hash: string;
}

export interface AuditAnchor {
  read(): Promise<AuditHead | null>;
  /** Move forward only; an older receipt than the current one is ignored. */
  advance(head: AuditHead): Promise<void>;
}

/** Everything services need from the outside world, injected so they stay testable. */
export interface Deps {
  store: Store;
  now: () => Date;
  newId: () => string;
  anchor?: AuditAnchor;
}
