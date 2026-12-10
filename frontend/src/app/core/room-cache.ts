// A copy of the room's items on this device, so a reload doesn't lose them (ADR-0033).
// It stays in this browser: nothing here ever goes to the server. Entries are
// removed when you leave, and anything past its room's expiry is purged the next
// time QuickDot opens. Every method is best-effort and never throws.

import { Injectable } from '@angular/core';
import { FeedItem } from './feed-item';

export interface CachedItem {
  item: FeedItem;
  blob?: Blob;
}

/** Which room instance an entry belongs to. */
export interface CacheRoom {
  code: string;
  /** The server's expiry timestamp, so a reused room code never shows another room's items. */
  stamp: string;
  /** Expiry by this device's clock, for purging. */
  expiresAt: number;
}

interface Row extends CacheRoom {
  key: string;
  tab: string;
  item: FeedItem;
}

const DB_NAME = 'quickdot';
const ITEMS = 'items';
const BLOBS = 'blobs';
const TAB_KEY = 'quickdot.tab';

/** Survives a reload of this tab but is not shared with other tabs, so two tabs in one room never mix. */
function tabId(): string {
  try {
    let id = sessionStorage.getItem(TAB_KEY);
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem(TAB_KEY, id);
    }
    return id;
  } catch {
    return 'no-session';
  }
}

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const committed = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });

@Injectable({ providedIn: 'root' })
export class RoomCache {
  private db: Promise<IDBDatabase> | null = null;
  /** Writes run in order, so a clear can't be overtaken by an earlier save. */
  private queue: Promise<unknown> = Promise.resolve();

  /** Saves or updates an item. Pass the blob once; later calls keep it. Resolves false if it couldn't. */
  save(room: CacheRoom, item: FeedItem, blob?: Blob): Promise<boolean> {
    const tab = tabId();
    const key = `${tab}/${item.id}`;
    // Object URLs die with the page; they're rebuilt from the blob.
    const { url: _url, ...stored } = item;
    return this.run(false, async (db) => {
      const tx = db.transaction([ITEMS, BLOBS], 'readwrite');
      tx.objectStore(ITEMS).put({ ...room, key, tab, item: stored } satisfies Row);
      if (blob) tx.objectStore(BLOBS).put(blob, key);
      await committed(tx);
      return true;
    });
  }

  remove(itemId: string): Promise<void> {
    const key = `${tabId()}/${itemId}`;
    return this.run(undefined, (db) => this.delete(db, [key]));
  }

  /** This tab's items for exactly this room instance, oldest first. */
  load(code: string, stamp: string): Promise<CachedItem[]> {
    const tab = tabId();
    return this.run<CachedItem[]>([], async (db) => {
      const rows = (await this.rows(db)).filter((r) => r.tab === tab && r.code === code && r.stamp === stamp);
      rows.sort((a, b) => a.item.at - b.item.at);
      const blobs = db.transaction(BLOBS).objectStore(BLOBS);
      const found = rows.map((row) => done(blobs.get(row.key)) as Promise<Blob | undefined>);
      return (await Promise.all(found)).map((blob, i) => ({ item: rows[i].item, blob }));
    });
  }

  /** Forgets this tab's copy of a room. */
  clear(code: string): Promise<void> {
    const tab = tabId();
    return this.run(undefined, async (db) => {
      const rows = (await this.rows(db)).filter((r) => r.tab === tab && r.code === code);
      await this.delete(db, rows.map((r) => r.key));
    });
  }

  /** Drops everything whose room has expired, whichever tab saved it. */
  purgeExpired(now = Date.now()): Promise<void> {
    return this.run(undefined, async (db) => {
      const rows = (await this.rows(db)).filter((r) => r.expiresAt <= now);
      await this.delete(db, rows.map((r) => r.key));
    });
  }

  private rows(db: IDBDatabase): Promise<Row[]> {
    return done(db.transaction(ITEMS).objectStore(ITEMS).getAll() as IDBRequest<Row[]>);
  }

  private async delete(db: IDBDatabase, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const tx = db.transaction([ITEMS, BLOBS], 'readwrite');
    for (const key of keys) {
      tx.objectStore(ITEMS).delete(key);
      tx.objectStore(BLOBS).delete(key);
    }
    await committed(tx);
  }

  /** Private windows, full disks and old browsers all just mean "no cache". */
  private run<T>(fallback: T, work: (db: IDBDatabase) => Promise<T>): Promise<T> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(fallback);
    const result = this.queue.then(async () => work(await this.open())).catch(() => fallback);
    this.queue = result;
    return result;
  }

  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(ITEMS, { keyPath: 'key' });
        request.result.createObjectStore(BLOBS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      this.db = null;
      throw error;
    });
    return this.db;
  }
}
