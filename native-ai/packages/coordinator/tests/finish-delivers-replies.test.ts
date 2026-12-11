// A finish delivers each session's latest reply for the current instruction and the files its step wrote; the
// planner's answer is its summary beside them, or its text when no step has a result (completeTerminalAction,
// the read contract's `summary`, the completion card's "The planner's summary"). The brief is the planner's one source
// for what a finish carries, so no line of it may call the answer "the answer to deliver".
//
// A planner that plans "On reply: deliver the report as the final answer" can re-type a long saved report into its
// finish. A provider such as DeepSeek can cut that reply off before its JSON closes; the decision then cannot be read,
// and on its last turn the task pauses at its turn cap with the report already saved, though an empty finish would have
// delivered it.
//
// The case below is a DeepSeek Chat planner that sends one Gemini Deep research step, whose 44 KB cited report is saved
// as a file and carried inline under the planner's last brief, with no turn left after it. The briefs below are that
// planner's first and last; the option's id is synthetic.

import assert from 'node:assert/strict';
import test from 'node:test';

import { SEED_MODEL_NOTES } from '@native-ai/policy';
import {
  parsePlannerDecision, PlannerDecisionError, renderDelta, renderFullBrief, resolveSend, type PlannerDecision,
  type RouterInput,
} from '@native-ai/routing';
import { sha256, type ReadyFileArtifactRef, type ResolvedTarget } from '@native-ai/shared';

const INSTRUCTION = 'Use Gemini Deep Research once to compare the heat-warning systems of NOAA/NWS, the UK Met ' +
  'Office, Météo-France, and the Australian Bureau of Meteorology. Research their current official definitions, ' +
  'thresholds, health guidance, forecast horizons, and public warning channels. Produce a detailed cited comparison, ' +
  'note any country or regional variations, and provide source links supporting each substantive claim. Return the ' +
  'complete report itself.';

const GEMINI: ResolvedTarget = {
  targetId: 'browser:google/deep_research/4-neon', surfaceId: 'browser:google/deep_research',
  key: {
    providerId: 'google', accountBindingId: 'account:google', nativeModeId: 'deep_research', modelId: '4-neon',
    effortId: 'provider_default',
  },
};

/** The step's reply as the app saved it; its bytes stand in for the 44 KB report. */
const REPORT_TEXT = 'Comparative Analysis of National Heat Warning Systems: Methodologies, Thresholds, and Public ' +
  'Health Frameworks\n\n(the report, verbatim, with its 66 sources)\n';
const REPORT: ReadyFileArtifactRef = {
  artifactId: 'artifact:attempt-1:reply', workspaceId: 'workspace:research',
  relativePath: '.native-ai/tasks/2026-11-07-0a1b2c3d/step-1-4e5f6a7b.md', revisionHash: sha256(REPORT_TEXT),
  readiness: 'ready', provenance: 'native_export_to_local', accessMethod: 'controller', producerAttemptId: 'attempt-1',
  sourceTimestamp: '2026-11-07T03:59:31.000Z',
};

/** The task at the planner's first turn: nothing sent, two turns left. */
function firstInput(): RouterInput {
  return {
    workspaceId: 'workspace:research',
    instructions: [{ revision: 1, text: INSTRUCTION, createdAt: '2026-11-07T03:49:24.449Z' }],
    eligible: [GEMINI],
    operationSupportByTarget: {
      [GEMINI.targetId]: ['create', 'attach', 'submit', 'observe', 'collect', 'workspace_read'],
    },
    targetContextById: { [GEMINI.targetId]: { reachesWorkspace: false, allowance: 'unknown' } },
    activeSessions: [], steps: [], outcomeContext: [], artifacts: [],
    capacityNow: { now: '2026-11-07T03:49:24.450Z', availableTaskTurns: 2 },
  };
}

/** The task at the planner's last turn: the research step replied, its report saved, no turn left after this one. */
function lastInput(): RouterInput {
  return {
    ...firstInput(),
    // The plan its first reply carried, which the brief does not echo while it is current.
    plan: { instructionRevision: 1, text: recordedSend().plan! },
    activeSessions: [{ sessionId: 'session:research', target: GEMINI, state: 'ready' }],
    steps: [{ label: 'step-1', assignmentId: 'assignment-1', sessionId: 'session:research',
      artifactIds: [REPORT.artifactId] }],
    outcomeContext: [{
      assignmentId: 'assignment-1', status: 'candidate_ready', finding: 'Native reply excerpt: Comparative Analysis',
      relevance: 'current', producerTarget: GEMINI, artifactIds: [REPORT.artifactId],
      replyArtifactId: REPORT.artifactId,
    }],
    artifacts: [REPORT],
    capacityNow: { now: '2026-11-07T03:59:32.461Z', availableTaskTurns: 0 },
  };
}

// The first turn's brief after its contract, and the whole of the last turn's brief.
const RECORDED_FIRST_AFTER_CONTRACT = [
  `TASK (2026-11-07): ${INSTRUCTION}`,
  '',
  "OPTIONS (a vendor's line is the user's dated notes on what sets it apart; .native-ai/model-profiles.md says what each " +
    "kind of mode and each vendor's models are good and bad at; choose a name from a mode's line):",
  '- google: strengths: Google is strongest when work spans its own ecosystem because Gemini can combine Search with ' +
    'connected Gmail, Photos, YouTube, Calendar, Drive and other apps, while Antigravity adds multi-agent execution, ' +
    "Google-platform skills, and both Gemini and partner reasoning models in one development environment. | weaknesses: " +
    "Google’s current official pages do not substantiate a task category where Claude or OpenAI is categorically " +
    "better; instead, Google itself keeps Claude models selectable inside Antigravity, so a planner wanting Anthropic’s " +
    'reasoning model specifically can choose Claude there rather than infer an unsupported Gemini advantage. (2026-11-19)',
  '  mode deep_research, supplied text only: google/deep_research/4-neon',
  '',
  'TURNS LEFT: 2, your own turns included',
].join('\n');
const RECORDED_LAST = [
  'UPDATE since your last brief. Reply as before: one JSON object in one ```json code block.',
  '',
  'RESULTS:',
  '- step-1, google/deep_research/4-neon: replied, below.',
  '',
  'TURNS LEFT: 0, your own turns included',
].join('\n');

/** The planner's first reply, verbatim (its SHA-256 is checked below). */
const RECORDED_SEND = '{"kind": "send", "steps": [{"to": "google/deep_research/4-neon", "instruction": "Produce a complete, ' +
  'detailed, fully cited comparison report on the heat-warning systems of four national weather agencies: ' +
  'NOAA/NWS (USA), the UK Met Office, Météo-France (France), and the Australian Bureau of Meteorology. For ' +
  'EACH agency, research and report: (1) the current official name(s) of its heat warning product(s) and ' +
  'how they are defined; (2) the exact thresholds/criteria that trigger each warning level (give numbers ' +
  'in °C/°F, duration conditions, and any night-time or humidity/heat-index criteria); (3) the official ' +
  'health guidance issued alongside warnings (who is at risk, what actions are advised); (4) the forecast ' +
  'horizon / lead time over which warnings are issued; and (5) the public warning channels used (websites, ' +
  'apps, SMS, broadcast, social media, etc.). Then add: (6) a clear comparison across the four systems (a ' +
  'structured comparison of definitions, thresholds, health guidance, horizons, and channels), and (7) any ' +
  'country-level or regional/state variations within each country (e.g., NWS Weather Forecast Office local ' +
  'criteria, Met Office regional differences, Météo-France vigilance levels and map, BoM state-by-state ' +
  'heatwave criteria). Every substantive claim must carry a source link; cite official agency pages ' +
  'wherever possible and prefer current official sources. Return the complete report itself in your reply, ' +
  'with inline source links and a final list of sources."}], "plan": "- Send one Gemini Deep Research ' +
  'step: full cited comparison of NOAA/NWS, UK Met Office, Météo-France, and BoM heat-warning systems ' +
  '(definitions, thresholds, health guidance, forecast horizons, channels, regional variations, ' +
  'sources).\\n- On reply: deliver the report as the final answer."}';
/** The head of the planner's last reply, which DeepSeek's cut-off ends 39 KB later, inside the answer's string. */
const RECORDED_FINISH_HEAD = '{"kind": "finish", "answer": "Comparative Analysis of National Heat Warning Systems: ' +
  'Methodologies, Thresholds, and Public Health Frameworks\\n\\nThe escalating frequency, duration, and intensity of ext';

/** The planner's first reply, read as the harness reads it. */
const recordedSend = () => parsePlannerDecision(RECORDED_SEND) as Extract<PlannerDecision, { kind: 'send' }>;

/**
 * What the briefs a planner had must tell it about a finish, wherever they say it, as the finish's owner acts on it:
 * the finish itself delivers the steps' replies, and the answer is the planner's summary beside them, so a reply is
 * never re-typed into it. A line that calls the answer the thing to deliver is a second copy that disagrees.
 * The delivery is said in a clause of its own: said in a clause about the files a step wrote ("... and the files its
 * step wrote, which the finish delivers"), it can be read as applying to those files alone, and a planner can then
 * re-type its report into its answer all the same.
 */
function assertBriefsSayWhatAFinishDelivers(...briefs: string[]): void {
  const lines = briefs.flatMap((text) => text.split('\n'));
  const says = (...words: RegExp[]) => lines.some((line) => words.every((word) => word.test(line)));
  const finishLines = lines.filter((line) => /\b(?:finish|answer)\b/i.test(line)).join('\n');
  assert.ok(says(/\bthe finish delivers\b[^;]*\blatest repl(?:y|ies)\b[^;]*\bwhole\b/i),
    'the briefs say, in a clause of its own, that a finish delivers each step\'s latest reply whole; what they say ' +
    `of a finish:\n${finishLines}`);
  assert.ok(says(/answer \(finish, optional\): a short delivery summary/i),
    `the briefs say the answer is the planner's summary beside the replies; what they say of a finish:\n${finishLines}`);
  assert.ok(!says(/\banswer to deliver\b/i),
    `no line of the briefs still calls the answer the thing to deliver; what they say of a finish:\n${finishLines}`);
}

test('a planner\'s briefs around a saved report say that a finish delivers the report whole and that its answer is ' +
  'the planner\'s summary beside it', () => {
  const first = renderFullBrief(firstInput(), SEED_MODEL_NOTES);
  assert.equal(first.text.slice(first.text.indexOf('\n\nTASK (') + 2), RECORDED_FIRST_AFTER_CONTRACT);
  assert.equal(sha256(RECORDED_SEND), '90c0a11ba1d63fe72e0cb9a6e9286c2c1c381f1dff7409355a9caa900446ff5c');
  const sent = recordedSend();
  assert.equal(sent.kind, 'send');
  assert.match(sent.plan ?? '', /On reply: deliver the report as the final answer/);
  assert.deepEqual(resolveSend(sent, firstInput(), []).actions.map(({ kind }) => kind), ['create_assignment']);

  const last = renderDelta(lastInput(), SEED_MODEL_NOTES, first.snapshot, { files: [REPORT], attached: true });
  // The brief is RECORDED_LAST but for its first line, which asks again for the object pretty-printed over many lines,
  // and its result line, which says the report is attached, where the recorded turn typed it below the brief.
  assert.equal(last.text, RECORDED_LAST.replace('one JSON object', 'one pretty-printed JSON object')
    .replace('code block.\n\n', 'code block.\n\nUse supplied inputs; delegate shell commands and file edits.\n\nDELIVERY\nBefore finish, judge from the steps\' replies, not your own reading, whether the requested deliverable is ready; a doubt a step can settle is a next step. If results are only parts of one deliverable, send a native worker to integrate them with all relevant inputs and the required output form (its path as save_as, or in its text for a mode that works in the folder), unless a result already meets the goal or the user asks for separate outputs. Finish once the deliverable is ready; report as limitations every doubt no step settled.\nDeliverables go in the task\'s working folder, the folder\'s top, as ordinary files; paths are from the workspace root. Only a mode that works in the folder writes a deliverable (named path, no save_as); other replies reach it by save_as or a finish naming them.\n\n')
    .replace('replied, below.', 'replied, attached.'));
  assert.deepEqual(last.headings, { [REPORT.artifactId]: `step-1's reply: ${REPORT.relativePath}` },
    'the report follows the brief whole, with its selectable path');
  assert.throws(() => parsePlannerDecision(RECORDED_FINISH_HEAD), PlannerDecisionError,
    'a finish that re-types a long deliverable is lost to the provider\'s cut-off');

  // What the planner knew of a finish is what the two briefs it had say, wherever they say it.
  assertBriefsSayWhatAFinishDelivers(first.text, last.text);
});
