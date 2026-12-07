// A provider's browser surface contract: the one declaration of how its page is read and driven. A runtime profile is
// resolved from it for one browser profile, one native mode, and the models the provider's own menu offered; nothing
// else is added or translated, so the profile a session runs is the contract the provider package declares. The
// contracts ship with this extension, so tests check them; nothing checks them at run time.
import { offeredModelIds } from './protocol-contract.js';

/**
 * The runtime profile one browser profile runs one mode with. Each offered model name (which the request that carries
 * them checked) becomes a menu option and a value its button may show; a name offered twice is still one model. A
 * mode offers the models its page's menu listed, and no other: none is named in advance.
 */
export function resolveSurfaceProfile(contract, { browserProfileId, nativeModeId, offeredModelNames = [] }) {
  const { modes, ...shared } = contract;
  const mode = Object.hasOwn(modes, nativeModeId) ? modes[nativeModeId] : undefined;
  if (!mode) throw new Error(`surface contract declares no mode ${nativeModeId}`);
  const model = shared.selection.model;
  const models = offeredModelIds([...new Set(offeredModelNames)]);
  return {
    ...shared,
    browserProfileId,
    selection: {
      ...shared.selection,
      ...(model && models.size > 0 ? {
        model: {
          ...model,
          options: Object.fromEntries([...models].map(([modelId, name]) => [
            modelId, { selector: model.list.selector, accessibleName: name, ...model.list.name ? { name: model.list.name } : {} },
          ])),
          values: modelValues(models),
        },
      } : {}),
    },
    controls: {
      ...shared.controls,
      ...(mode.document ? { response: { ...shared.controls.response, document: mode.document } } : {}),
      ...(mode.confirmAfterSubmit ? { confirmAfterSubmit: mode.confirmAfterSubmit, run: mode.run } : {}),
      ...(mode.report ? { report: mode.report } : {}),
    },
  };
}

/** The effort ids a contract declares: the options of its effort control. */
export function effortIds(contract) {
  return Object.keys(contract.selection.effort?.options ?? {});
}

/**
 * Each listed name, plus the name without its version ("Flash-Lite" for "3.5 Flash-Lite") where a button shows only
 * that and no other model shares it; a shared short name names no model, so that model stays unverified.
 */
function modelValues(models) {
  const values = Object.fromEntries([...models].map(([modelId, name]) => [name, modelId]));
  const short = new Map();
  for (const [modelId, name] of models) {
    const unversioned = /^\d+(?:\.\d+)* (.+)$/.exec(name)?.[1];
    if (unversioned) short.set(unversioned, [...short.get(unversioned) ?? [], modelId]);
  }
  for (const [name, modelIds] of short) {
    if (modelIds.length === 1 && !Object.hasOwn(values, name)) values[name] = modelIds[0];
  }
  return values;
}
