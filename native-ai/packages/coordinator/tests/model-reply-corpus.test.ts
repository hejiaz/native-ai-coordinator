// Every router reply in the model-reply corpus, replayed through the service and the durable native router: a reply
// that parses is executed, and one that is refused is asked again with its reason in the router's next brief.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { RecordedTurn } from '@native-ai/endpoint';
import { ROUTER_REPLIES } from '../../routing/tests/model-reply-corpus.ts';
import { CoordinatorService, DurableNativeRouter } from '../src/index.ts';
import { RouterAdapter, setup } from './native-router-support.ts';

for (const { name, reply, refused } of ROUTER_REPLIES) {
  const outcome = refused ? 'refused, with its reason in the next brief' : 'executed';
  test(`the router reply "${name}" is ${outcome}`, async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    const briefs: string[] = [];
    const submit = adapter.submit.bind(adapter);
    adapter.submit = async (locator: string, turn: RecordedTurn) => {
      briefs.push(turn.request.objective);
      return submit(locator, turn);
    };
    // The corpus reply comes first; the ask after a refusal gets a reply that is executed.
    const accepted = RouterAdapter.prototype.collect.bind(adapter);
    adapter.collect = async () => briefs.length === 1 ? { provenance: 'native_write' as const, reply } : accepted();
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => adapter },
      router: new DurableNativeRouter({ database, instanceId: 'router-corpus' }), instanceId: 'controller-corpus',
    });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await service.runUntilIdle();
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    if (!refused) {
      assert.equal(briefs.length, 1);
      return;
    }
    assert.equal(briefs.length, 2);
    assert.match(briefs[1]!, new RegExp(`\\nREFUSED:\\n- your last decision was refused and not executed: ${refused.source}`));
  });
}
