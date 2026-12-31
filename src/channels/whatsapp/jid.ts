export interface LidLookup {
  getPNForLID(lid: string): Promise<string | null>;
}

export function stripDeviceSuffix(jid: string): string {
  const [userPart, domain] = jid.trim().split('@');
  if (!userPart || !domain) return jid.trim();
  const baseUser = userPart.split(':')[0] ?? userPart;
  return `${baseUser}@${domain.toLowerCase()}`;
}

export function isGroupJid(jid: string): boolean {
  return stripDeviceSuffix(jid).endsWith('@g.us');
}

export function isLidJid(jid: string): boolean {
  return stripDeviceSuffix(jid).endsWith('@lid');
}

export function isPnJid(jid: string): boolean {
  return stripDeviceSuffix(jid).endsWith('@s.whatsapp.net');
}

export function isIgnoredBroadcastOrChannel(jid: string): boolean {
  const clean = stripDeviceSuffix(jid);
  return (
    clean === 'status@broadcast' ||
    clean.endsWith('@broadcast') ||
    clean.endsWith('@newsletter')
  );
}

export function normalizeJidList(jids: readonly string[]): string[] {
  const out = new Set<string>();
  for (const jid of jids) {
    const clean = stripDeviceSuffix(jid);
    if (clean) out.add(clean);
  }
  return [...out];
}

export function setBoundedCacheEntry<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxSize: number
): void {
  if (maxSize <= 0) return;
  if (!cache.has(key) && cache.size >= maxSize) {
    const oldest = cache.keys().next();
    if (!oldest.done) {
      cache.delete(oldest.value);
    }
  }
  cache.set(key, value);
}

/**
 * Bounded FIFO set to enforce invariant I5 on dedup/tracking caches.
 */
export class BoundedFifoSet<T> {
  private readonly items = new Set<T>();
  private readonly queue: T[] = [];

  constructor(private readonly maxSize: number) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError('BoundedFifoSet maxSize must be a positive integer');
    }
  }

  get size(): number {
    return this.items.size;
  }

  has(value: T): boolean {
    return this.items.has(value);
  }

  add(value: T): boolean {
    if (this.items.has(value)) return false;
    this.items.add(value);
    this.queue.push(value);
    while (this.queue.length > this.maxSize) {
      const oldest = this.queue.shift();
      if (oldest !== undefined) {
        this.items.delete(oldest);
      }
    }
    return true;
  }

  delete(value: T): boolean {
    if (!this.items.delete(value)) return false;
    const idx = this.queue.indexOf(value);
    if (idx !== -1) {
      this.queue.splice(idx, 1);
    }
    return true;
  }

  clear(): void {
    this.items.clear();
    this.queue.length = 0;
  }
}

/**
 * Bounded FIFO map to enforce invariant I5 on metadata/JID caches.
 */
export class BoundedFifoMap<K, V> {
  private readonly entries = new Map<K, V>();

  constructor(private readonly maxSize: number) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError('BoundedFifoMap maxSize must be a positive integer');
    }
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  get(key: K): V | undefined {
    return this.entries.get(key);
  }

  set(key: K, value: V): void {
    setBoundedCacheEntry(this.entries, key, value, this.maxSize);
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface ResolveCanonicalJidParams {
  rawJid: string;
  altJid?: string | null;
  lidToPnCache: Map<string, string>;
  lidLookup?: LidLookup;
  maxCacheSize?: number;
  allowCacheWrite?: boolean;
}

export async function resolveCanonicalJid(params: ResolveCanonicalJidParams): Promise<string> {
  const cleanRaw = stripDeviceSuffix(params.rawJid);
  const cleanAlt = params.altJid ? stripDeviceSuffix(params.altJid) : undefined;
  const maxCacheSize = params.maxCacheSize ?? 500;
  const allowCacheWrite = params.allowCacheWrite ?? true;

  if (!isLidJid(cleanRaw)) {
    if (allowCacheWrite && isPnJid(cleanRaw) && cleanAlt && isLidJid(cleanAlt)) {
      setBoundedCacheEntry(params.lidToPnCache, cleanAlt, cleanRaw, maxCacheSize);
    }
    return cleanRaw;
  }

  if (cleanAlt && isPnJid(cleanAlt)) {
    if (allowCacheWrite) {
      setBoundedCacheEntry(params.lidToPnCache, cleanRaw, cleanAlt, maxCacheSize);
    }
    return cleanAlt;
  }

  const cached = params.lidToPnCache.get(cleanRaw);
  if (cached) return cached;

  if (params.lidLookup) {
    try {
      const resolved = await params.lidLookup.getPNForLID(cleanRaw);
      if (resolved) {
        const cleanResolved = stripDeviceSuffix(resolved);
        if (isPnJid(cleanResolved)) {
          if (allowCacheWrite) {
            setBoundedCacheEntry(params.lidToPnCache, cleanRaw, cleanResolved, maxCacheSize);
          }
          return cleanResolved;
        }
      }
    } catch {
      // Fall back to cleanRaw if LID mapping lookup fails
    }
  }

  return cleanRaw;
}
