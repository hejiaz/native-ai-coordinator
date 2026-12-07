import { deepFreeze, ModelNotes, parse } from '@native-ai/shared';

import seed from './model-notes.seed.json' with { type: 'json' };

/** The notes a new install starts from, generated once from dated vendor documentation; the user owns them after. */
export const SEED_MODEL_NOTES: ModelNotes = deepFreeze(parse(ModelNotes, structuredClone(seed), 'model notes'));
