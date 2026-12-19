/**
 * Cloudflare Durable Object class for compact person identifier lookups.
 *
 * DO storage is a string-keyed KV map (not SQL columns), so keys stay text:
 *   `{id_type}:{u128hex}` → person_id (number)
 * First-wins on put.
 *
 * Bind in wrangler, e.g.:
 *   [[durable_objects.bindings]]
 *   name = "PERSON_IDS"
 *   class_name = "PersonIdentifierDO"
 */
import { chunkArray } from '../utilities.js';
import { durableObjectStorageKey } from './hash.js';

/** Durable Object storage reads at most 128 keys in one get(). */
const MAX_KEYS_PER_GET = 128;

export class PersonIdentifierDO {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'POST' && path === '/find') {
      const body = await request.json();
      const keys = body.keys || [];
      if (keys.length === 0) return Response.json({ entries: [] });
      const entries = [];
      for (const chunk of chunkArray(keys, MAX_KEYS_PER_GET)) {
        const map = await this.state.storage.get(chunk);
        for (const key of chunk) {
          const personId = map.get(key);
          if (personId == null) continue;
          entries.push({ key, person_id: Number(personId) });
        }
      }
      return Response.json({ entries });
    }

    if (request.method === 'POST' && path === '/put') {
      const body = await request.json();
      const puts = body.entries || [];
      let written = 0;
      let skipped = 0;
      await this.state.storage.transaction(async (txn) => {
        for (const { key, person_id } of puts) {
          if (!key || person_id == null) continue;
          const existing = await txn.get(key);
          if (existing != null) {
            skipped += 1;
            continue;
          }
          await txn.put(key, Number(person_id));
          written += 1;
        }
      });
      return Response.json({ written, skipped });
    }

    if (request.method === 'POST' && path === '/reassign') {
      const body = await request.json();
      let moved = 0;
      await this.state.storage.transaction(async (txn) => {
        for (const { key, from, to } of body.entries || []) {
          if (!key || from == null || to == null) continue;
          if (Number(await txn.get(key)) !== Number(from)) continue;
          await txn.put(key, Number(to));
          moved += 1;
        }
      });
      return Response.json({ moved });
    }

    return new Response('Not found', { status: 404 });
  }
}

/** Build a DO storage key from id_type + already-hashed hex (exported for tests/helpers). */
export { durableObjectStorageKey };
