import { durableId, int, list, parseCatalogTargetId, record, text, texts, v } from '@native-ai/shared/browser';

export { durableId };

const MAX_TEXT_LENGTH = 128 * 1024;
const MAX_SHORT_TEXT_LENGTH = 512;
const MAX_RESULT_ITEMS = 10_000;

export type DurableId = string;
export type Revision = number;

export const catalogTargetId = () => v.pipe(providerNamedId(), v.check((value) => {
  try {
    parseCatalogTargetId(value);
    return true;
  } catch {
    return false;
  }
}, 'must be an exact catalog target identifier'));

/** An optimistic revision the renderer observed. */
export const revision = () => int(0);

export const shortText = () => text(MAX_SHORT_TEXT_LENGTH);
export const longText = () => text(MAX_TEXT_LENGTH);

/** A non-empty list of distinct short texts. */
export const shortTexts = () =>
  texts({ nonEmpty: true, unique: true, maxItems: 64, maxLength: MAX_SHORT_TEXT_LENGTH });

export const durableIds = (maxItems: number) => list(durableId(), { unique: true, maxItems });

/** An exact object of durable identifiers. */
export const withIds = <const K extends string>(...names: K[]) =>
  record(Object.fromEntries(names.map((name) => [name, durableId()])) as Record<K, ReturnType<typeof durableId>>);

export const empty = () => record({});

/** An identifier in a reply: any bounded name the coordinator reports. */
export const recordId = () => shortText();
/**
 * An identifier a provider names, or one built from it: a model, effort, surface or target id, as long as the provider
 * makes it.
 */
export const providerNamedId = () => text();
/**
 * Free text in a reply, which may be empty, as its source made it: a provider's text is never cut, and holds whatever it
 * returned.
 */
export const prose = () => v.string('must be a string');
export const count = () => int(0);
/** A list in a reply, bounded so a runaway reply fails instead of stalling the renderer. */
export const items = <const T extends v.GenericSchema>(item: T) => list(item, { maxItems: MAX_RESULT_ITEMS });
export const recordIds = () => items(recordId());