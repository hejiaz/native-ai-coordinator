// @native-ai/endpoint — the endpoint module public API.
//
// Turns a native AI surface into a persistent routable endpoint via the E1-E8 lifecycle (stages defined in
// this package's README). Other modules use it through opaque identifiers only:
//
//   import { resolveTargetSurface } from '@native-ai/endpoint';
//   const served = resolveTargetSurface(target, savedBindings); // the surface and binding, or why not
//   // ...the caller builds the family's adapter from it, then:
//   const id = await adapter.identify();               // E1
//   const { locator } = await adapter.create();        // E2
//   const sub = await adapter.submit(locator, turn);   // E3: `turn` is the coordinator's turn record
//   const state = await adapter.observe(locator, turn); // E4
//   const out = await adapter.collect(locator, turn);   // E5
//
// No provider-name branch appears in the caller: provider knowledge lives in the provider packages.
// Local-folder<->endpoint movement (the two-tier workspace transport and the authorized bridge) lives in the separate
// @native-ai/workspace module; adapters here delegate to it.

export * from './sdk/index.ts';
export * from './connection.ts';
export * from './providers/index.ts';
