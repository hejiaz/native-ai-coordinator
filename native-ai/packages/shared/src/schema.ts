// One definition per shape: each schema below is both the type (`v.InferOutput`) and its validation, with the
// path-style wording the rest of the app reports ("task.goal must be a non-empty string").
import * as v from 'valibot';

export { v };

const NON_EMPTY = 'must be a non-empty string';
const OBJECT = 'must be an object';
const DURABLE_ID = 'must be a durable identifier';

/** A JSON-style object: not an array, a Date, or any other object kind. */
const isPlainObject = (input: unknown): input is Record<string, unknown> =>
  typeof input === 'object' && input !== null && [Object.prototype, null].includes(Object.getPrototypeOf(input));

/**
 * `schema`, refusing anything but a plain object first. Valibot's object schemas accept arrays; wrapping their run,
 * rather than piping a check in front, keeps each one an object schema that a variant can still choose between.
 */
const plainOnly = <const S extends v.GenericSchema>(schema: S): S => {
  const refused = v.custom(() => false, OBJECT);
  const { '~standard': _, ...rest } = schema;
  return v._standardSchema<S>({
    ...rest,
    '~run': (dataset, config) => (isPlainObject(dataset.value) ? schema : refused)['~run'](dataset, config),
  } as Omit<S, '~standard'>);
};

/** A string that is non-blank and never contains NUL, optionally bounded in UTF-16 code units. */
export const text = (max?: number) => {
  const message = max === undefined ? NON_EMPTY : `${NON_EMPTY} of at most ${max} characters`;
  return v.pipe(v.string(message), v.check((value) =>
    !value.includes('\0') && value.trim() !== '' && (max === undefined || value.length <= max), message));
};

/** A string that may be empty, without null bytes and of at most `max` characters. */
export const anyText = (max?: number) => {
  const message = max === undefined ? 'must be a string' : `must be a string of at most ${max} characters`;
  return v.pipe(v.string(message), v.check((value) =>
    !value.includes('\0') && (max === undefined || value.length <= max), message));
};

/** A safe integer within [minimum, maximum]. */
export const int = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => {
  const message = maximum === Number.MAX_SAFE_INTEGER
    ? `must be an integer of at least ${minimum}`
    : `must be an integer from ${minimum} through ${maximum}`;
  return v.pipe(v.number(message), v.safeInteger(message), v.minValue(minimum, message), v.maxValue(maximum, message));
};

/** A finite number within [minimum, maximum]. */
export const num = (minimum: number, maximum = Infinity) => {
  const message = maximum === Infinity
    ? `must be a number of at least ${minimum}`
    : `must be a number from ${minimum} through ${maximum}`;
  return v.pipe(v.number(message), v.check((value) =>
    Number.isFinite(value) && value >= minimum && value <= maximum, message));
};

export const percent = () => num(0, 100);

/** A list of `item`, optionally required to be non-empty, free of repeats, or bounded in length. */
export const list = <const T extends v.GenericSchema>(
  item: T,
  { nonEmpty = false, unique = false, maxItems = Infinity }: ListOptions = {},
) => v.pipe(
  v.array(item, 'must be an array'),
  v.check((values) => !nonEmpty || values.length > 0, 'must not be empty'),
  v.maxLength(maxItems, `must have at most ${maxItems} entries`),
  v.check((values) => !unique || new Set(values).size === values.length, 'must not repeat a value'),
);
interface ListOptions { nonEmpty?: boolean; unique?: boolean; maxItems?: number }

/** A list of non-empty strings of at most `maxLength`. */
export const texts = ({ maxLength, ...options }: ListOptions & { maxLength?: number } = {}) =>
  list(text(maxLength), options);

/**
 * A plain object whose every key is `key` and every value is `value`. Unlike Valibot's record, it keeps and checks
 * every own key, including `__proto__` and `constructor`, rather than silently dropping them.
 */
export const map = <const K extends v.GenericSchema<string>, const V extends v.GenericSchema>(
  key: K, value: V, message = OBJECT,
) =>
  v.pipe(
    v.custom<Record<string, unknown>>(isPlainObject, message),
    v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const output = {} as Record<v.InferOutput<K>, v.InferOutput<V>>;
      for (const [name, entry] of Object.entries(dataset.value)) {
        const item = { type: 'object', origin: 'value', input: dataset.value, key: name, value: entry } as const;
        const checkedKey = v.safeParse(key, name, { abortEarly: true });
        if (!checkedKey.success) {
          addIssue({ message: `key ${checkedKey.issues[0].message}`, path: [{ ...item, origin: 'key' }] });
          return NEVER;
        }
        const checked = v.safeParse(value, entry, { abortEarly: true });
        if (!checked.success) {
          const [issue] = checked.issues;
          addIssue({ message: wording(issue), path: [item, ...issue.path ?? []] });
          return NEVER;
        }
        // Assignment would invoke the `__proto__` setter instead of keeping that key.
        Object.defineProperty(output, name,
          { value: checked.output, enumerable: true, writable: true, configurable: true });
      }
      return output;
    }),
  );

/**
 * An identifier safe to name anywhere: never a path, URL or other authority, and at most `max` characters; an id
 * another program owns, such as a client's model id, is held to the alphabet alone (`max` Infinity).
 */
export const durableId = (max = 128) => v.pipe(v.string(DURABLE_ID), v.regex(new RegExp(
  `^[A-Za-z0-9][A-Za-z0-9._:-]${max === Infinity ? '*' : `{0,${max - 1}}`}$`, 'u'), DURABLE_ID));

/** A lowercase SHA-256 hex digest. */
export const digest = () =>
  v.pipe(v.string('must be a SHA-256 hex digest'), v.regex(/^[a-f0-9]{64}$/u, 'must be a SHA-256 hex digest'));

/** The exact revision of each artifact, by artifact id: its file's digest. */
export const revisionMap = () => map(text(), digest());

export const timestamp = () =>
  v.pipe(v.string('must be a timestamp'), v.check((value) =>
    Number.isFinite(Date.parse(value)), 'must be a timestamp'));

export const bool = () => v.boolean('must be a boolean');

export const oneOf = <const T extends readonly [string, ...string[]]>(values: T) =>
  v.picklist(values, `must be one of: ${values.join(', ')}`);

export const exactly = <const T extends string | number | boolean>(value: T) =>
  v.literal(value, `must be ${JSON.stringify(value)}`);

/** An absolute filesystem path. */
export const absolutePath = () =>
  v.pipe(text(), v.check((value) => value.startsWith('/'), 'must be an absolute path'));

export const record = <const T extends v.ObjectEntries>(entries: T) => plainOnly(v.strictObject(entries, OBJECT));

/** One of several records, chosen by the value of `key`. */
export const variant = <const K extends string, const O extends v.VariantOptions<K>>(key: K, options: O) =>
  plainOnly(v.variant(key, options, OBJECT));

export class SchemaError extends TypeError {
  readonly path: string;

  constructor(message: string, path = '') {
    super(message);
    this.name = new.target.name;
    this.path = path;
  }
}

/** `value` as `schema` describes it, or a `SchemaError` (or the error class `as`) naming the first offending path. */
export function parse<const S extends v.GenericSchema>(
  schema: S, value: unknown, label: string, as: new (message: string, path: string) => Error = SchemaError,
): v.InferOutput<S> {
  const result = v.safeParse(schema, value, { abortEarly: true });
  if (result.success) return result.output;
  const [issue] = result.issues;
  const path = label + (issue.path ?? []).map(({ key }) => typeof key === 'number' ? `[${key}]`
    : /^[A-Za-z_$][\w$]*$/.test(String(key)) ? `.${String(key)}` : `[${JSON.stringify(key)}]`).join('');
  throw new as(`${path} ${wording(issue)}`, path);
}

/** What is wrong at an issue's path, in the app's wording. */
function wording(issue: v.BaseIssue<unknown>): string {
  if (issue.type === 'strict_object' && issue.path?.length) {
    return issue.expected === 'never' ? 'is not recognized' : 'is required';
  }
  if (issue.type === 'variant' && issue.path?.length) {
    if (issue.received === 'undefined') return 'is required';
    // An option matched by an absent key (an optional `never`) is not a value anyone could supply.
    const expected = (issue.expected ?? '').replace(/["()]/g, '').split(' | ')
      .filter((value) => value !== 'never' && value !== 'undefined');
    return `must be one of: ${expected.join(', ')}`;
  }
  return issue.message;
}

/**
 * The JSON Schema advertised for `schema` (a tool's input, say), derived from the definition that checks it so the two
 * cannot drift apart. Covers the shapes above; a check JSON Schema cannot state is enforced but not advertised.
 */
export function jsonSchema(schema: v.GenericSchema): Record<string, unknown> {
  const [base, ...actions] = steps(schema);
  const result: Record<string, unknown> = {};
  const shape = base as v.GenericSchema & { options?: unknown; item?: v.GenericSchema; entries?: v.ObjectEntries };
  if (base.type === 'string' || base.type === 'boolean') result.type = base.type;
  else if (base.type === 'number') {
    result.type = actions.some(({ type }) => type === 'safe_integer') ? 'integer' : 'number';
  } else if (base.type === 'picklist') Object.assign(result, { type: 'string', enum: shape.options });
  else if (base.type === 'array') Object.assign(result, { type: 'array', items: jsonSchema(shape.item!) });
  else if (base.type === 'strict_object') {
    const entries = Object.entries(shape.entries!);
    result.type = 'object';
    result.properties = Object.fromEntries(entries.map(([key, entry]) => {
      if (entry.type !== 'optional') return [key, jsonSchema(entry)];
      const { wrapped, default: fallback } = entry as v.OptionalSchema<v.GenericSchema, unknown>;
      return [key, { ...jsonSchema(wrapped), ...(fallback === undefined ? {} : { default: fallback }) }];
    }));
    const required = entries.filter(([, entry]) => entry.type !== 'optional').map(([key]) => key);
    if (required.length > 0) result.required = required;
    result.additionalProperties = false;
  } else throw new TypeError(`no JSON Schema for ${base.type}`);
  for (const { type, requirement, description } of actions as Step[]) {
    if (type === 'min_value') result.minimum = requirement;
    if (type === 'max_value' && requirement !== Number.MAX_SAFE_INTEGER) result.maximum = requirement;
    if (type === 'max_length' && base.type === 'array' && requirement !== Infinity) result.maxItems = requirement;
    if (type === 'regex') result.pattern = (requirement as RegExp).source;
    if (type === 'description') result.description = description;
  }
  return result;
}
interface Step { type: string; requirement?: unknown; description?: string }

/** A schema's base followed by every pipe action, nested pipes flattened in order. */
const steps = (schema: v.GenericSchema): [v.GenericSchema, ...Step[]] => {
  if (!('pipe' in schema)) return [schema];
  const [head, ...rest] = schema.pipe as [v.GenericSchema, ...Step[]];
  return [...steps(head), ...rest];
};