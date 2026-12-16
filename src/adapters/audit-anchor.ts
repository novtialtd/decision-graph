import type { AuditAnchor, AuditHead } from '../services/context';
import { readShared, type SharedProperties } from '../storage/shared-map';

const HEAD_KEY = 'dg-audit-head';

export interface AuditAnchorStore {
  readAuditHead(): Promise<AuditHead | null>;
  /** Atomically retain the greatest sequence, including across separate invocations. */
  advanceAuditHead(head: AuditHead): Promise<void>;
}

/**
 * A separate SQL table holds the head. Its atomic update cannot be rolled back by a slower
 * writer, unlike the former read/put of a shared property. Retain that property's last head
 * when upgrading, so deleting the newest legacy receipts is still detected.
 */
export function auditAnchor(store: AuditAnchorStore, legacy?: SharedProperties): AuditAnchor {
  let imported: Promise<void> | undefined;
  const importLegacy = (): Promise<void> => {
    imported ??= (async () => {
      if (!legacy) return;
      const v = (await readShared(legacy, HEAD_KEY)) as { sequence?: unknown; hash?: unknown } | null;
      if (v && Number.isSafeInteger(v.sequence) && (v.sequence as number) > 0 && typeof v.hash === 'string') {
        await store.advanceAuditHead({ sequence: v.sequence as number, hash: v.hash });
      }
    })().catch((e: unknown) => {
      imported = undefined;
      throw e;
    });
    return imported;
  };
  return {
    async read() {
      await importLegacy();
      return store.readAuditHead();
    },
    async advance(head) {
      await importLegacy();
      return store.advanceAuditHead(head);
    },
  };
}
