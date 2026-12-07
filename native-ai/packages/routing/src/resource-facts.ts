// Facts derived from reported quota windows.

import type { SubscriptionResourceWindow } from '@native-ai/shared';

export type ResourceWindowKind = '5h' | 'daily' | 'weekly' | 'other';

const KINDS: Record<number, ResourceWindowKind> = { 300: '5h', 1_440: 'daily', 10_080: 'weekly' };

export function resourceWindowKind(window: Pick<SubscriptionResourceWindow, 'durationMinutes'>): ResourceWindowKind {
  return (window.durationMinutes != null && KINDS[window.durationMinutes]) || 'other';
}
