// The local HTTPS server every provider host resolves to in these tests: it answers each page from the test's own
// fixtures, with a certificate made for these tests alone, and records every request so a test can show that each
// one stayed local.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

import { releaseAfter } from './teardown.js';

const tls = {
  key: readFileSync(new URL('./tls/key.pem', import.meta.url)),
  cert: readFileSync(new URL('./tls/cert.pem', import.meta.url)),
};

/** A page with nothing a provider contract reads: no account, no composer, no transcript. */
export const BLANK_PAGE =
  '<!doctype html><html><head><title>fixture</title></head><body><main>fixture</main></body></html>';

/** The requests each fixture server still serving has taken, by its port. */
const requestsByPort = new Map();

/** Every request the fixture server at `port` has taken so far, oldest first; undefined when none serves there. */
export function fixtureRequests(port) {
  return requestsByPort.get(port);
}

/**
 * Serves `pageFor({ host, path })`'s HTML (or a blank page when it answers nothing) at every provider host until the
 * test ends, and answers its port and every request it took.
 */
export async function serveFixtures(t, pageFor = () => undefined) {
  const requests = [];
  const server = createServer(tls, (request, response) => {
    const host = request.headers.host;
    const path = request.url;
    requests.push({ host, path });
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(pageFor({ host, path }) ?? BLANK_PAGE);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  requestsByPort.set(port, requests);
  releaseAfter(t, () => new Promise((resolve) => {
    requestsByPort.delete(port);
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { port, requests };
}
