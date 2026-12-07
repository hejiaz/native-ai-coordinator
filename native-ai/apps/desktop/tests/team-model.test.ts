import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReadResults } from '../shared/contracts.ts';
import { shownIdentity, VISUAL_TARGETS, visualTeam } from '../renderer/development/visual-team-fixture.ts';
import { WORLD_TASK_FIXTURES, worldResources } from '../renderer/development/visual-world-fixture.ts';
import { worldTask } from '../renderer/development/visual-world-scenes.ts';
import {
  benchEntries,
  eventSentence,
  latestUnseen,
  liveStage,
  promotedAllowance,
  replayStage,
  seatLifecycle,
  stageFit,
  stageSplit,
  type StageSeat,
} from '../renderer/views/task/team-model.ts';

type Resource = ReadResults['subscription_resources']['items'][number];

test('live stage orders seats by what needs the user and draws exact, freshness-marked hand-offs', () => {
  const view = liveStage(visualTeam('team'));
  assert.equal(view.planner?.displayName, 'ChatGPT');
  assert.equal(view.planner?.activity, 'planning');
  assert.deepEqual(view.seats.map(({ displayName, activity }) => [displayName, activity]), [
    ['Claude Cowork', 'working'],
    ['Codex', 'working'],
    ['Gemini Deep Research', 'working'],
  ]);
  assert.deepEqual(view.files.map(({ name, userSupplied, readiness }) => [name, userSupplied, readiness]), [
    ['launch-notes.md', true, 'ready'],
    ['launch-brief.md', false, 'ready'],
    ['audience-evidence.md', false, 'writing'],
  ]);
  const read = view.edges.filter(({ kind }) => kind === 'read');
  assert.deepEqual(read.map(({ seat, file, stale }) => [seat, file, stale]), [
    ['session:cowork', 'artifact:notes', false],
    ['session:research', 'artifact:brief', false],
    ['session:codex', 'artifact:brief', true],
  ]);
  assert.deepEqual(view.edges.filter(({ kind }) => kind === 'made').map(({ seat, file }) => [seat, file]), [
    ['session:cowork', 'artifact:brief'],
    ['session:research', 'artifact:audience'],
  ]);
  assert.equal(view.edges.length, 5, 'no line runs from the planner to each seat');
  assert.equal(view.past, false);
  assert.deepEqual(view.waiting.map(({ assignmentId }) => assignmentId), ['assignment:positioning']);  // An uncertain seat outranks an idle one even when its name sorts later.
  assert.deepEqual(liveStage(visualTeam('recovery')).seats.map(({ displayName }) => displayName),
    ['Gemini Deep Research', 'Claude Cowork']);
  // A seat whose last assignment completed reads as finished rather than idle.
  assert.deepEqual(liveStage(visualTeam('build-review')).seats.map(({ displayName, activity }) => [displayName, activity]), [
    ['Codex', 'working'], ['Claude Cowork', 'done'], ['Gemini Deep Research', 'done'],
  ]);
  // A failed seat comes before the working ones: its failure is said on its card, first.
  assert.deepEqual(liveStage(worldTask('failed').team).seats.map(({ displayName }) => displayName),
    ['Codex', 'Claude Cowork', 'Claude Code']);
});

test('seats that ask the same of the owner stand in the order they joined the task, not by name', () => {
  const team = visualTeam('team');
  const joined = (times: Record<string, string>) => ({ ...team, members: team.members.map((member) =>
    times[member.sessionId] ? { ...member, joinedAt: times[member.sessionId]! } : member) });
  const names = (seats: readonly StageSeat[]) => seats.map(({ displayName }) => displayName);
  const researchFirst = joined({
    'session:research': '2026-09-20T16:00:00.000Z', 'session:codex': '2026-09-20T16:10:00.000Z',
  });
  assert.deepEqual(names(liveStage(researchFirst).seats), ['Gemini Deep Research', 'Codex', 'Claude Cowork'],
    'the three at work, the one that joined first before the others');
  const codexFirst = joined({
    'session:research': '2026-09-20T16:10:00.000Z', 'session:codex': '2026-09-20T16:00:00.000Z',
  });
  assert.deepEqual(names(liveStage(codexFirst).seats), ['Codex', 'Gemini Deep Research', 'Claude Cowork']);
  const replayed = names(replayStage(researchFirst, researchFirst.timeline.length - 1).seats);
  assert.ok(replayed.indexOf('Gemini Deep Research') < replayed.indexOf('Codex'), 'replay keeps the same order');
});

test('a seat names its account only where another seat on the stage shares its provider on another account', () => {
  const team = visualTeam('team');
  const alone = liveStage(team);
  assert.deepEqual([alone.planner!, ...alone.seats].map(({ accountAlias }) => accountAlias), [
    'Personal Plus', undefined, 'Personal Plus', undefined,
  ], 'the browser and client bindings remain distinct even when the subscription is linked');
  const oneNativeAccount = liveStage({ ...team, members: team.members.map((member) =>
    member.identity.providerId === 'openai' ? { ...member, identity: { ...member.identity,
      accountBindingId: 'openai-personal' } } : member) });
  assert.deepEqual([oneNativeAccount.planner!, ...oneNativeAccount.seats].map(({ accountAlias }) => accountAlias),
    [undefined, undefined, undefined, undefined], 'one native account per provider needs no account label');
  const codex = team.members.find(({ sessionId }) => sessionId === 'session:codex')!;
  const work = { ...codex, sessionId: 'session:codex-work', identity: {
    ...codex.identity, accountBindingId: 'openai-work', accountAlias: 'Work', targetId: 'openai/coding_agent/work' } };
  const shared = liveStage({ ...team, members: [...team.members, work] });
  const named = [shared.planner!, ...shared.seats].map(({ displayName, accountAlias }) => [displayName, accountAlias]);
  assert.deepEqual(named,
    [['ChatGPT', 'Personal Plus'], ['Claude Cowork', undefined], ['Codex', 'Personal Plus'], ['Codex', 'Work'],
      ['Gemini Deep Research', undefined]],
    'two OpenAI accounts: each OpenAI seat names its own; the others do not');
});

test('replay rebuilds the seats, files and finished steps from events, and claims no seat activity', () => {
  const team = visualTeam('team');
  const first = replayStage(team, 0);
  assert.equal(first.event?.kind, 'assigned');
  assert.deepEqual(first.seats.map(({ displayName }) => displayName), ['Claude Cowork']);
  assert.equal(first.files.length, 0);
  assert.equal(first.waiting.length, 0);

  const afterDraft = replayStage(team, team.timeline.findIndex(({ kind }) => kind === 'finished'));
  assert.equal(afterDraft.seats.find(({ displayName }) => displayName === 'Claude Cowork')?.completed, 1);
  assert.ok(afterDraft.files.some(({ name }) => name === 'launch-brief.md'));

  const end = replayStage(team, team.timeline.length - 1);
  assert.deepEqual([end.planner!, ...end.seats].map(({ activity }) => activity), ['idle', 'idle', 'idle', 'idle'],
    'what each seat was doing is main\'s to say; the event the stage narrates says what happened then');
  assert.equal(end.past, true, 'a replayed stage reads as the past');
  assert.deepEqual(end.waiting.map(({ assignmentId }) => assignmentId), ['assignment:positioning']);
  // Positions past either end clamp to the recorded window rather than inventing state.
  assert.deepEqual(replayStage(team, -5).seats, first.seats);
});

test('replayed to an assigned event, neither its seat reads working nor the planner planning', () => {
  const team = visualTeam('team');
  const positions = [...team.timeline.keys()].filter((position) => team.timeline[position]!.kind === 'assigned');
  assert.ok(positions.length > 1);
  for (const position of positions) {
    const view = replayStage(team, position);
    const { sessionId: given } = team.timeline[position]!;
    // A step queued for no seat yet names none.
    if (given) {
      const assigned = view.seats.find(({ sessionId }) => sessionId === given);
      assert.equal(assigned?.activity, 'idle', `the seat given a step at ${position} claims no activity`);
    }
    assert.equal(view.planner?.activity, 'idle', `nor does the planner at ${position}`);
  }
});

test('replay names an older version a seat worked from only once the file\'s newer version was recorded', () => {
  const { team } = worldTask('running');
  const codex = (view: ReturnType<typeof replayStage>) => view.seats.find(({ displayName }) => displayName === 'Codex');
  const staleLines = (view: ReturnType<typeof replayStage>) => view.edges.filter(({ stale }) => stale)
    .map(({ seat, file }) => `${seat} ${file}`);
  const handed = team.timeline.findIndex(({ kind, sessionId }) => kind === 'handed_off'
    && sessionId === 'session:codex');
  const before = replayStage(team, handed);
  assert.deepEqual(codex(before)?.staleInputs, [], 'at 09:24 the brief Codex was handed was still the newest');
  assert.deepEqual(staleLines(before), []);
  const saved = team.timeline.findIndex(({ kind, artifactId }) => kind === 'produced'
    && artifactId === 'artifact:brief');
  for (const position of [saved, team.timeline.length - 1]) {
    const view = replayStage(team, position);
    assert.deepEqual(codex(view)?.staleInputs, ['launch-brief.md'], `from 09:26, at ${view.event?.at}`);
    assert.deepEqual(staleLines(view), ['session:codex artifact:brief']);
  }
});

test('replay names an older input on a seat only from the moment it was handed over, even one already superseded',
  () => {
    const { team } = worldTask('running');
    const made = team.outputs.find(({ artifactId }) => artifactId === 'artifact:brief')!.at!;
    // A retried turn hands Codex the first brief at 09:28, two minutes after the newer one was recorded.
    const retried = new Date(Date.parse(made) + 2 * 60_000).toISOString();
    const codexBrief = ({ kind, sessionId }: { kind?: string; sessionId?: string | null; toSessionId?: string }) =>
      kind === 'handed_off' && sessionId === 'session:codex';
    const moved = team.timeline.find(codexBrief)!;
    const late = { ...team,
      handoffs: team.handoffs.map((handoff) => handoff.toSessionId === 'session:codex'
        ? { ...handoff, at: retried } : handoff),
      timeline: [...team.timeline.filter((item) => item !== moved), { ...moved, at: retried }] };
    const saved = late.timeline.findIndex(({ kind, artifactId }) => kind === 'produced'
      && artifactId === 'artifact:brief');
    const codex = (position: number) => replayStage(late, position).seats
      .find(({ displayName }) => displayName === 'Codex')?.staleInputs;
    assert.deepEqual(codex(saved), [], 'at 09:26 Codex works but has not been handed the older brief yet');
    assert.deepEqual(codex(late.timeline.length - 1), ['launch-brief.md'], 'from 09:28 it works from it');
  });

test('replay takes when an input went stale from its hand-off, as main records it, never from when the file was made',
  () => {
    const { team } = worldTask('running');
    const made = team.outputs.find(({ artifactId }) => artifactId === 'artifact:brief')!.at!;
    const later = new Date(Date.parse(made) + 30 * 60_000).toISOString();
    // Main says when the brief's newer version was recorded on the stale hand-off; the file reads as made later.
    const retimed = (newerRecordedAt: string | undefined, at: string) => ({ ...team,
      outputs: team.outputs.map((output) => output.artifactId === 'artifact:brief' ? { ...output, at } : output),
      handoffs: team.handoffs.map(({ newerRecordedAt: _recorded, ...handoff }) => handoff.state === 'stale'
        ? { ...handoff, ...(newerRecordedAt ? { newerRecordedAt } : {}) } : handoff) });
    const saved = team.timeline.findIndex(({ kind, artifactId }) => kind === 'produced'
      && artifactId === 'artifact:brief');
    const codex = (view: ReturnType<typeof replayStage>) => view.seats.find(({ displayName }) =>
      displayName === 'Codex')?.staleInputs;
    const staleLines = (view: ReturnType<typeof replayStage>) => view.edges.filter(({ stale }) => stale).length;
    const recorded = replayStage(retimed(made, later), saved);
    assert.deepEqual(codex(recorded), ['launch-brief.md'], 'stale from the hand-off\'s time, whatever the file says');
    assert.equal(staleLines(recorded), 1);
    // A stale hand-off that records no time says nothing in replay, even where the file reads as made long before.
    const untimed = replayStage(retimed(undefined, made), team.timeline.length - 1);
    assert.deepEqual(codex(untimed), []);
    assert.equal(staleLines(untimed), 0);
  });

test('the live stage shows each seat in exactly the activity main names for it', () => {
  const team = visualTeam('team');
  const [first, second, third] = team.members.filter(({ role }) => role === 'worker');
  const members = [
    { ...first!, activity: 'done' as const },
    { ...second!, activity: 'failed' as const },
    // An idle seat whose step completed is idle: finished is main's word, never derived here.
    { ...third!, activity: 'idle' as const, current: { ...third!.current!, state: 'completed' } },
  ];
  assert.deepEqual(liveStage({ ...team, members }).seats.map(({ sessionId, activity }) => [sessionId, activity])
    .sort(), members.map(({ sessionId, activity }) => [sessionId, activity]).sort());
});

test('bench joins each offered target to its exact account allowance and reads unavailable ones as main gives them',
  () => {
  const resources: Resource[] = [
    resource('resource:codex', 'openai', 'openai-personal', VISUAL_TARGETS.codex, 68, '2026-09-20T17:22:00.000Z'),
    resource('resource:claude', 'anthropic', 'anthropic-team', VISUAL_TARGETS.claudeCode, 12, null),
    // Same provider and surface but another account: it covers none of these targets, so it is never reported.
    resource('resource:other', 'anthropic', 'anthropic-personal', undefined, 99, null),
  ];
  const team = visualTeam('parallel');
  const deepseek = team.roster.find(({ identity }) => identity.displayName === 'DeepSeek')!;
  deepseek.until = '2026-09-20T16:35:00.000Z';
  assert.deepEqual(benchEntries(team, resources, '2026-09-20T16:30:00.000Z')
    .map(({ row, tone }) => [row.title, row.note, tone]), [
    ['Codex', '68% left · resets in 52 min', 'ok'],
    ['Claude Code', '12% left', 'ok'],
    ['DeepSeek', 'Reported exhausted · back in 5 min', 'muted'],
  ], 'a share is no verdict, main\'s reserve is; an unavailable target reads main\'s reason, neutral');
  assert.equal(benchEntries(team, resources, '2026-09-20T16:40:00.000Z').at(-1)?.row.note,
    'Reported exhausted · reset time passed, awaiting recheck');
  const low = { ...deepseek, reason: '12% left, below the 15% reserve' };
  assert.equal(benchEntries({ ...team, roster: [low] }, resources, '2026-09-20T16:30:00.000Z')[0]?.row.note,
    '12% left, below the 15% reserve · back in 5 min', 'any other reason, as main says it, in sentence case');
  const spent = resource('resource:deepseek', 'deepseek', 'deepseek-home', VISUAL_TARGETS.deepseek, 0,
    '2026-09-20T16:35:00.000Z');
  assert.equal(benchEntries(team, [...resources, spent], '2026-09-20T16:30:00.000Z').at(-1)?.row.note,
    'Reported exhausted · back in 5 min', 'main\'s verdict, never the allowance\'s reading of it');
  assert.deepEqual(benchEntries(visualTeam('parallel'), [], '2026-09-20T16:30:00.000Z')[0]?.row.note,
    'Not checked yet');
  const stale = { ...resource('resource:codex', 'openai', 'openai-personal', VISUAL_TARGETS.codex, 14, null),
    state: 'stale' as const };
  assert.equal(benchEntries(team, [stale], '2026-09-20T16:30:00.000Z')[0]?.tone, 'warning', 'out of date reads amber');
  const spentCodex = resource('resource:codex', 'openai', 'openai-personal', VISUAL_TARGETS.codex, 0,
    '2026-09-20T16:35:00.000Z');
  assert.equal(benchEntries(team, [spentCodex], '2026-09-20T16:30:00.000Z')[0]?.tone, 'muted',
    'out of usage is neutral on every screen');
  assert.ok(!benchEntries(visualTeam('team'), resources, '2026-09-20T16:30:00.000Z')
    .some(({ row }) => row.title === 'Codex'), 'a seated target is on the stage, not the bench');
});

test('an unavailable target reads main\'s reason as of the planner\'s last decision, never its allowance now', () => {
  const team = visualTeam('parallel');
  const deepseek = team.roster.find(({ identity }) => identity.displayName === 'DeepSeek')!;
  const now = '2026-09-20T16:30:00.000Z';
  const until = '2026-09-20T16:35:00.000Z';
  const left = (percent: number) =>
    [resource('resource:deepseek', 'deepseek', 'deepseek-home', VISUAL_TARGETS.deepseek, percent, null)];
  const under = { ...deepseek, reason: '8% left, below the 10% reserve', until };
  assert.equal(benchEntries({ ...team, roster: [under] }, left(8), now)[0]?.row.note,
    '8% left, below the 10% reserve · back in 5 min', 'the reserve main blocked it under, not only its share');
  const exhausted = { ...deepseek, reason: 'reported exhausted', until };
  const note = benchEntries({ ...team, roster: [exhausted] }, left(90), now)[0]?.row.note ?? '';
  assert.doesNotMatch(note, /90% left/, 'a share read since is no reason it is unavailable');
  assert.equal(note, 'Reported exhausted · back in 5 min');
  assert.equal(promotedAllowance({ ...team, roster: [exhausted] }, left(90), now), 'DeepSeek back in 5 min',
    'the foot names it by main\'s until, whatever its allowance reads now');
  assert.equal(promotedAllowance({ ...team, roster: [{ identity: deepseek.identity, status: 'offered' as const }] },
    left(12), now), undefined, 'an offered target is offered, however low its share');
  assert.equal(promotedAllowance({ ...team, roster: [{ identity: deepseek.identity, status: 'offered' as const }] },
    left(0), now), undefined, 'an offered target is offered, though its pool reads spent since main judged it');
});

test('bench reads each account\'s own allowance for two targets of one provider on different accounts', () => {
  const team = visualTeam('parallel');
  const offered = team.roster.find(({ identity }) => identity.displayName === 'Claude Code')!;
  const personal = {
    ...VISUAL_TARGETS.claudeCode, targetId: 'anthropic/coding_agent/claude-opus#personal',
    accountBindingId: 'anthropic-personal',
  };
  const roster = [offered, {
    ...offered, identity: { ...offered.identity, targetId: personal.targetId, accountBindingId: 'anthropic-personal' },
  }];
  const resources = [
    resource('resource:team', 'anthropic', 'anthropic-team', VISUAL_TARGETS.claudeCode, 12, null),
    resource('resource:personal', 'anthropic', 'anthropic-personal', personal, 90, null),
  ];
  assert.deepEqual(benchEntries({ ...team, roster }, resources, '2026-09-20T16:30:00.000Z')
    .map(({ targetId, row }) => [targetId, row.note]), [
    [VISUAL_TARGETS.claudeCode.targetId, '12% left'],
    [personal.targetId, '90% left'],
  ]);
});

test('a bench entry is a target row: its model and effort, so one model\'s efforts read apart, with a product\'s '
  + 'own effort left out', () => {
  const team = visualTeam('parallel');
  const offered = team.roster.find(({ status }) => status !== 'seated')!;
  const at = (targetId: string, modelId: string, effortId: string) =>
    ({ ...offered, identity: { ...offered.identity, targetId, modelId, effortId } });
  const roster = [
    at('codex#low', 'gpt-6-astra', 'low'), at('codex#high', 'gpt-6-astra', 'high'),
    at('glm#default', 'provider_default', 'provider_default'),
  ];
  assert.deepEqual(benchEntries({ ...team, roster }, [], '2026-09-20T16:30:00.000Z').map(({ row }) => row.detail),
    ['gpt-6-astra · low', 'gpt-6-astra · high', 'Native default']);
});

test('when more seats exist than fit, engaged ones keep cards and finished and idle ones step back; closed ones fold',
  () => {
    const view = liveStage(worldTask('many-seats').team);
    const names = (seats: readonly StageSeat[]) => seats.map(({ displayName }) => displayName);
    const tight = stageSplit(view.seats, 4);
    assert.deepEqual(names(tight.cards), ['Codex', 'Gemini Deep Research', 'Claude Code', 'Claude Cowork']);
    assert.deepEqual(names(tight.chips), ['Kimi', 'Gemini', 'DeepSeek']);
    assert.deepEqual(names(tight.closed), ['Claude Research']);
    const roomy = stageSplit(view.seats, 8);
    assert.equal(roomy.cards.length, 7, 'every open seat keeps its card while all fit');
    assert.deepEqual(roomy.chips, []);
    assert.deepEqual(names(roomy.closed), ['Claude Research']);
    const discussion = liveStage(worldTask('discussion').team);
    assert.equal(stageSplit(discussion.seats, 3).cards.length, 3, 'three finished seats that fit keep their cards');
  });

test('the stage form follows the cards the split keeps: engaged seats beyond what fits draw rows, never narrow cards',
  () => {
    const many = liveStage(worldTask('many-seats').team).seats;
    const names = (seats: readonly StageSeat[]) => seats.map(({ displayName }) => displayName);
    // 1024x700: a 776 px canvas holds three 200 px cards; four seats work.
    const minimum = stageFit(many, { canvas: 776, inner: 676, gap: 16 });
    assert.equal(minimum.form, 'rows', 'four engaged seats do not get 200 px each');
    assert.deepEqual(names(minimum.split.cards), ['Codex', 'Gemini Deep Research', 'Claude Code', 'Claude Cowork'],
      'the rows hold the engaged seats; the settled ones step back as chips');
    // 1440x900: four cards fit.
    const wide = stageFit(many, { canvas: 1192, inner: 1024, gap: 28 });
    assert.equal(wide.form, 'cards');
    assert.equal(wide.split.cards.length, 4);
    const three = liveStage(worldTask('running').team).seats;
    assert.equal(stageFit(three, { canvas: 776, inner: 676, gap: 16 }).form, 'cards', 'three seats fit at 1024');
    assert.equal(stageFit(three, undefined).form, 'cards', 'before it is measured the stage draws cards');
    assert.equal(stageFit(many, { canvas: 776, inner: 640, gap: 16 }, 'rows').form, 'rows',
      'the previous form holds within the dead band');
  });

test('the stage foot names the newest event the screen does not already show', () => {
  const { team } = worldTask('running');
  const event = latestUnseen(team, liveStage(team));
  assert.equal(event && eventSentence(event, team, true), 'Gemini Deep Research received launch-brief.md');
  const began = team.timeline.find(({ kind, sessionId }) => kind === 'assigned' && sessionId === 'session:research')!;
  assert.equal(eventSentence(began, team, true), 'Gemini Deep Research began working',
    'the foot leaves a step\'s objective to the card');
  assert.equal(eventSentence(began, team),
    'Gemini Deep Research began working: Test the audience narrative against current evidence',
    'in full where no card says it: Activity and the replay narration');
  const failed = worldTask('failed').team;
  assert.notEqual(latestUnseen(failed, liveStage(failed))?.kind, 'failed', 'a failure its card shows is not repeated');
});

test('the example world\'s timelines are as main projects them: an event for each hand-off, and a produced event '
  + 'only for a ready file a seat made', () => {
  for (const fixture of WORLD_TASK_FIXTURES.filter((name) => name !== 'long-timeline')) {
    const { team } = worldTask(fixture);
    for (const handoff of team.handoffs) {
      assert.ok(team.timeline.some(({ kind, artifactId, assignmentId, sessionId, at }) => kind === 'handed_off'
        && artifactId === handoff.artifactId && assignmentId === handoff.toAssignmentId
        && sessionId === handoff.toSessionId && at === handoff.at), `${fixture}: ${handoff.label} handed off`);
    }
    for (const event of team.timeline.filter(({ kind }) => kind === 'produced')) {
      const output = team.outputs.find(({ artifactId }) => artifactId === event.artifactId);
      assert.ok(output?.readiness === 'ready' && !output.userSupplied, `${fixture}: ${event.summary} is ready`);
    }
  }
});

test('the example world dates every file a seat made, as main does: a ready one by its version, any other by its turn',
  () => {
    for (const fixture of WORLD_TASK_FIXTURES) {
      const { team } = worldTask(fixture);
      const made = team.outputs.filter(({ producerSessionId, userSupplied }) => producerSessionId && !userSupplied);
      for (const output of made) assert.ok(output.at, `${fixture}: ${output.label}, ${output.readiness}, is dated`);
      // So the timeline's rule is what keeps a file still being written, or left incomplete, out of it.
      const produced = new Set(team.timeline.filter(({ kind }) => kind === 'produced')
        .map(({ artifactId }) => artifactId));
      assert.ok(made.every(({ artifactId, readiness }) => readiness === 'ready' || !produced.has(artifactId)),
        `${fixture}: no produced event for a file that is not ready`);
    }
  });

test('the stage foot names an abnormal allowance of a product off the team, and never one on it', () => {
  const now = new Date().toISOString();
  const { team } = worldTask('running');
  assert.equal(promotedAllowance(team, worldResources().items, now), 'DeepSeek back in 35 min');
  const healthy = worldResources().items.filter(({ providerId }) => providerId !== 'deepseek')
    .map((item) => ({ ...item, state: 'fresh' as const }));
  const available = { ...team, roster: team.roster.map((entry) => entry.status === 'unavailable'
    ? { identity: entry.identity, status: 'offered' as const } : entry) };
  assert.equal(promotedAllowance(available, healthy, now), undefined, 'healthy is silent');
  const seated = { ...team, roster: team.roster.map((entry) => ({ ...entry, status: 'seated' as const })) };
  assert.equal(promotedAllowance(seated, worldResources().items, now), undefined, 'a seat on the team is not named');
  const emails = worldTask('many-seats').team;
  assert.notEqual(promotedAllowance(emails, worldResources().items, now), 'Claude Research out of date',
    'nor one that closed: it is still on the team');
});

test('event sentences name seats by product, first, so a cut sentence keeps the name whole', () => {
  const team = visualTeam('team');
  const handed = team.timeline.find(({ kind, sessionId }) => kind === 'handed_off' && sessionId === 'session:codex')!;
  assert.equal(eventSentence(handed, team), 'Codex received launch-brief.md',
    'a hand-off describes received inputs, as the file\'s hint says Received by');
  const queued = team.timeline.find(({ kind, sessionId }) => kind === 'assigned' && sessionId === null)!;
  assert.equal(eventSentence(queued, team), 'Queued Develop positioning alternatives');
});

function resource(resourceId: string, providerId: string, accountBindingId: string,
  covered: typeof VISUAL_TARGETS.codex | undefined, remainingPercent: number, resetsAt: string | null): Resource {
  return {
    resourceId, providerId, accountBindingId, quotaScopeId: accountBindingId, quotaPoolId: 'pool',
    surfaceIds: [covered?.surfaceId ?? VISUAL_TARGETS.claudeCode.surfaceId],
    targets: covered ? [shownIdentity(covered, providerId)] : [], state: 'fresh',
    ordinaryUsageAllowed: true, planLabel: null, remainingPercent, spent: remainingPercent === 0, source: 'test',
    confidence: 'reported',
    observedAt: '2026-09-20T16:30:00.000Z',
    ...(resetsAt ? { binding: { windowId: 'weekly', kind: 'weekly' as const, resetsAt } } : {}),
  };
}

test('a seat shows its current assignment\'s lifecycle from its session, which keeps every assignment', () => {
  const team = visualTeam('team');
  const member = team.members.find(({ sessionId }) => sessionId === 'session:research');
  const lifecycle = {
    delivery: 'acknowledged', turn: 'running', artifact: 'pending', assignment: 'running',
    cancellation: 'not_requested',
  };
  const finished = { ...lifecycle, turn: 'completed', assignment: 'completed' };
  const session = {
    assignments: [
      { assignmentId: 'assignment:earlier', lifecycle: finished },
      { assignmentId: member!.current!.assignmentId, lifecycle },
      { assignmentId: 'assignment:later', lifecycle: finished },
    ],
  } as unknown as ReadResults['task']['sessions'][number];
  assert.deepEqual(seatLifecycle(member, session), lifecycle, 'the current assignment\'s, among the session\'s others');
  assert.equal(seatLifecycle(member, { ...session, assignments: [] }), undefined);
  assert.equal(seatLifecycle(undefined, session), undefined);
});

test('a seat and the planner name a native default model as every other view does', () => {
  const team = visualTeam('team');
  const observed = (sessionId: string) => sessionId === 'session:cowork' ? 'claude-opus' : null;
  const members = team.members.map((member) => ({
    ...member, identity: { ...member.identity, modelId: 'provider_default', observedModel: observed(member.sessionId) },
  }));
  const view = liveStage({ ...team, members });
  assert.equal(view.planner?.model, 'Native default');
  assert.deepEqual(view.seats.map(({ displayName, model }) => [displayName, model]), [
    ['Claude Cowork', 'claude-opus (Native default)'], ['Codex', 'Native default'],
    ['Gemini Deep Research', 'Native default'],
  ]);
});
