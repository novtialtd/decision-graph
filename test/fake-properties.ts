import type { SharedProperties } from '../src/storage/shared-map';

/**
 * Jira app properties as measured on a live site (30 Nov 2026): values come back as JSON text,
 * at most 100 properties, at most 32,768 bytes per value.
 */
export class FakeProperties implements SharedProperties {
  data = new Map<string, string>();
  calls = 0;
  down = false;
  /** Simulated network delay, so concurrent requests really interleave. */
  delayMs = 0;

  private async io() {
    this.calls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, Math.random() * this.delayMs));
    if (this.down) throw new Error('Jira is unavailable');
  }
  async listKeys() {
    await this.io();
    return [...this.data.keys()];
  }
  async get(key: string): Promise<unknown> {
    await this.io();
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: unknown) {
    await this.io();
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body, 'utf8') > 32_768) throw new Error('403 property value too large');
    if (!this.data.has(key) && this.data.size >= 100) throw new Error('409 Maximum number of properties allowed to be stored 100 has been reached.');
    this.data.set(key, body);
  }
  async remove(key: string) {
    await this.io();
    this.data.delete(key);
  }
}
