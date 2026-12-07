import { list, text, v } from '../schema.ts';

/** Shared record fields for storage and read-only renderer projection; native identity validation stays on the host. */
export const SubscriptionAccountFields = {
  subscriptionAccountId: text(),
  providerId: text(),
  accountBindingIds: v.pipe(list(text(), { unique: true }), v.minLength(2, 'must name at least two binding members')),
};
