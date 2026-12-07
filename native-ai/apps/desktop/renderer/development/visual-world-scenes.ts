import type { ReadResults, TeamEvent } from '../../shared/contracts.ts';
import { fromNow } from './visual-team-fixture.ts';
import {
  at, type Product, sceneTask, type Scene, type Seat, seen, session, worldAttention,
} from './visual-world-fixture.ts';

// Each task the example world opens, as the scene its fixture draws. Development only.

const assignment = (id: string, objective: string, state: string, since: string) =>
  ({ id: `assignment:${id}`, objective, state, since });
const file = (artifactId: string, label: string, readiness: string, at: string | null, by?: Product,
  assignmentId?: string, userSupplied = false) => ({
  artifactId: `artifact:${artifactId}`, label, revisionHash: readiness === 'ready' ? `sha256:${artifactId}` : null,
  readiness, userSupplied, at, ...(by ? { by } : {}),
  ...(assignmentId ? { assignment: `assignment:${assignmentId}` } : {}),
});
const instruction = (id: string, time: string, text: string,
  delivery: Extract<ReadResults['task']['conversation'][number], { kind: 'user_instruction' }>['delivery'],
  sessionIds: string[] = [session('planner')], revision = 1) =>
  ({ kind: 'user_instruction' as const, id: `instruction:${id}`, timestamp: at(time), revision, text, delivery,
    sessionIds });
const outcome = (id: string, time: string, by: Product, finding: string, artifactIds: string[] = [],
  relevance: 'current' | 'late' | 'superseded' = 'current',
  extra: { failureClassification?: string; reportedStatus?: string } = {}) => ({
  kind: 'native_outcome' as const, id: `outcome:${id}`, timestamp: at(time), producer: seen(by),
  producerSessionId: session(by), attemptId: `attempt:${id}`, assignmentId: `assignment:${id}`,
  reportedStatus: extra.reportedStatus ?? 'completed', conciseFinding: finding, attribution: 'native_answer' as const,
  ...(extra.failureClassification ? { failureClassification: extra.failureClassification } : {}),
  artifactIds: artifactIds.map((artifactId) => `artifact:${artifactId}`), instructionRevision: 1, relevance,
});

const BRIEF_GOAL = 'Create a concise launch brief, pressure-test the positioning, and preserve dissent that matters.';
const DRAFTED = 'Drafted the brief from your notes. The strongest angle is control without complexity; evidence and '
  + 'open risks are captured at the end.';

function launchScene(fixture: string): Scene {
  const unknown = fixture === 'outcome-unknown';
  const seats: Seat[] = unknown ? [
    { product: 'research', activity: 'uncertain', lifecycle: { delivery: 'unknown', turn: 'unknown' },
      assignment: assignment('audience', 'Test the audience narrative against current evidence', 'running',
        at('09:27')) },
    { product: 'cowork', activity: 'done',
      assignment: assignment('draft', 'Draft the launch brief from the notes', 'completed', at('09:21')) },
  ] : [
    { product: 'cowork', activity: 'working', totals: { total: 2, active: 1, completed: 1 },
      earlier: [{ id: 'assignment:draft', objective: 'Draft the launch brief from the notes',
        since: at('09:21'), done: at('09:26') }],
      assignment: assignment('revise', 'Tighten the brief around the strongest claim', 'running',
        at('09:27')) },
    { product: 'codex', activity: 'working', turnStartedAt: fromNow(-6),
      assignment: assignment('review', 'Review the brief revision against the acceptance criteria', 'running',
        at('09:24')) },
    { product: 'research', activity: 'working',
      assignment: assignment('audience', 'Test the audience narrative against current evidence', 'running',
        at('09:27')) },
  ];
  const scene: Scene = {
    taskId: 'task:launch', status: unknown ? 'paused' : 'active', phase: unknown ? 'paused' : 'working',
    headline: unknown ? 'One delivery is uncertain and will not be retried automatically.'
      : 'Codex is reviewing an older brief revision.',
    planner: unknown ? 'idle' : 'planning',
    ...unknown ? {} : { plannerSince: at('09:28') }, seats,
    waiting: [{ assignmentId: 'assignment:positioning', objective: 'Develop positioning alternatives',
       since: at('09:27') }],
    outputs: [
      file('notes', 'notes/launch-notes.md', 'ready', null, undefined, undefined, true),
      file('brief', 'working/launch-brief.md', 'ready', at('09:26'), 'cowork', 'draft'),
      ...(unknown ? [] : [file('audience', 'working/audience-evidence.md', 'writing', at('09:27'), 'research',
        'audience')]),
    ],
    handoffs: [
      { artifactId: 'artifact:notes', label: 'notes/launch-notes.md', revisionHash: 'sha256:notes', to: 'cowork',
        toAssignmentId: 'assignment:draft', purpose: 'execute', state: 'current', at: at('09:21') },
      { artifactId: 'artifact:brief', label: 'working/launch-brief.md', revisionHash: 'sha256:brief', from: 'cowork',
        to: 'research', toAssignmentId: 'assignment:audience', purpose: 'verify', state: 'current', at: at('09:27') },
      ...(unknown ? [] : [{ artifactId: 'artifact:brief', label: 'working/launch-brief.md',
        revisionHash: 'sha256:brief-v1', from: 'cowork' as const, to: 'codex' as const,
        toAssignmentId: 'assignment:review', purpose: 'review', state: 'stale' as const, at: at('09:24'),
        newerRecordedAt: at('09:26') }]),
    ],
    conversation: [
      instruction('brief', '09:20', BRIEF_GOAL, 'used_for_routing'),
      outcome('draft', '09:26', 'cowork', DRAFTED, ['brief']),
      ...(unknown ? [instruction('cite', '09:30', 'Ask Gemini to cite a source for each audience claim.',
        'future_routing', [], 2)] : []),
    ],
    decision: { kind: 'send' },
  };
  if (fixture !== 'long-timeline') return scene;
  // Only the newest window of a long run is kept, and the read says so.
  const events: TeamEvent[] = Array.from({ length: 200 }, (_, index) => ({
    at: new Date(Date.parse(at('07:00')) + index * 45_000).toISOString(),
    kind: index % 4 === 3 ? 'finished' as const : 'assigned' as const,
    sessionId: session((['cowork', 'codex', 'research'] as const)[index % 3]!),
    assignmentId: `assignment:round-${Math.floor(index / 4)}`,
    summary: `Round ${Math.floor(index / 4) + 1} of the brief`,
  }));
  return { ...scene, events, timelineTruncated: true };
}

function emailsScene(): Scene {
  return {
    taskId: 'task:emails', status: 'active', phase: 'working', headline: '4 active assignments.',
    budget: { remaining: 2, limit: 12 }, planner: 'idle',
    seats: [
      { product: 'cowork', activity: 'working', assignment: assignment('subjects',
        'Rework the German subject lines to fit 50 characters', 'running', at('10:06')) },
      { product: 'codex', activity: 'working', assignment: assignment('templates',
        'Build the three email templates from the approved copy', 'running', at('10:02')) },
      { product: 'claudeCode', activity: 'working', assignment: assignment('tests',
        'Run the template tests in all three languages', 'running', at('10:04')) },
      { product: 'research', activity: 'working', assignment: assignment('tone',
        'Compare Japanese onboarding emails from five local apps', 'running', at('10:03')) },
      { product: 'deepseek', activity: 'done', assignment: assignment('subject-lines',
        'Write twelve subject lines per language', 'completed', at('09:58')) },
      { product: 'gemini', activity: 'done', assignment: assignment('glossary',
        'Collect the product glossary in each language', 'completed', at('09:55')) },
      { product: 'kimi', activity: 'idle' },
      { product: 'claudeResearch', activity: 'closed', assignment: assignment('audit',
        'Audit last year\'s onboarding emails', 'completed', at('09:40')) },
    ],
    waiting: [
      { assignmentId: 'assignment:japanese', objective: 'Translate the welcome email into Japanese',
        since: at('10:09') },
      { assignmentId: 'assignment:review-ja', objective: 'Review the Japanese welcome email',
        since: at('10:09') },
    ],
    outputs: [
      file('voice', 'brand-voice.md', 'ready', null, undefined, undefined, true),
      file('copy', 'welcome-copy.md', 'ready', at('10:01'), 'cowork'),
      file('templates', 'email-templates.html', 'writing', at('10:10'), 'codex', 'templates'),
      file('tone-ja', 'tone-ja.md', 'writing', at('10:03'), 'research', 'tone'),
      file('subject-lines', 'subject-lines.md', 'ready', at('10:08'), 'deepseek', 'subject-lines'),
    ],
    handoffs: [
      { artifactId: 'artifact:voice', label: 'brand-voice.md', revisionHash: 'sha256:voice', to: 'cowork',
        toAssignmentId: 'assignment:subjects', purpose: 'repair', state: 'current', at: at('10:06') },
      { artifactId: 'artifact:copy', label: 'welcome-copy.md', revisionHash: 'sha256:copy', from: 'cowork',
        to: 'codex', toAssignmentId: 'assignment:templates', purpose: 'execute', state: 'current', at: at('10:10') },
    ],
    conversation: [
      instruction('emails', '09:50', 'Ship the onboarding emails in English, German and Japanese.', 'used_for_routing'),
      instruction('subjects', '10:05', 'Keep the German subject lines under 50 characters; the mail client cuts them.',
        'queued_for_native_turn', [session('cowork')], 2),
      outcome('subjects', '10:08', 'deepseek', 'Twelve subject lines per language, ranked by clarity. Two German lines '
        + 'run past 50 characters and are marked.', ['subject-lines']),
    ],
    decision: { kind: 'send' },
  };
}

const SIGNUP_SEATS = (failed: boolean): Seat[] => [
  { product: 'codex', activity: 'failed', lifecycle: { turn: 'failed' },
    assignment: assignment('validation', 'Add inline validation to the email and password fields',
      'failed', at('10:30')) },
  { product: 'cowork', activity: 'working', assignment: assignment('copy-review',
    'Review the error messages for tone and length', 'running', failed ? at('10:41') : at('10:43')) },
  { product: 'claudeCode', activity: 'done', assignment: assignment('signup-tests', 'Write tests for the signup form', 'completed', at('10:25')) },
];

function signupScene(fixture: string): Scene {
  const dispatch = fixture === 'dispatch';
  return {
    taskId: 'task:signup', status: 'active', phase: dispatch ? 'waiting' : 'planning',
    headline: dispatch ? 'The planner asks before sending a step to Codex.' : 'Codex\'s step failed; the planner is '
      + 'choosing the next one.',
    planner: dispatch ? 'idle' : 'planning', seats: SIGNUP_SEATS(!dispatch),
    outputs: [
      file('spec', 'signup-spec.md', 'ready', null, undefined, undefined, true),
      file('error-copy', 'error-copy.md', 'writing', at('10:43'), 'cowork', 'copy-review'),
      file('signup-tests', 'signup-form.test.ts', 'ready', at('10:38'), 'claudeCode', 'signup-tests'),
    ],
    handoffs: [{ artifactId: 'artifact:spec', label: 'signup-spec.md', revisionHash: 'sha256:spec', to: 'cowork',
      toAssignmentId: 'assignment:copy-review', purpose: 'review', state: 'current', at: at('10:43') }],
    conversation: [
      instruction('signup', '10:20', 'Validate the email and password fields inline, and keep the error copy short.',
        'used_for_routing'),
      outcome('validation', '10:34', 'codex', 'The turn ended before any change was made.', [], 'current', {
        reportedStatus: 'blocked', failureClassification: 'native_client_closed',
      }),
      outcome('signup-tests', '10:38', 'claudeCode', 'Tests cover empty, malformed and duplicate emails and weak '
        + 'passwords. Three of nine fail until validation lands.', ['signup-tests']),
    ],
    ...(dispatch ? { decision: { kind: 'send' } } : {}),
  };
}

function notesScene(fixture: string): Scene {
  const stopped = fixture === 'stopped';
  const pending = { cancellation: stopped ? 'acknowledged' : 'requested' };
  return {
    taskId: 'task:notes', status: 'stopped', phase: stopped ? 'stopped' : 'stopping',
    // Stopped at 11:05, cancelling the step queued to check each app's offline mode.
    stop: { at: at('11:05'), queuedStepsCancelled: 1 },
    headline: stopped ? 'Stopped. Files made so far are kept.' : 'Native cancellation is still pending.',
    planner: 'stopped',
    seats: [
      { product: 'research', activity: stopped ? 'stopped' : 'stopping', lifecycle: pending, assignment: assignment(
        'pricing', 'Collect the pricing pages of the five apps', stopped ? 'cancelled' : 'running',
        at('10:50')) },
      { product: 'deepseek', activity: stopped ? 'stopped' : 'stopping', lifecycle: pending, assignment: assignment(
        'table', 'Draft the comparison table from the collected pages', stopped ? 'cancelled' : 'running',
        at('10:55')) },
      { product: 'claudeResearch', activity: 'stopped', lifecycle: { cancellation: 'already_terminal' },
        assignment: assignment('sync', 'Summarise sync features from each app\'s docs', 'completed',
          at('10:51')) },
    ],
    outputs: [
      file('apps', 'apps.md', 'ready', null, undefined, undefined, true),
      // Part of the pages was saved at 11:02, the turn's last update before the stop; a stopped turn leaves it so.
      file('pricing-pages', 'pricing-pages.md', 'writing', at('11:02'), 'research', 'pricing'),
      file('sync-notes', 'sync-notes.md', 'ready', at('10:58'), 'claudeResearch', 'sync'),
    ],
    handoffs: [
      { artifactId: 'artifact:apps', label: 'apps.md', revisionHash: 'sha256:apps', to: 'research',
        toAssignmentId: 'assignment:pricing', purpose: 'explore', state: 'current', at: at('10:50') },
      { artifactId: 'artifact:apps', label: 'apps.md', revisionHash: 'sha256:apps', to: 'claudeResearch',
        toAssignmentId: 'assignment:sync', purpose: 'explore', state: 'current', at: at('10:51') },
    ],
    conversation: [
      instruction('notes', '10:48', 'Compare the top five note apps on pricing and sync.', 'used_for_routing'),
      outcome('sync', '10:58', 'claudeResearch', 'All five sync across devices; two need a paid plan for more than two '
        + 'devices, and one has no offline mode.', ['sync-notes']),
    ],
    decision: { kind: 'send' },
  };
}

function narrativeScene(): Scene {
  return {
    taskId: 'task:narrative', status: 'paused', phase: 'paused',
    headline: 'Task is paused: the planner has a question', planner: 'idle',
    seats: [
      { product: 'cowork', activity: 'done', assignment: assignment('narrative-a',
        'Argue for "control without complexity"', 'completed', at('09:50')) },
      { product: 'research', activity: 'done', assignment: assignment('audience-check',
        'Test each narrative against the audience evidence', 'completed', at('09:55')) },
      { product: 'claudeResearch', activity: 'done', assignment: assignment('narrative-b',
        'Argue for "one place for every draft"', 'completed', at('09:52')) },
    ],
    outputs: [
      file('narrative-a', 'narrative-a.md', 'ready', at('10:01'), 'cowork', 'narrative-a'),
      file('audience-check', 'audience-check.md', 'ready', at('10:12'), 'research', 'audience-check'),
      file('narrative-b', 'narrative-b.md', 'ready', at('10:03'), 'claudeResearch', 'narrative-b'),
    ],
    conversation: [
      instruction('narrative', '09:45', 'Choose the launch narrative: precise and memorable.', 'used_for_routing'),
      outcome('audience-check', '10:12', 'research', 'Narrative A tests better with small studios; neither is '
        + 'supported yet for in-house teams.', ['audience-check']),
    ],
    decision: { kind: 'ask' },
  };
}

function webinarScene(): Scene {
  return {
    taskId: 'task:webinar', status: 'paused', phase: 'paused',
    headline: 'Task is paused: the planner asked a question', planner: 'idle',
    seats: [
      { product: 'research', activity: 'done', assignment: assignment('audiences',
        'Find which audiences attend design-tool webinars', 'completed', at('09:40')) },
      { product: 'cowork', activity: 'done', assignment: assignment('outlines',
        'Draft two outline options, one per audience', 'completed', at('09:52')) },
    ],
    waiting: [{ assignmentId: 'assignment:script', objective: 'Write the webinar script',
      since: at('10:06') }],
    outputs: [
      file('audience-findings', 'audience-findings.md', 'ready', at('09:50'), 'research', 'audiences'),
      file('outline-options', 'outline-options.md', 'ready', at('10:01'), 'cowork', 'outlines'),
    ],
    conversation: [
      instruction('webinar', '09:35', 'Plan a 30-minute launch webinar.', 'used_for_routing'),
      { kind: 'side_question', id: 'input:sources', timestamp: at('09:58'), sessionId: session('research'),
        producer: seen('research'), question: 'Which sources did you use for the audience numbers?', state: 'answered',
        answer: 'Two industry surveys from this year and the attendee lists of four public webinars.' },
      outcome('outlines', '10:01', 'cowork', 'Two outlines: one for small studios, one for in-house design teams.',
        ['outline-options']),
      { kind: 'question', id: 'event:question', timestamp: at('10:06'),
        question: 'Should the webinar target small studios or in-house design teams? The evidence supports both, and '
          + 'the script differs.' },
    ],
    decision: { kind: 'ask' },
  };
}

/** A finished task: the FAQ the planner finished, or the deck its owner stopped once its one seat's step failed. */
function finishedScene(fixture: string): Scene {
  const failed = fixture === 'task-failed';
  return {
    taskId: failed ? 'task:deck' : 'task:faq', status: failed ? 'stopped' : 'completed',
    phase: failed ? 'stopped' : 'completed',
    ...failed ? { stop: { at: at('09:25'), queuedStepsCancelled: 0 } } : {},
    headline: failed ? 'Stopped. Files made so far are kept.' : 'Task completion is recorded.',
    planner: failed ? 'stopped' : 'idle',
    seats: [
      { product: 'cowork', activity: failed ? 'failed' : 'done', assignment: assignment('faq',
        failed ? 'Draft the ten slides' : 'Rewrite the pricing FAQ in plain words',
        failed ? 'failed' : 'completed', at('09:10')) },
      { product: 'deepseek', activity: 'done', assignment: assignment('faq-check', 'Check every answer against the '
        + 'pricing page', 'completed', at('09:14')) },
    ],
    outputs: [file('faq', failed ? 'deck-outline.md' : 'pricing-faq.md', 'ready', at('09:18'), 'cowork', 'faq')],
    conversation: failed ? [
      instruction('deck', '09:05', 'Turn the brief into a ten-slide update.', 'used_for_routing'),
      outcome('deck', '09:20', 'cowork', 'The slide tool refused the upload.', [], 'current', {
        reportedStatus: 'blocked', failureClassification: 'native_refused' }),
    ] : [
      instruction('faq', '09:05', 'Rewrite the pricing page FAQ in plain words.', 'used_for_routing'),
      outcome('faq-old', '09:12', 'deepseek', 'Answers for the old plan names.', [], 'superseded'),
      instruction('faq-names', '09:13', 'Use the new plan names: Solo, Studio and Team.', 'used_for_routing',
        [session('planner')], 2),
      outcome('faq', '09:18', 'cowork', 'Twelve answers in plain words, each linked to the pricing page.', ['faq']),
      { kind: 'completion', id: 'event:finished', timestamp: at('09:20'),
        summary: 'The FAQ is rewritten with the new plan names.',
        replies: [{ outcomeId: 'outcome:faq', producer: seen('cowork'), producerSessionId: session('cowork'),
          finding: 'Twelve answers in plain words, each linked to the pricing page.' }],
        files: ['artifact:faq'], artifactIds: [], limitations: [] },
      outcome('faq-late', '09:24', 'deepseek', 'Two answers could be shorter.', [], 'late'),
    ],
    decision: { kind: failed ? 'send' : 'finish' },
  };
}

export function worldTask(fixture: string): ReadResults['task'] {
  const scene = fixture === 'many-seats' ? emailsScene()
    : fixture === 'failed' || fixture === 'dispatch' ? signupScene(fixture)
    : fixture === 'stopping' || fixture === 'stopped' ? notesScene(fixture)
    : fixture === 'discussion' ? narrativeScene()
    : fixture === 'planner-question' ? webinarScene()
    : fixture === 'finished' || fixture === 'task-failed' ? finishedScene(fixture)
    : launchScene(fixture);
  return sceneTask(scene, worldAttention(fixture, scene.taskId));
}
