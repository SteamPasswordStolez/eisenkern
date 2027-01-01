/** Translates shaders beside the page, and keeps them for the next visit. IndexedDB is optional, including in private browsing. */
import { startTranslator, translateProgram, type WgslProgram } from './translate';
import type { ShaderPair, Translation, Work } from './warmup';

// Bump when glsl.ts, loosen.ts, the naga build or the serialized WgslProgram changes.
const VERSION = 1;
const STORE = 'programs';

function openCache(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    const r = indexedDB.open('eisenkern-shaders', VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE);
      db.createObjectStore(STORE);
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      resolve(r.result);
    };
    r.onerror = r.onblocked = () => resolve(null);
  });
}

async function digest(vs: string, fs: string): Promise<string> {
  const data = new TextEncoder().encode(vs.length + ':' + vs + fs);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('');
}

function read(db: IDBDatabase, hash: string): Promise<WgslProgram | undefined> {
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE).objectStore(STORE).get(hash);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function write(db: IDBDatabase, entries: Map<string, WgslProgram>): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore(STORE);
    for (const [hash, program] of entries) store.put(program, hash);
  });
}

async function translate({ module, pairs }: Work): Promise<Translation[]> {
  const db = await openCache().catch(() => null);
  const pending = new Map<string, WgslProgram>();
  let loading: Promise<void> | undefined;
  try {
    const result = await Promise.all(pairs.map(async ({ key, vs, fs }: ShaderPair): Promise<Translation> => {
      const hash = db ? await digest(vs, fs).catch(() => '') : '';
      if (db && hash) {
        const hit = await read(db, hash).catch(() => undefined);
        if (hit) return { key, program: hit, cached: true };
      }
      await (loading ??= startTranslator(module));
      try {
        const program = translateProgram(vs, fs);
        if (hash) pending.set(hash, program);
        return { key, program, cached: false };
      } catch (error) {
        return { key, error: String(error) };
      }
    }));
    if (db && pending.size) await write(db, pending).catch(() => {});
    return result;
  } finally {
    db?.close();
  }
}

self.onmessage = async ({ data }: MessageEvent<Work>) => {
  try {
    self.postMessage(await translate(data));
  } catch (error) {
    self.postMessage(String(error));
  }
};
