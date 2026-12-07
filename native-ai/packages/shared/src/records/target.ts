import { catalogTargetId } from '../identity.ts';
import { record, text, v } from '../schema.ts';

const CATALOG_ID = 512;

/**
 * Exact requested native execution combination. Values are catalog ids, not enums. A model or effort id is the
 * provider's own name or id, as long as the provider makes it, and so is every surface and target id built from it.
 */
export const SurfaceKey = record({
  providerId: text(CATALOG_ID),
  accountBindingId: text(CATALOG_ID),
  nativeModeId: text(CATALOG_ID),
  modelId: text(),
  effortId: text(),
});
export type SurfaceKey = v.InferOutput<typeof SurfaceKey>;

const isCatalogTargetId = ({ targetId, surfaceId, key }: { targetId: string; surfaceId: string; key: SurfaceKey }) => {
  try {
    return targetId === catalogTargetId(surfaceId, key.effortId);
  } catch {
    return false;
  }
};

/** A catalog surface with one concrete effort selected. `targetId` is opaque outside catalog/policy. */
export const ResolvedTarget = v.pipe(
  record({ targetId: text(), surfaceId: text(), key: SurfaceKey }),
  v.forward(v.check(isCatalogTargetId, 'must be the catalog id of surfaceId and key.effortId'), ['targetId']),
);
export type ResolvedTarget = v.InferOutput<typeof ResolvedTarget>;

export const isResolvedTarget = (value: unknown): value is ResolvedTarget => v.is(ResolvedTarget, value);

export function sameSurfaceKey(left: SurfaceKey, right: SurfaceKey): boolean {
  return left.providerId === right.providerId &&
    left.accountBindingId === right.accountBindingId &&
    left.nativeModeId === right.nativeModeId &&
    left.modelId === right.modelId &&
    left.effortId === right.effortId;
}

export function sameResolvedTarget(left: ResolvedTarget, right: ResolvedTarget): boolean {
  return left.targetId === right.targetId &&
    left.surfaceId === right.surfaceId &&
    sameSurfaceKey(left.key, right.key);
}
