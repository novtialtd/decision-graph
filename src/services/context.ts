import type { Store } from '../storage/store';

/**
 * Where the newest receipt is, kept outside the receipt table. Without it, deleting the newest
 * receipts would leave a shorter chain that still verifies.
 */
export interface AuditAnchor {
  read(): Promise<{ sequence: number; hash: string } | null>;
  /** Move forward only; an older receipt than the current one is ignored. */
  advance(head: { sequence: number; hash: string }): Promise<void>;
}

/** Everything services need from the outside world, injected so they stay testable. */
export interface Deps {
  store: Store;
  now: () => Date;
  newId: () => string;
  anchor?: AuditAnchor;
}
