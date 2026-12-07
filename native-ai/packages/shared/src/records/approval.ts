import { record, text, timestamp } from '../schema.ts';

/** What the owner is shown for a dispatch confirmation. */
export const ApprovalDisplay = record({
  operation: text(),
  targetLabel: text(),
});

export const ApprovalInvalidation = record({
  reason: text(),
  at: timestamp(),
});
