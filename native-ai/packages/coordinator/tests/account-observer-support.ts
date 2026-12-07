import { bindingIdOf, type AccountBindingRecord, type AccountObservationRecord } from '@native-ai/shared';

import type { AccountObserver } from '../src/index.ts';

type Answer = Omit<AccountObservationRecord, 'bindingId' | 'observedAt'>;

/** Answers each check from what a test set for the binding; a binding it has no answer for is unreachable. */
export class FakeAccountObserver implements AccountObserver {
  readonly observed: string[] = [];
  private readonly answers = new Map<string, Answer>();
  private readonly now: () => string;

  constructor(now: () => string = () => new Date().toISOString()) {
    this.now = now;
  }

  answer(bindingId: string, answer: Answer): void {
    this.answers.set(bindingId, answer);
  }

  async observe(binding: AccountBindingRecord): Promise<AccountObservationRecord> {
    this.observed.push(binding.bindingId);
    const answer = this.answers.get(binding.bindingId) ?? {
      state: 'unreachable', reason: 'no answer', models: {},
      ...binding.method === 'official_client' ? { billing: 'unknown' } : {},
    };
    return { bindingId: binding.bindingId, observedAt: this.now(), ...answer };
  }
}

export function browserBinding(
  accountId = 'a@b.c', createdAt = '2026-10-13T00:00:00.000Z', providerId = 'openai',
): AccountBindingRecord {
  const identity = { method: 'browser', providerId, browserProfileId: 'profile-1', accountId } as const;
  return { ...identity, bindingId: bindingIdOf(identity), createdAt };
}

export function clientBinding(accountId = 'a@b.c', createdAt = '2026-10-13T00:00:00.000Z'): AccountBindingRecord {
  const identity = { method: 'official_client', providerId: 'openai', accountId } as const;
  return {
    ...identity, bindingId: bindingIdOf(identity), createdAt,
    executable: { path: '/usr/local/bin/codex', sha256: 'a'.repeat(64) },
  };
}
