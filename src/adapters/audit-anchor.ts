import type { AuditAnchor, AuditHead } from '../services/context';
import type { Store } from '../storage/store';
import { readShared, type SharedProperties } from '../storage/shared-map';

const HEAD_KEY = 'dg-audit-head';
const IMPORTED_KEY = 'audit.legacyImported.v1';
const CHECKPOINT_KEY = 'audit.legacyCheckpoint.v1';

export interface AuditAnchorStore extends Pick<Store, 'getSetting' | 'setSetting' | 'listReceipts'> {
  readAuditHead(): Promise<AuditHead | null>;
  /** Atomically retain the greatest sequence, including across separate invocations. */
  advanceAuditHead(head: AuditHead): Promise<void>;
}

/**
 * A separate SQL table holds the head. Its atomic update cannot be rolled back by a slower
 * writer, unlike the former read/put of a shared property. Import completion and the old
 * checkpoint are durable: a cold runtime can work offline after import, but cannot replace
 * legacy evidence before the first successful import.
 */
export function auditAnchor(store: AuditAnchorStore, legacy?: SharedProperties): AuditAnchor {
  let imported: Promise<void> | undefined;
  const importLegacy = (): Promise<void> => {
    imported ??= (async () => {
      if (await store.getSetting(IMPORTED_KEY) === 'yes') return;
      if (legacy) {
        const v = (await readShared(legacy, HEAD_KEY)) as { sequence?: unknown; hash?: unknown } | null;
        if (v && Number.isSafeInteger(v.sequence) && (v.sequence as number) > 0 && typeof v.hash === 'string') {
          const head = { sequence: v.sequence as number, hash: v.hash };
          // Save separately before marking import complete. Even a previously advanced SQL
          // head cannot hide a mismatch with the legacy checkpoint.
          await store.setSetting(CHECKPOINT_KEY, JSON.stringify(head));
          await store.advanceAuditHead(head);
        }
      }
      await store.setSetting(IMPORTED_KEY, 'yes');
    })().catch((e: unknown) => {
      imported = undefined;
      throw e;
    });
    return imported;
  };

  const matchesReceipt = async (head: AuditHead): Promise<boolean> => {
    const [receipt] = await store.listReceipts({ fromSequence: head.sequence, limit: 1 });
    return receipt?.sequence === head.sequence && receipt.hash === head.hash;
  };
  const legacyCheckpoint = async (): Promise<AuditHead | null> => {
    const raw = await store.getSetting(CHECKPOINT_KEY);
    return raw ? JSON.parse(raw) as AuditHead : null;
  };

  return {
    async read() {
      await importLegacy();
      const checkpoint = await legacyCheckpoint();
      // Returning the mismatching checkpoint lets ordinary chain verification identify the
      // broken sequence, including after further checks have appended receipts.
      if (checkpoint && !await matchesReceipt(checkpoint)) return checkpoint;
      return store.readAuditHead();
    },
    async advance(head) {
      await importLegacy();
      const current = await store.readAuditHead();
      if (current && head.sequence <= current.sequence) return;
      const checkpoint = await legacyCheckpoint();
      if ((checkpoint && !await matchesReceipt(checkpoint)) || (current && !await matchesReceipt(current))) {
        throw new Error('The existing audit checkpoint no longer matches its receipt. The anchor was preserved.');
      }
      return store.advanceAuditHead(head);
    },
  };
}
