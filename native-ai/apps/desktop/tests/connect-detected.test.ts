import assert from 'node:assert/strict';
import test from 'node:test';

import { BRIDGE_HOST_UNREACHABLE } from '@native-ai/native-bridge';

import { command, privilegedFacade, testAuthority } from './privileged-test-support.ts';
import type { DesktopInternalResults, PrivilegedUtilityFacade } from '../main/coordinator/internal-contracts.ts';
import type { DesktopAuthorityAdapter } from '../main/privileged/contracts.ts';
import { createAccountDetection } from '../main/privileged/connect-detected.ts';

type ConnectedAccount = DesktopInternalResults['connect_official_client'];
type BrowserAccounts = DesktopInternalResults['connect_browser_accounts'];

const METHODS = [
  { providerId: 'anthropic', method: 'browser' },
  { providerId: 'anthropic', method: 'official_client' },
  { providerId: 'google', method: 'official_client' },
  { providerId: 'openai', method: 'browser' },
  { providerId: 'openai', method: 'official_client' },
];

/** A utility stand-in that connects each client and browser account as `connect` and `browser` answer. */
function fakeUtility({
  connect = (providerId: string): ConnectedAccount =>
    ({ connectionId: `client:${providerId}`, providerId, connected: true }),
  browser = async (): Promise<BrowserAccounts> => ({ accounts: [], unreachable: [] }),
  methods = METHODS,
}: {
  connect?: (providerId: string, executable: string) => ConnectedAccount;
  browser?: () => Promise<BrowserAccounts>;
  methods?: typeof METHODS;
} = {}) {
  const log: string[] = [];
  const backend: PrivilegedUtilityFacade = {
    read: async (request) => {
      if (request.read === 'provider_setup') {
        return { revision: 7, methods, candidates: [], termsDisclosures: [] } as never;
      }
      throw new Error(`unexpected read ${request.read}`);
    },
    internal: (async (request: { kind: string; providerId?: string; executable?: string }) => {
      log.push(`${request.kind}${request.providerId ? `:${request.providerId}` : ''}`);
      if (request.kind === 'connect_official_client') return connect(request.providerId!, request.executable!);
      if (request.kind === 'connect_browser_accounts') return browser();
      throw new Error(`unexpected internal request ${request.kind}`);
    }) as PrivilegedUtilityFacade['internal'],
    command: (async () => {
      throw new Error('detection runs no utility command');
    }) as PrivilegedUtilityFacade['command'],
    subscribe: () => () => {},
  };
  return { backend, log };
}

function authority(overrides: Partial<DesktopAuthorityAdapter>): DesktopAuthorityAdapter {
  return testAuthority({
    beginProviderOnboarding: async () => { throw new Error('detection must not open a provider sign-in page'); },
    chooseOfficialClient: async () => { throw new Error('detection must not ask the owner to choose a client'); },
    ...overrides,
  });
}

/** One whole detection, the owner's Check against provider setup `revision`, by main over `backend`. */
function detect(revision: number, backend: PrivilegedUtilityFacade, given: DesktopAuthorityAdapter) {
  return createAccountDetection(backend, given, () => () => {})
    .run(command('connect_detected_accounts', {}, revision));
}

test('installed official clients connect without a picker or a sign-in page, and a missing one is skipped', async () => {
  const executables: string[] = [];
  const utility = fakeUtility({
    connect: (providerId, executable) => {
      executables.push(executable);
      return providerId === 'anthropic'
        ? {
          connectionId: 'client:anthropic', providerId, connected: false,
          detail: 'The official client reports no signed-in account.',
        }
        : { connectionId: `client:${providerId}`, providerId, connected: true };
    },
  });
  const result = await detect(7, utility.backend, authority({
    detectOfficialClient: async (providerId) =>
      providerId === 'google' ? undefined : `/Users/owner/.local/bin/${providerId}`,
  }));

  assert.deepEqual(result.results.map(({ providerId, method, outcome, connectionId }) =>
    `${providerId}:${method}:${outcome}:${connectionId}`), [
    'anthropic:official_client:needs_attention:client:anthropic', 'google:official_client:not_detected:undefined',
    'openai:official_client:connected:client:openai',
  ]);
  assert.equal(result.results[0]!.detail, 'The official client reports no signed-in account.');
  assert.deepEqual(executables, ['/Users/owner/.local/bin/anthropic', '/Users/owner/.local/bin/openai']);
  assert.deepEqual(utility.log, [
    'connect_official_client:anthropic', 'connect_official_client:openai', 'connect_browser_accounts',
  ]);
});

test('every browser account the extension identifies is connected and checked as itself, saying why when it is not',
  async () => {
    const utility = fakeUtility({
      browser: async () => ({
        accounts: [
          { connectionId: 'account:claude', providerId: 'anthropic', connected: true },
          {
            connectionId: 'account:chatgpt', providerId: 'openai', connected: false,
            detail: 'No account is signed in at chatgpt.com.',
          },
        ],
        unreachable: [],
      }),
    });
    const result = await detect(7, utility.backend,
      authority({ detectOfficialClient: async () => undefined }));
    assert.deepEqual(result.results.filter(({ method }) => method === 'browser'), [
      {
        providerId: 'anthropic', method: 'browser', connectionId: 'account:claude', outcome: 'connected',
        detail: 'Connected and verified.',
      },
      {
        providerId: 'openai', method: 'browser', connectionId: 'account:chatgpt',
        outcome: 'needs_attention',
        detail: 'No account is signed in at chatgpt.com.',
      },
    ]);
  });

test('while the Chrome extension is not connected, the browser half is deferred, to run again', async () => {
  const utility = fakeUtility({ browser: async () => { throw new Error(BRIDGE_HOST_UNREACHABLE); } });
  const result = await detect(7, utility.backend, authority({
    detectOfficialClient: async () => undefined,
  }));
  assert.deepEqual(result.results.at(-1),
    { method: 'browser', outcome: 'deferred', detail: BRIDGE_HOST_UNREACHABLE });

  // Any other failure of the browser half fails it alone; it is not deferred.
  const broken = fakeUtility({
    browser: async () => { throw new Error('identify answered for another browser profile'); },
  });
  const failed = await detect(7, broken.backend, authority({
    detectOfficialClient: async () => undefined,
  }));
  assert.deepEqual(failed.results.at(-1), {
    method: 'browser', outcome: 'failed', detail: 'identify answered for another browser profile',
  });
});

test('one client failing to connect does not stop the others, and a stale setup revision changes nothing', async () => {
  const utility = fakeUtility({
    connect: (providerId) => {
      if (providerId === 'anthropic') throw new Error('official client executable is not executable');
      return { connectionId: `client:${providerId}`, providerId, connected: true };
    },
  });
  const result = await detect(7, utility.backend, authority({
    detectOfficialClient: async (providerId) => `/usr/local/bin/${providerId}`,
  }));
  assert.deepEqual(result.results.map(({ providerId, outcome }) => `${providerId}:${outcome}`), [
    'anthropic:failed', 'google:connected', 'openai:connected',
  ]);
  assert.equal(result.results[0]!.detail, 'official client executable is not executable');

  const stale = fakeUtility();
  await assert.rejects(detect(6, stale.backend, authority({
    detectOfficialClient: async () => '/opt/homebrew/bin/claude',
  })), /provider setup revision conflict/);
  assert.deepEqual(stale.log, []);
});

test('the renderer reaches detection only through the privileged facade command', async () => {
  const utility = fakeUtility({ methods: METHODS.filter(({ method }) => method === 'official_client') });
  const facade = privilegedFacade(utility.backend, authority({
    detectOfficialClient: async () => undefined,
  }));
  const result = await facade.command(command('connect_detected_accounts', {}, 7));
  assert.deepEqual(result.results.map(({ outcome }) => outcome), ['not_detected', 'not_detected', 'not_detected']);
  assert.deepEqual(utility.log, [], 'with no browser method and no client, nothing is connected');
});

test('a browser half that left provider pages unread adds one partial row naming each, to run again', async () => {
  const utility = fakeUtility({
    browser: async () => ({
      accounts: [{ connectionId: 'account:claude', providerId: 'anthropic', connected: true }],
      unreachable: [
        { providerId: 'openai', providerOrigin: 'https://chatgpt.com', browserProfileId: 'a', reason: 'no answer' },
        { providerId: 'openai', providerOrigin: 'https://chatgpt.com', browserProfileId: 'b', reason: 'no answer' },
        { providerId: 'xai', providerOrigin: 'https://grok.com', reason: 'the tab closed' },
      ],
    }),
  });
  const result = await detect(7, utility.backend,
    authority({ detectOfficialClient: async () => undefined }));
  assert.deepEqual(result.results.filter(({ method }) => method === 'browser'), [
    {
      providerId: 'anthropic', method: 'browser', connectionId: 'account:claude', outcome: 'connected',
      detail: 'Connected and verified.',
    },
    {
      method: 'browser', outcome: 'partial',
      detail: 'Some provider pages did not answer: https://chatgpt.com: no answer; https://grok.com: the tab closed',
    },
  ]);
});
