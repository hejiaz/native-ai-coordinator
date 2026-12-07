import assert from 'node:assert/strict';
import test from 'node:test';

import type { DesktopAppState } from '../renderer/controller.ts';
import { accountsNeedingAttention, launchView } from '../renderer/app-shell-model.ts';

type Connections = NonNullable<DesktopAppState['connections']>;
type Connection = Connections['connections'][number];

function connection(status: Connection['status'], id: string): Connection {
  return {
    connectionId: id, revision: 2, providerId: 'openai',
    method: 'browser', modes: [], label: 'ChatGPT browser', accountName: 'owner@example.com', status, billing: 'subscription',
    checkedAt: null,
  };
}

function stateWith(connections?: Connection[]): DesktopAppState {
  return {
    view: 'task', busy: false, policyDraft: '',
    ...(connections ? { connections: { revision: 1, connections, subscriptionAccounts: [], targets: [] } } : {}),
  } as DesktopAppState;
}

test('the rail counts the accounts that need attention: every account not connected now', () => {
  assert.equal(accountsNeedingAttention(stateWith([
    connection('connected', 'a'), connection('not_connected', 'b'), connection('not_connected', 'c'),
  ])), 2);
});

test('no account needs attention while every one is connected, or before connections are read', () => {
  assert.equal(accountsNeedingAttention(stateWith([connection('connected', 'a')])), 0);
  assert.equal(accountsNeedingAttention(stateWith([])), 0);
  assert.equal(accountsNeedingAttention(stateWith(undefined)), 0);
});

test('launch opens the open task even before any folder or account exists', () => {
  const bootstrap = { revision: 1, activeTaskId: 'task:open', workspaces: [], tasks: [], sessions: [] };
  assert.equal(launchView({ bootstrap, connections: { revision: 1, connections: [], targets: [], subscriptionAccounts: [] } }), 'task');
  assert.equal(launchView({ bootstrap: { ...bootstrap, activeTaskId: undefined }, connections: undefined }),
    'get_started', 'with no open task, no folder and no account, launch gets started');
});
