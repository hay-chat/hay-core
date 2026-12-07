import crypto from "node:crypto";
import type { HayPluginStateAPI } from "@hay/plugin-sdk/types";

/**
 * The numbers that texted an opt-out keyword (STOP…) and have not opted back
 * in (START…). /deliver checks it before every send, so Hay.chat never replies
 * to such a number even when Twilio's own opt-out handling does not cover the
 * sender, and a 21610 from Twilio adds the number too.
 *
 * Kept in the plugin's state store (encrypted at rest, scoped to this
 * organization). That store allows a few hundred keys, so numbers are grouped
 * into a fixed set of buckets (one JSON array each) instead of a key per
 * number. Updates to a bucket are serialised in this worker, the only writer
 * for the organization.
 */

const BUCKETS = 32;

function bucketKey(phoneNumber: string): string {
  const bucket = crypto.createHash("sha256").update(phoneNumber).digest()[0] % BUCKETS;
  return `opt-outs:${bucket}`;
}

export class OptOutStore {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly state: HayPluginStateAPI) {}

  async isOptedOut(phoneNumber: string): Promise<boolean> {
    const numbers = await this.state.get<string[]>(bucketKey(phoneNumber));
    return Array.isArray(numbers) && numbers.includes(phoneNumber);
  }

  optOut(phoneNumber: string): Promise<void> {
    return this.update(phoneNumber, (numbers) =>
      numbers.includes(phoneNumber) ? null : [...numbers, phoneNumber],
    );
  }

  optIn(phoneNumber: string): Promise<void> {
    return this.update(phoneNumber, (numbers) =>
      numbers.includes(phoneNumber) ? numbers.filter((n) => n !== phoneNumber) : null,
    );
  }

  /** Read-modify-write one bucket, one update at a time. `change` returns null for "no change". */
  private update(phoneNumber: string, change: (numbers: string[]) => string[] | null): Promise<void> {
    const key = bucketKey(phoneNumber);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const stored = await this.state.get<string[]>(key);
        const updated = change(Array.isArray(stored) ? stored : []);
        if (!updated) return;
        if (updated.length) await this.state.set(key, updated);
        else await this.state.delete(key);
      });
    this.queues.set(key, next);
    void next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    }).catch(() => undefined);
    return next;
  }
}
