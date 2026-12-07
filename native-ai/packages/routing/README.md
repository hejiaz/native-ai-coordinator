# @native-ai/routing

Automatic next-action reasoning. A subscription-backed native session — the **router** —
proposes the next step toward the goal; **deterministic guards** validate it before
anything is dispatched. The router proposes, ordinary code disposes.

## Vocabulary

`PlannerDecision` is one of `send · ask · wait · finish`, with at most six fields: `kind`, `steps`, `question`,
`answer`, `files`, `plan`. A `send` carries steps `{ to, instruction, inputs?, save_as? }`: `to` is an option by the name the brief gives it, or a
session that can take another turn; `inputs` names files, earlier steps, or `#n` for an earlier step of the same send.
The harness, not the planner, resolves each step into an `ExecutableAction` (`create_assignment · continue_session`),
waits while work is under way, and sends a step that takes `#n` once that step's output is ready.

## Flow

```ts
import { parsePlannerDecision, renderDelta, renderFullBrief, resolveSend, validateFrontier } from '@native-ai/routing';

// The coordinator owns the subscription-backed native session; this package stays provider-free.
// Later turns in the same planner conversation send only what changed since the snapshot it last saw.
const { text, snapshot } = previousSnapshot
  ? renderDelta(input, modelNotes, previousSnapshot)
  : renderFullBrief(input, modelNotes);
const reply = await submitToPlannerAndReadReply(text); // keep `snapshot` for the next turn
const decision = parsePlannerDecision(reply); // throws PlannerDecisionError, whose message the next brief carries
if (decision.kind === 'send') {
  // throws PlannerDecisionError for an option or session the brief does not offer, or an input that is no ready file
  const { actionIds, actions } = resolveSend(decision, input, issuedStepIds); // the steps it can send now
  const validation = validateFrontier(actions, input);
  if (validation.ok) await coordinator.claimAndExecute(actions);
  else record(validation.reason); // missing operation, required input left out
}
```

An accepted step is not itself permission to perform a side effect. The coordinator must atomically claim it and
prepare a dispatch against current revisions before execution.

`renderFullBrief()` / `renderDelta()` emit IDs, references, and metadata only — no artifact bodies — and return
`{ text, snapshot }` so a later turn receives only what changed. `resolveSend()` takes only what the brief offers: a
step sent to an **ineligible exact target** or an **unknown session**, or naming an **unsupplied/non-ready artifact**,
is refused — the model cannot route around the grants by naming an id, and it cannot expand permissions. The guards
then refuse a step whose target lacks an operation it needs or that leaves out an input the task requires, and
`offeredTarget()` refuses a planned step whose option or session is no longer offered when it acts.

This is **transport**, not judgment: it proves routing input/output, not that a model always
diagnoses the right next step. Depends only on `@native-ai/shared`.
