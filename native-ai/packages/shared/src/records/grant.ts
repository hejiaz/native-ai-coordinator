import { exactly, int, oneOf, record, text, timestamp, v, variant } from '../schema.ts';

const grantBase = {
  grantId: text(),
  workspaceId: text(),
  subjectId: text(),
  state: oneOf(['active', 'revoked']),
  revision: int(1),
  updatedAt: timestamp(),
};

export const Grant = variant('kind', [
  record({
    ...grantBase,
    kind: exactly('transfer'),
    payload: v.looseObject({
      sourceArtifactId: text(),
      sourceRevisionHash: v.optional(text()),
      destinationRelativePath: text(),
    }, 'must be an object'),
  }),
]);
export type GrantRecord = v.InferOutput<typeof Grant>;
export type GrantOfKind<Kind extends GrantRecord['kind']> = Extract<GrantRecord, { kind: Kind }>;
