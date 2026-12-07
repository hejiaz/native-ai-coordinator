// @native-ai/endpoint/providers — independently registered provider packages.
// A common adapter family (browser, official-client) serves multiple providers; each surface stays
// separately tested. A surface with no supported method is declared unsupported and fails closed.
export * from './browser/native-bridge-adapter.ts';
export * from './official-client/cli-agent.ts';
export * from './manifest.ts';
export * from './targets.ts';
