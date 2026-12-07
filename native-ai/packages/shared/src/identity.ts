/**
 * Catalog-owned opaque identity for one surface with one concrete effort selected. A surface id may carry the
 * provider's model id, so neither the surface id nor the target id has a length bound.
 */
export function catalogTargetId(surfaceId: string, effortId: string): string {
  validateCatalogIdentityPart(surfaceId, 'surface');
  validateCatalogIdentityPart(effortId, 'effort');
  if (surfaceId.includes('#')) throw new TypeError('catalog target identifier surface must not contain #');
  return `${surfaceId}#${encodeURIComponent(effortId)}`;
}

/**
 * The id of a surface of the account `accountBindingId`. It names that binding first, so every surface and target id
 * of one account begins with `accountTargetPrefix(accountBindingId)`: whatever names a target names its account.
 */
export function accountSurfaceId(accountBindingId: string, rest: string): string {
  validateCatalogIdentityPart(accountBindingId, 'account binding');
  if (accountBindingId.includes('/')) throw new TypeError('catalog surface account binding must not contain /');
  return `${accountTargetPrefix(accountBindingId)}${rest}`;
}

/** The start of every surface and target id of the account `accountBindingId`. */
export function accountTargetPrefix(accountBindingId: string): string {
  return `${accountBindingId}/`;
}

export function parseCatalogTargetId(targetId: string): { surfaceId: string; effortId: string } {
  if (typeof targetId !== 'string') throw new TypeError('catalog target identifier must be a string');
  const separator = targetId.indexOf('#');
  if (separator <= 0 || separator !== targetId.lastIndexOf('#')) {
    throw new TypeError('catalog target identifier must contain one surface and effort separator');
  }
  const surfaceId = targetId.slice(0, separator);
  const encodedEffortId = targetId.slice(separator + 1);
  let effortId: string;
  try {
    effortId = decodeURIComponent(encodedEffortId);
  } catch {
    throw new TypeError('catalog target identifier has an invalid effort encoding');
  }
  validateCatalogIdentityPart(surfaceId, 'surface');
  validateCatalogIdentityPart(effortId, 'effort');
  if (encodeURIComponent(effortId) !== encodedEffortId) {
    throw new TypeError('catalog target identifier effort encoding is not canonical');
  }
  return { surfaceId, effortId };
}

function validateCatalogIdentityPart(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new TypeError(`catalog target identifier ${label} must be a nonempty string`);
  }
}
