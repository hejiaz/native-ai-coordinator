import { randomUUID } from 'node:crypto';

export const DEFAULT_ONE_USE_TOKEN_TTL_MS = 10 * 60 * 1_000;
export const DEFAULT_ONE_USE_TOKEN_LIMIT = 64;

interface TimedValue<T> {
  value: T;
  expiresAt: number;
}

export interface OneUseTokenStoreOptions {
  prefix: string;
  now?: () => number;
  ttlMs?: number;
  limit?: number;
  overflow?: 'reject' | 'evict_oldest';
}

/** Bounded, process-local authority tokens. Values expire and `take` consumes before returning. */
export class OneUseTokenStore<T> {
  private readonly values = new Map<string, TimedValue<T>>();
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly limit: number;
  private readonly overflow: 'reject' | 'evict_oldest';

  constructor(options: OneUseTokenStoreOptions) {
    if (!options.prefix.trim()) throw new Error('one-use token prefix is required');
    this.ttlMs = options.ttlMs ?? DEFAULT_ONE_USE_TOKEN_TTL_MS;
    this.limit = options.limit ?? DEFAULT_ONE_USE_TOKEN_LIMIT;
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs <= 0) throw new Error('one-use token TTL is invalid');
    if (!Number.isSafeInteger(this.limit) || this.limit <= 0) throw new Error('one-use token limit is invalid');
    this.prefix = options.prefix;
    this.now = options.now ?? Date.now;
    this.overflow = options.overflow ?? 'reject';
  }

  issue(value: T): string {
    this.expire();
    if (this.values.size >= this.limit) {
      if (this.overflow === 'reject') throw new Error(`${this.prefix} token limit reached`);
      this.values.delete(this.values.keys().next().value!);
    }
    const token = `${this.prefix}:${randomUUID()}`;
    this.values.set(token, { value, expiresAt: this.now() + this.ttlMs });
    return token;
  }

  take(token: string): T {
    const value = this.peek(token);
    this.values.delete(token);
    return value;
  }

  peek(token: string): T {
    this.expire();
    const stored = this.values.get(token);
    if (!stored) throw new Error(`${this.prefix} token is expired or already used`);
    return stored.value;
  }

  private expire(): void {
    const now = this.now();
    for (const [token, stored] of this.values) {
      if (stored.expiresAt <= now) this.values.delete(token);
    }
  }
}
