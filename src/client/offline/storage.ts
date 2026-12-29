import { passphraseKey, open, seal } from "../lib/deviceCache";

import { marker, savedDevice } from "./marker";
export { marker, savedDevice };
export function canEdit() {
  try {
    return (
      window.isSecureContext &&
      Boolean(
        crypto.subtle &&
        navigator.serviceWorker &&
        window.indexedDB &&
        window.localStorage &&
        navigator.locks,
      )
    );
  } catch {
    return false;
  }
}

export async function saveEditors() {
  const worker = navigator.serviceWorker.controller;
  if (!worker) throw new Error("Wait for the dashboard to finish loading, then retry.");
  return new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel();
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      channel.port1.close();
      if (ok) resolve();
      else reject(new Error("Offline files incomplete. Reconnect and try again."));
    };
    const timer = setTimeout(() => finish(false), 30000);
    channel.port1.onmessage = (e) => finish(e.data === true && navigator.serviceWorker.controller === worker);
    worker.postMessage("save-editors", [channel.port2]);
  });
}

type Box = Awaited<ReturnType<typeof seal>>;
type Header = { device: string; salt: Uint8Array<ArrayBuffer> };
function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, done: (result: T) => void) => void,
) {
  return new Promise<T>((resolve, reject) => {
    const request = indexedDB.open(marker, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("data");
    const fail = () => reject(new Error("Device storage unavailable or full. Changes were not saved."));
    request.onerror = fail;
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("data", mode);
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = fail;
      try {
        run(tx.objectStore("data"), (value) => {
          result = value;
        });
      } catch {
        tx.abort();
      } finally {
        db.close();
      }
    };
  });
}

export class Vault {
  private constructor(
    readonly header: Header,
    private key: CryptoKey,
    private release: () => void,
    readonly released: Promise<void>,
  ) {}
  private active = true;
  static async acquire(passphrase: string, create: boolean) {
    let unlock!: () => void;
    const held = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    let released!: Promise<void>;
    await new Promise<void>((resolve, reject) => {
      released = navigator.locks
        .request(marker, { ifAvailable: true }, (lock) => {
          if (!lock) {
            reject(new Error("Close the other editing tab before unlocking this copy."));
            return;
          }
          resolve();
          return held;
        })
        .then(() => {}, reject);
    });
    try {
      const header = await transaction<Header | undefined>("readonly", (store, done) => {
        const req = store.get("header");
        req.onsuccess = () => done(req.result);
      });
      if (create && header) throw new Error("An offline copy already exists. Reload to unlock it.");
      if (!create && (!header || header.device !== savedDevice()))
        throw new Error("Device storage was cleared. Reconnect and save again.");
      const profile = header ?? {
        device: crypto.randomUUID(),
        salt: crypto.getRandomValues(new Uint8Array(16)),
      };
      const key = await passphraseKey(passphrase, profile.salt);
      return new Vault(profile, key, unlock, released);
    } catch (error) {
      unlock();
      throw error;
    }
  }
  close() {
    this.active = false;
    this.release();
  }
  label(name: string) {
    return new TextEncoder().encode([marker, this.header.device, location.origin, name].join("|"));
  }
  async read<T>(name: string) {
    const row = await transaction<Box>("readonly", (store, done) => {
      const req = store.get(name);
      req.onsuccess = () => done(req.result);
    });
    try {
      return await open<T>(this.key, this.label(name), row);
    } catch {
      throw new Error("Could not unlock this copy. Check your offline password.");
    }
  }
  async write(parts: Record<string, unknown>, removed: string[] = []) {
    const rows = await Promise.all(
      Object.entries(parts).map(
        async ([name, value]) => [name, await seal(this.key, this.label(name), value)] as const,
      ),
    );
    if (!this.active) throw new Error("Device locked.");
    await transaction<void>("readwrite", (store) => {
      store.put(this.header, "header");
      for (const [name, box] of rows) store.put(box, name);
      for (const name of removed) store.delete(name);
    });
  }
  async size() {
    return transaction<number>("readonly", (store, done) => {
      const cursor = store.openCursor();
      let bytes = 0;
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return done(bytes);
        bytes += row.value.bytes?.byteLength ?? 0;
        row.continue();
      };
    });
  }
}

export async function removeCopy() {
  await navigator.locks.request(marker, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("Close other editing tabs before removing the copy.");
    await transaction<void>("readwrite", (store) => {
      store.clear();
    });
    localStorage.removeItem(marker);
    await caches.delete("homelab-editor-opt-in");
    navigator.serviceWorker.controller?.postMessage("remove-editors");
  });
}
