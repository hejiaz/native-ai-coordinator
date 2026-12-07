import { BrowserModeMetadata, v } from '@native-ai/shared';
// The checks the shipped surface contracts pass: each contract, every runtime profile resolved from it, and its
// account descriptor. The contracts ship with the extension, so tests run these over every shipped contract and
// nothing runs them at run time.
import { FIELD_PATTERN, validOfferedModelName } from '../extension/protocol-contract.js';
import { rejectUnknownFields, requireRecord } from '../extension/protocol.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';

const RENDERED_ATTRIBUTES = new Set(['aria-label', 'alt', 'title', 'src', 'href']);
const MAX_PATTERN_LENGTH = 256;

const contractFields = new Set([
  'schemaVersion', 'id', 'providerOrigin', 'newChatUrl', 'identity', 'selection', 'controls', 'modes',
]);
const modeFields = new Set(['metadata', 'runLength', 'confirmAfterSubmit', 'run', 'oneTurn', 'report', 'document']);
const CONTRACT_BROWSER_PROFILE = 'browser-profile:contract';

/** While contractSelectors runs, each selector the checks accept. */
let acceptedSelectors;

/** Every selector a contract reads: each value the checks below accept as a selector while they validate it. */
export function contractSelectors(contract) {
  acceptedSelectors = new Set();
  try {
    validateSurfaceContract(contract);
    return [...acceptedSelectors];
  } finally {
    acceptedSelectors = undefined;
  }
}

/**
 * Validates a contract by resolving every mode it declares: each must give a valid runtime profile, the mode control
 * must name exactly the declared modes, and a model menu is read for its offered models, never named in advance.
 */
export function validateSurfaceContract(input) {
  const contract = requireRecord(input, 'surface contract');
  rejectUnknownFields(contract, contractFields, 'surface contract');
  const modes = requireRecord(contract.modes, 'surface contract modes');
  const modeIds = Object.keys(modes);
  if (modeIds.length === 0) throw new Error('surface contract declares no mode');
  const model = contract.selection?.model;
  if (model !== undefined && (model.list === undefined || model.options !== undefined || model.values !== undefined)) {
    throw new Error('surface contract model is read from the menu it lists, never named in advance');
  }
  for (const [nativeModeId, mode] of Object.entries(modes)) {
    const declared = requireRecord(mode, `surface contract mode ${nativeModeId}`);
    rejectUnknownFields(declared, modeFields, `mode ${nativeModeId}`);
    v.parse(BrowserModeMetadata, { metadata: mode.metadata, runLength: mode.runLength });
    if (mode.oneTurn !== undefined && mode.oneTurn !== true) {
      throw new Error(`surface contract mode ${nativeModeId} declares oneTurn as anything but true`);
    }
    const profile = resolveSurfaceProfile(contract, { browserProfileId: CONTRACT_BROWSER_PROFILE, nativeModeId });
    validateSurfaceProfile(profile);
  }
  const nativeMode = contract.selection.nativeMode;
  const named = new Set(nativeMode.source === 'presence_map'
    ? [nativeMode.absentValue, ...Object.keys(nativeMode.markers)].filter((id) => id !== undefined)
    : modeIds);
  for (const option of Object.keys(nativeMode.options ?? {})) named.add(option);
  if (named.size !== modeIds.length || !modeIds.every((id) => named.has(id))) {
    throw new Error('surface contract mode control does not name exactly its declared modes');
  }
  return input;
}

const allowedProfileFields = new Set([
  'schemaVersion', 'id', 'providerOrigin', 'newChatUrl', 'browserProfileId', 'identity', 'selection', 'controls',
]);
const allowedIdentityFields = new Set(['account', 'conversation']);
const allowedSelectionFields = new Set(['nativeMode', 'model', 'effort', 'order']);
const allowedSettingDescriptorFields = new Set([
  'source', 'selector', 'attribute', 'pattern', 'presentValue', 'absentValue', 'markers', 'prepare', 'options',
  'values', 'list', 'scope', 'perMessage', 'within', 'firstText',
]);
const allowedResponseDescriptorFields = new Set([
  'selector', 'text', 'finished', 'failed', 'limited', 'incomplete', 'leftOut', 'document', 'download',
]);
// Every control a turn needs is declared, a page without a busy control as null; the rest exist only where offered.
const requiredControls = ['composer', 'submit', 'busy', 'userTurn', 'response', 'turnUnit'];
const allowedControls = new Set([
  ...requiredControls, 'confirmAfterSubmit', 'run', 'report', 'limited', 'attachmentFailed', 'attachmentRemove', 'recentChat',
]);
const attributePattern = /^[A-Za-z_:][A-Za-z0-9_.:-]{0,127}$/;
const MAX_SELECTOR_LENGTH = 512;

/** `grant` may be a grant or any binding that carries one; the profile must match its origin and browser profile. */
export function validateSurfaceProfile(input, grant) {
  const profile = requireRecord(input, 'surface profile');
  rejectUnknownFields(profile, allowedProfileFields, 'surface profile');
  if (profile.schemaVersion !== 1) throw new Error('surface profile schemaVersion must be 1');
  const identity = requireRecord(profile.identity, 'surface profile identity');
  rejectUnknownFields(identity, allowedIdentityFields, 'surface profile identity');
  const controls = requireRecord(profile.controls, 'surface profile controls');
  rejectUnknownFields(controls, allowedControls, 'surface profile controls');
  const selection = requireRecord(profile.selection, 'surface profile selection');
  rejectUnknownFields(selection, allowedSelectionFields, 'surface profile selection');
  const providerOrigin = exactHttpsOrigin(profile.providerOrigin, 'profile provider origin');
  const validated = {
    schemaVersion: 1,
    id: requiredId(profile.id, 'profile id'),
    providerOrigin,
    newChatUrl: newChatUrl(profile.newChatUrl, providerOrigin),
    browserProfileId: requiredId(profile.browserProfileId, 'profile browser identity'),
    identity: {
      account: validateAccountIdentityDescriptor(identity.account),
      conversation: validateIdentityDescriptor(identity.conversation, 'conversation'),
    },
    selection: Object.fromEntries(Object.entries(requiredNativeMode(selection)).map(([name, value]) => [
      name,
      name === 'order' ? validateSelectionOrder(value) : validateSettingDescriptor(value, `${name} selection`),
    ])),
    controls: validateControls(controls),
  };
  if (grant !== undefined) {
    const expected = requireRecord(grant, 'surface profile grant');
    if (validated.providerOrigin !== expected.providerOrigin) {
      throw new Error('surface profile has the wrong provider origin');
    }
    if (validated.browserProfileId !== expected.browserProfileId) {
      throw new Error('surface profile has the wrong browser profile identity');
    }
  }
  return Object.freeze({
    ...validated,
    identity: Object.freeze(validated.identity),
    selection: Object.freeze(validated.selection),
    controls: Object.freeze(validated.controls),
  });
}

function requiredNativeMode(selection) {
  if (selection.nativeMode === undefined) throw new Error('surface profile selection names no mode control');
  return selection;
}

function validateControls(controls) {
  for (const name of requiredControls) {
    if (controls[name] === undefined) throw new Error(`surface profile controls has no ${name}`);
  }
  // A mode that confirms a plan names the objects of the run its confirmation starts; no other mode does.
  if ((controls.confirmAfterSubmit === undefined) !== (controls.run === undefined)) {
    throw new Error('confirmAfterSubmit and run are declared together');
  }
  const validators = {
    response: validateResponseDescriptor, turnUnit: validateTurnUnit, confirmAfterSubmit: validateConfirmation,
    run: validateRun, report: validateReport, limited: (value) => validateControlTarget(value, 'page-wide usage-limit notice'),
    attachmentFailed: (value) => requiredSelector(value, 'failed attachment'), recentChat: validateRecentChat,
  };
  return Object.fromEntries(Object.entries(controls)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => [name, validators[name]
      ? validators[name](value)
      : name === 'busy' && value === null ? null : requiredSelector(value, name)]));
}

function validateResponseDescriptor(value) {
  const descriptor = requireRecord(value, 'response descriptor');
  rejectUnknownFields(descriptor, allowedResponseDescriptorFields, 'response descriptor');
  return Object.freeze({
    selector: requiredSelector(descriptor.selector, 'response'),
    ...(descriptor.text !== undefined ? { text: requiredSelector(descriptor.text, 'response text') } : {}),
    finished: descriptor.finished === null ? null : requiredSelector(descriptor.finished, 'response finished marker'),
    // What a reply the provider ended without an answer shows inside it.
    ...(descriptor.failed !== undefined
      ? { failed: validateControlTarget(descriptor.failed, 'response failed marker') } : {}),
    // What a reply the provider ended on the account's usage limit shows inside it.
    ...(descriptor.limited !== undefined
      ? { limited: validateControlTarget(descriptor.limited, 'response usage-limit marker') } : {}),
    ...(descriptor.incomplete !== undefined
      ? { incomplete: validateControlTarget(descriptor.incomplete, 'response incomplete marker') } : {}),
    // What a reply draws that is no part of its text, such as the header each code block in it is drawn under.
    ...(descriptor.leftOut !== undefined
      ? { leftOut: requiredSelector(descriptor.leftOut, 'response left-out part') } : {}),
    ...(descriptor.document !== undefined ? { document: validateDocument(descriptor.document) } : {}),
    // The control in a reply that downloads a document the reply wrote.
    ...(descriptor.download !== undefined
      ? { download: requiredSelector(descriptor.download, 'response document download') } : {}),
  });
}

function validateDocument(value) {
  const descriptor = requireRecord(value, 'response document');
  rejectUnknownFields(descriptor, new Set(['open', 'panel', 'openNamePrefix', 'panelNamePrefix']), 'response document');
  return Object.freeze({
    open: requiredSelector(descriptor.open, 'document open'),
    panel: requiredSelector(descriptor.panel, 'document panel'),
    openNamePrefix: requiredName(descriptor.openNamePrefix, 'document open name prefix'),
    panelNamePrefix: requiredName(descriptor.panelNamePrefix, 'document panel name prefix'),
  });
}

/** The unit each message is drawn in, and the attribute its provider keys it by. */
function validateTurnUnit(value) {
  const unit = requireRecord(value, 'turn unit');
  rejectUnknownFields(unit, new Set(['selector', 'key']), 'turn unit');
  return Object.freeze({
    selector: requiredSelector(unit.selector, 'turn unit'), key: validateAttribute(unit.key, 'turn unit'),
  });
}

/** The account's recent chats a page lists: each entry, the attribute holding its id after a prefix, and its page. */
function validateRecentChat(value) {
  const list = requireRecord(value, 'recent chat list');
  rejectUnknownFields(list, new Set(['selector', 'key', 'idPrefix', 'path']), 'recent chat list');
  if (typeof list.idPrefix !== 'string' || !/^[A-Za-z0-9_-]{1,16}$/.test(list.idPrefix)) {
    throw new Error('recent chat id prefix is invalid');
  }
  if (typeof list.path !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)+$/.test(list.path)) {
    throw new Error('recent chat path must be a path under the origin ending in /');
  }
  return Object.freeze({
    selector: requiredSelector(list.selector, 'recent chat'), key: validateAttribute(list.key, 'recent chat'),
    idPrefix: list.idPrefix, path: list.path,
  });
}

/**
 * A confirmed run's own objects: its status card, what the card matches once the run ended, the control on the card
 * that opens a finished run's report, the panel the report is drawn in, the report read inside that panel, and, for a
 * report that cites its sources, its citations.
 */
function validateRun(value) {
  const run = requireRecord(value, 'run');
  const fields = ['card', 'done', 'open', 'panel', 'report'];
  rejectUnknownFields(run, new Set([...fields, 'citations']), 'run');
  return Object.freeze({
    ...Object.fromEntries(fields.map((name) => [name, requiredSelector(run[name], `run ${name}`)])),
    ...(run.citations === undefined ? {} : { citations: validateCitations(run.citations) }),
  });
}

/** A report's footnote markers and the attribute that numbers each, and the source links in its panel, each titled. */
function validateCitations(value) {
  const citations = requireRecord(value, 'run citations');
  rejectUnknownFields(citations, new Set(['marker', 'number', 'source', 'title']), 'run citations');
  return Object.freeze({
    marker: requiredSelector(citations.marker, 'citation marker'),
    number: validateAttribute(citations.number, 'citation number'),
    source: requiredSelector(citations.source, 'citation source'),
    title: requiredSelector(citations.title, 'citation title'),
  });
}

/** A report drawn in a frame of another origin: the frame, and its first line, done text, and report inside it. */
function validateReport(value) {
  const report = requireRecord(value, 'report');
  const fields = ['frame', 'status', 'done', 'text'];
  rejectUnknownFields(report, new Set([...fields, 'export', 'surface']), 'report');
  if (typeof report.done !== 'string' || report.done.trim() === '') throw new Error('report done is invalid');
  return Object.freeze({
    ...Object.fromEntries(fields.map((name) =>
      [name, name === 'done' ? report.done : requiredSelector(report[name], `report ${name}`)])),
    ...(report.export === undefined ? {} : { export: validateReportExport(report.export) }),
    ...(report.surface === undefined ? {} : { surface: requiredSelector(report.surface, 'report surface') }),
  });
}

/** The card's menu, its items, and the name of the one item that exports the report. */
function validateReportExport(value) {
  const exported = requireRecord(value, 'report export');
  rejectUnknownFields(exported, new Set(['menu', 'item', 'name']), 'report export');
  if (typeof exported.name !== 'string' || exported.name.trim() === '') throw new Error('report export name is invalid');
  return Object.freeze({
    menu: requiredSelector(exported.menu, 'report export menu'),
    item: requiredSelector(exported.item, 'report export item'),
    name: exported.name,
  });
}

/** Candidate provider-owned controls a tool mode shows after submit before it starts; each must be named. */
function validateConfirmation(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw new Error('confirmAfterSubmit controls are invalid');
  }
  return Object.freeze(value.map((item) => {
    const target = validateControlTarget(item, 'confirmAfterSubmit');
    if (typeof target === 'string' || target.accessibleName === undefined) {
      throw new Error('confirmAfterSubmit control requires an accessible name');
    }
    return target;
  }));
}

function validateIdentityDescriptor(input, name) {
  const descriptor = requireRecord(input, `${name} identity descriptor`);
  if (descriptor.source === 'location_path') {
    rejectUnknownFields(descriptor, new Set(['source', 'prefix', 'placeholderPrefix', 'idPattern']),
      `${name} identity descriptor`);
    if (typeof descriptor.prefix !== 'string' || !/^\/(?:[A-Za-z0-9._~-]+\/)*$/.test(descriptor.prefix)) {
      throw new Error(`${name} identity location prefix is invalid`);
    }
    const { placeholderPrefix, idPattern } = descriptor;
    if (placeholderPrefix !== undefined &&
        (typeof placeholderPrefix !== 'string' || !/^[A-Za-z0-9._~%-]{1,64}$/.test(placeholderPrefix))) {
      throw new Error(`${name} identity placeholder prefix is invalid`);
    }
    if (idPattern !== undefined) {
      try {
        if (typeof idPattern !== 'string' || idPattern.length === 0 || idPattern.length > MAX_PATTERN_LENGTH) {
          throw new Error();
        }
        new RegExp(idPattern);
      } catch {
        throw new Error(`${name} identity id pattern is invalid`);
      }
    }
    return Object.freeze({
      source: 'location_path', prefix: descriptor.prefix, ...(placeholderPrefix ? { placeholderPrefix } : {}),
      ...(idPattern ? { idPattern } : {}),
    });
  }
  if (descriptor.source !== undefined && descriptor.source !== 'attribute') {
    throw new Error(`${name} identity source is invalid`);
  }
  rejectUnknownFields(
    descriptor,
    new Set(descriptor.source === 'attribute' ? ['source', 'selector', 'attribute'] : ['selector', 'attribute']),
    `${name} identity descriptor`,
  );
  const attribute = descriptor.attribute;
  if (typeof attribute !== 'string' || !attributePattern.test(attribute)) {
    throw new Error(`${name} identity attribute is invalid`);
  }
  return Object.freeze({
    ...(descriptor.source === 'attribute' ? { source: 'attribute' } : {}),
    selector: requiredSelector(descriptor.selector, name),
    attribute,
  });
}

function validateSettingDescriptor(input, name) {
  const descriptor = requireRecord(input, `${name} descriptor`);
  rejectUnknownFields(descriptor, allowedSettingDescriptorFields, `${name} descriptor`);
  const source = descriptor.source ?? 'attribute';
  if (source !== 'attribute' && source !== 'presence' && source !== 'presence_map' && source !== 'text') {
    throw new Error(`${name} source is invalid`);
  }
  const options = descriptor.options === undefined
    ? undefined
    : Object.fromEntries(Object.entries(requireRecord(descriptor.options, `${name} options`)).map(([id, option]) => [
      requiredId(id, `${name} option id`), validateControlTarget(option, `${name} option`),
      ]));
  const values = descriptor.values === undefined
    ? undefined
    : Object.fromEntries(Object.entries(requireRecord(descriptor.values, `${name} values`)).map(([raw, canonical]) => {
        if (!raw || raw.length > 256 || /[\0\r\n]/.test(raw)) throw new Error(`${name} observed value is invalid`);
        return [raw, requiredId(canonical, `${name} canonical value`)];
      }));
  // A mode read from its markers alone names no selector of its own.
  if (source === 'presence_map' && descriptor.selector !== undefined) {
    throw new Error(`${name} presence map takes no selector`);
  }
  const selector = source === 'presence_map' ? undefined : requiredSelector(descriptor.selector, name);
  // Only a text observation reads through a pattern's one capture group.
  if (source !== 'text' && descriptor.pattern !== undefined) throw new Error(`${name} pattern applies only to text`);
  if (descriptor.firstText !== undefined && (source !== 'text' || descriptor.firstText !== true)) {
    throw new Error(`${name} first text applies only to text`);
  }
  let observation;
  if (source === 'presence') {
    if (descriptor.attribute !== undefined || values || descriptor.markers !== undefined ||
        descriptor.presentValue === descriptor.absentValue) {
      throw new Error(`${name} presence observation is invalid`);
    }
    observation = {
      source,
      selector,
      presentValue: requiredId(descriptor.presentValue, `${name} present value`),
      absentValue: requiredId(descriptor.absentValue, `${name} absent value`),
    };
  } else if (source === 'presence_map') {
    if (descriptor.attribute !== undefined || descriptor.presentValue !== undefined || values) {
      throw new Error(`${name} presence map observation is invalid`);
    }
    // No markers means the page shows no other mode: it is always in absentValue. Without an absent value, a page
    // that shows none of the markers does not show its mode.
    const markers = requireRecord(descriptor.markers, `${name} presence map markers`);
    const count = Object.keys(markers).length;
    if (count > 8 || Object.hasOwn(markers, String(descriptor.absentValue)) ||
        (descriptor.absentValue === undefined && count < 2)) {
      throw new Error(`${name} presence map observation is invalid`);
    }
    observation = {
      source,
      ...(descriptor.absentValue === undefined ? {}
        : { absentValue: requiredId(descriptor.absentValue, `${name} absent value`) }),
      markers: Object.freeze(Object.fromEntries(Object.entries(markers).map(([mode, marker]) => [
        requiredId(mode, `${name} marker id`), validateControlTarget(marker, `${name} marker`),
      ]))),
    };
  } else if (source === 'attribute') {
    if (descriptor.presentValue !== undefined || descriptor.absentValue !== undefined ||
        descriptor.markers !== undefined) {
      throw new Error(`${name} attribute observation is invalid`);
    }
    observation = {
      selector,
      attribute: validateAttribute(descriptor.attribute, name),
    };
  } else {
    if (descriptor.attribute !== undefined || descriptor.presentValue !== undefined ||
        descriptor.absentValue !== undefined || descriptor.markers !== undefined) {
      throw new Error(`${name} text observation is invalid`);
    }
    observation = {
      source, selector, ...optionalPattern(descriptor.pattern, name), ...descriptor.firstText ? { firstText: true } : {},
    };
  }
  let prepare;
  if (descriptor.prepare !== undefined) {
    if (!Array.isArray(descriptor.prepare) || descriptor.prepare.length === 0 || descriptor.prepare.length > 8) {
      throw new Error(`${name} prepare controls are invalid`);
    }
    prepare = descriptor.prepare.map((item) => validateControlTarget(item, `${name} prepare`));
  }
  // Where an opened menu lists what it offers, read by name only; its single prepare control opens it.
  let list;
  if (descriptor.list !== undefined) {
    if (prepare?.length !== 1) throw new Error(`${name} list needs one prepare control`);
    list = validateOfferedList(descriptor.list, name);
  }
  // A setting the page keeps for the account rather than for one chat (scope 'account') is set again in a bound chat,
  // so the page must offer its options; any other setting is the chat's own and only checked there.
  if (descriptor.scope !== undefined && (descriptor.scope !== 'account' || !options)) {
    throw new Error(`${name} scope is invalid`);
  }
  // A value the page picks for one message only (perMessage) is picked again before each turn, so the page must offer it.
  if (descriptor.perMessage !== undefined && (!Array.isArray(descriptor.perMessage) ||
      !descriptor.perMessage.every((value) => options && Object.hasOwn(options, value)))) {
    throw new Error(`${name} perMessage is invalid`);
  }
  // A value picked from within another (`within`), both offered, has that one chosen first where the page shows a third.
  const offered = (value) => typeof value === 'string' && Boolean(options) && Object.hasOwn(options, value);
  if (descriptor.within !== undefined && (typeof descriptor.within !== 'object' || descriptor.within === null ||
      !Object.entries(descriptor.within).every(([value, base]) => offered(value) && offered(base) && value !== base))) {
    throw new Error(`${name} within is invalid`);
  }
  return Object.freeze({
    ...observation,
    ...(prepare ? { prepare: Object.freeze(prepare) } : {}),
    ...(options ? { options: Object.freeze(options) } : {}),
    ...(values ? { values: Object.freeze(values) } : {}),
    ...(list ? { list } : {}),
    ...(descriptor.scope ? { scope: descriptor.scope } : {}),
    ...(descriptor.perMessage ? { perMessage: Object.freeze([...descriptor.perMessage]) } : {}),
    ...(descriptor.within ? { within: Object.freeze({ ...descriptor.within }) } : {}),
  });
}

/**
 * `name` picks out the part of an entry that holds its name, where the entry's own name is not it;
 * `ignore` names the entries a menu lists that are not choices of this setting (another product, an upgrade);
 * `checked` matches the one entry the menu marks as chosen; `unavailable` is what an entry shows when the account's plan
 * cannot pick it.
 */
function validateOfferedList(input, name) {
  const list = requireRecord(input, `${name} list`);
  rejectUnknownFields(list, new Set(['selector', 'name', 'ignore', 'checked', 'view', 'unavailable']), `${name} list`);
  const ignore = list.ignore ?? [];
  if (!Array.isArray(ignore) || !ignore.every(validOfferedModelName)) {
    throw new Error(`${name} list ignore is invalid`);
  }
  return Object.freeze({
    selector: requiredSelector(list.selector, `${name} list`),
    ...(ignore.length > 0 ? { ignore: Object.freeze([...ignore]) } : {}),
    ...(list.name !== undefined ? { name: requiredSelector(list.name, `${name} list name`) } : {}),
    ...(list.checked !== undefined ? { checked: requiredSelector(list.checked, `${name} list checked`) } : {}),
    ...(list.view !== undefined ? { view: validateControlTarget(list.view, `${name} list view`) } : {}),
    ...(list.unavailable !== undefined ? { unavailable: requiredName(list.unavailable, `${name} list unavailable`) } : {}),
  });
}

function validateControlTarget(input, name) {
  if (typeof input === 'string') return requiredSelector(input, name);
  const target = requireRecord(input, name);
  rejectUnknownFields(target, new Set(['selector', 'accessibleName', 'name']), name);
  return Object.freeze({
    selector: requiredSelector(target.selector, name),
    ...(target.accessibleName === undefined ? {} : { accessibleName: requiredName(target.accessibleName, name) }),
    ...(target.name === undefined ? {} : { name: requiredSelector(target.name, `${name} name`) }),
  });
}

function requiredName(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\0\r\n]/.test(value)) {
    throw new Error(`${name} accessible name is invalid`);
  }
  return value;
}

function validateAttribute(value, name) {
  if (typeof value !== 'string' || !attributePattern.test(value)) {
    throw new Error(`${name} attribute is invalid`);
  }
  return value;
}

function validateSelectionOrder(input) {
  if (!Array.isArray(input) || input.length !== 3 || new Set(input).size !== 3 ||
      !input.every((name) => ['nativeMode', 'model', 'effort'].includes(name))) {
    throw new Error('surface profile selection order is invalid');
  }
  return Object.freeze([...input]);
}

function newChatUrl(value, providerOrigin) {
  const url = new URL(requiredUrl(value, 'profile new chat URL'));
  if (url.origin !== providerOrigin || url.href !== value || url.search || url.hash) {
    throw new Error('profile new chat URL must be an exact page on the provider origin');
  }
  return value;
}

function exactHttpsOrigin(value, name) {
  const url = new URL(requiredUrl(value, name));
  if (url.protocol !== 'https:' || url.origin !== value || url.pathname !== '/') {
    throw new Error(`${name} must be an exact HTTPS origin`);
  }
  return value;
}

function requiredUrl(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || value !== value.trim() ||
      /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${name} is invalid`);
  }
  try { new URL(value); } catch { throw new Error(`${name} is invalid`); }
  return value;
}

function requiredSelector(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SELECTOR_LENGTH) {
    throw new Error(`${name} selector is invalid`);
  }
  acceptedSelectors?.add(value);
  return value;
}

function requiredId(value, name) {
  if (typeof value !== 'string' || !FIELD_PATTERN.test(value)) throw new Error(`${name} is invalid`);
  return value;
}

/** Validates an account identity descriptor, returning a frozen copy with only its declared fields. */
export function validateAccountIdentityDescriptor(input, label = 'account identity') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${label} must be an object`);
  const source = input.source ?? 'attribute';
  if (source === 'attribute') {
    exactFields(input, ['source', 'selector', 'attribute', 'pattern', 'reveal', 'signedOut', 'opaque'], label);
    if (!RENDERED_ATTRIBUTES.has(input.attribute)) throw new Error(`${label} attribute must be one the page renders`);
    return Object.freeze({
      ...(input.source === 'attribute' ? { source: 'attribute' } : {}),
      selector: selector(input.selector, label),
      attribute: input.attribute,
      ...optionalPattern(input.pattern, label),
      ...optionalReveal(input.reveal, label),
      ...optionalSignedOut(input.signedOut, label),
      ...optionalOpaque(input.opaque, label),
    });
  }
  if (source === 'text') {
    exactFields(input, ['source', 'selector', 'pattern', 'firstText', 'reveal', 'signedOut', 'opaque'], label);
    if (input.firstText !== undefined && input.firstText !== true) {
      throw new Error(`${label} declares firstText as anything but true`);
    }
    return Object.freeze({
      source, selector: selector(input.selector, label), ...optionalPattern(input.pattern, label),
      ...input.firstText ? { firstText: true } : {},
      ...optionalReveal(input.reveal, label), ...optionalSignedOut(input.signedOut, label),
      ...optionalOpaque(input.opaque, label),
    });
  }
  if (source === 'name') {
    exactFields(input, ['source', 'selector', 'reveal', 'signedOut', 'opaque'], label);
    return Object.freeze({
      source, selector: selector(input.selector, label),
      ...optionalReveal(input.reveal, label), ...optionalSignedOut(input.signedOut, label),
      ...optionalOpaque(input.opaque, label),
    });
  }
  if (source === 'location_path') throw new Error(`${label} must be observed from the provider page`);
  throw new Error(`${label} source must be rendered text or a rendered attribute`);
}

/** A pattern has exactly one capture group, whose match is the value read (here, the account id). */
function optionalPattern(value, label) {
  if (value === undefined) return {};
  let groups;
  try {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATTERN_LENGTH) throw new Error();
    groups = new RegExp(`${value}|`).exec('').length - 1;
  } catch {
    throw new Error(`${label} pattern is invalid`);
  }
  if (groups !== 1) throw new Error(`${label} pattern must have exactly one capture group`);
  return { pattern: value };
}

/**
 * `reveal` names the page's own account button, for a page that shows the account only in the menu that button
 * opens. Only a tab the extension opened for the read may press it (see revealPageAccount).
 */
function optionalReveal(value, label) {
  return value === undefined ? {} : { reveal: selector(value, `${label} reveal`) };
}

/**
 * `signedOut` names what only the provider's signed-out page draws: an identify reads the account signed out only
 * where the page draws it and no account (see readAccountAnswer).
 */
function optionalSignedOut(value, label) {
  return value === undefined ? {} : { signedOut: selector(value, `${label} signed-out marker`) };
}

function optionalOpaque(value, label) {
  if (value !== undefined && value !== true) throw new Error(`${label} declares opaque as anything but true`);
  return value ? { opaque: true } : {};
}

/** An account descriptor's selector: a required selector that is more than blanks and holds no line break or NUL. */
function selector(value, label) {
  if (typeof value === 'string' && (value.trim() === '' || /[\0\r\n]/.test(value))) {
    throw new Error(`${label} selector is invalid`);
  }
  return requiredSelector(value, label);
}

function exactFields(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} has unsupported field ${key}`);
  }
}
