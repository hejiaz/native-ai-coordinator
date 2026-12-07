import React, { useRef, useState } from 'react';
import { taskPlanningPreferencesFromPolicy } from '@native-ai/policy/policy';
import { AGENT_FOLDER_ROOT } from '@native-ai/shared/browser';

import type { ViewProps } from '../../controller.ts';
import { Fold } from '../../components/fold.tsx';
import { draftKey, useDraft, useDraftChoices } from '../../drafts.ts';
import { Glyph } from '../../icons.tsx';
import { chosenPlanner, PLANNER_UNAVAILABLE } from '../../planning-controls.tsx';
import { noPlannerWords, plannerIdentities, plannerKey, workspaceTargets } from '../../policy-view-model.ts';
import { targetLabel } from '../../target-display.ts';
import { Status } from '../../view-primitives.tsx';
import { emptyTaskConstraintDraft, offeredPins, taskConstraintsFromDraft } from '../../task-constraints-model.ts';
import { readPolicy } from './conversation-model.ts';
import { PlanDialog, type NewTaskDraft } from './plan-dialog.tsx';

/** What the owner chose for a new task: the plan as used from the Plan dialog, the pins and the agent folder. */
type NewTaskChoices = NewTaskDraft & { agentFolder: string };

/**
 * A task to start in the open folder: its goal, the files the team starts from and where Claude Code and Codex start
 * folded, and who plans it in one line. Everything else is in the Plan dialog; nothing starts without a goal. An
 * unstarted goal and the choices made for it are kept for the folder while you are elsewhere; what was never chosen
 * follows the policy.
 */
export function NewTask({ app, state }: ViewProps): React.JSX.Element {
  const workspace = state.bootstrap?.workspaceId;
  const key = draftKey(workspace, 'new');
  const goal = useDraft(key);
  const { chosen: choices, choose, sent } = useDraftChoices<NewTaskChoices>(key);
  const draft: NewTaskDraft = {
    planning: choices.planning ?? taskPlanningPreferencesFromPolicy(readPolicy(state.policyDraft)),
    constraints: choices.constraints ?? emptyTaskConstraintDraft(),
  };
  const [planning, setPlanning] = useState(false);
  const agentFolder = choices.agentFolder ?? AGENT_FOLDER_ROOT;
  const below = agentFolder !== AGENT_FOLDER_ROOT;
  const opener = useRef<HTMLElement | null>(null);
  const disabled = state.busy || !workspace;
  const targets = workspaceTargets(state);
  const identities = targets.map(({ identity }) => identity);
  const files = (state.files?.artifacts ?? []).filter(({ readiness }) => readiness === 'ready');
  const chosen = draft.constraints.requiredArtifactIds;
  const planners = plannerIdentities(state);
  const preferences = !draft.planning.planner && planners.length === 1
    ? { ...draft.planning, planner: plannerKey({ identity: planners[0]! }) } : draft.planning;
  const planner = chosenPlanner(preferences, planners);
  const plan = (event: React.MouseEvent<HTMLElement>) => {
    opener.current = event.currentTarget;
    setPlanning(true);
  };
  const toggle = (artifactId: string) => choose({ constraints: { ...draft.constraints,
    requiredArtifactIds: chosen.includes(artifactId) ? chosen.filter((id) => id !== artifactId)
      : [...chosen, artifactId] } });
  const start = () => {
    const text = goal.text;
    void app.createTask(text, agentFolder, taskConstraintsFromDraft(offeredPins(identities, draft.constraints).draft),
      preferences).then(() => {
      goal.sent(text);
      sent(choices);
    }, () => {});
  };
  const chooseFolder = () => void app.chooseAgentFolder().then((folder) => {
    if (folder) choose({ agentFolder: folder });
  }, () => {});
  return <div className="page-scroll"><div className="page new-task">
    <h1 className="page-title">New task</h1>
    <p className="lede">What should the team accomplish?</p>
    <textarea aria-label="Goal" className="goal" disabled={!workspace}
      onChange={(event) => goal.edit(event.target.value)} placeholder="Describe the goal…" rows={4}
      value={goal.text} />
    <div className="new-task-row">
      <Fold label="Files for the team" summary={chosen.length ? `${chosen.length} chosen` : undefined}>
        {files.length ? <div className="check-list">{files.map(({ artifactId, relativePath }) => <label
          key={artifactId}><input checked={chosen.includes(artifactId)} disabled={disabled}
          onChange={() => toggle(artifactId)} type="checkbox" />{relativePath}</label>)}</div>
          : <p className="muted">No file in this folder is ready yet.</p>}
      </Fold>
      <Fold label="Where Claude Code and Codex start" summary={below ? `${agentFolder}/` : undefined}>
        <p className="muted">{below ? `${agentFolder}/ in the workspace folder.` : 'The workspace folder itself.'}</p>
        <button className="link-button accent" disabled={disabled} onClick={chooseFolder} type="button">
          <Glyph name="folder" small />Choose a subfolder…</button>
        {below && <button className="link-button" disabled={disabled}
          onClick={() => choose({ agentFolder: AGENT_FOLDER_ROOT })} type="button">Use the workspace folder</button>}
      </Fold>
      <button className="link-button accent" disabled={!workspace} onClick={plan} type="button">Plan…</button>
    </div>
    <div className="new-task-foot">
      <p className="planner-line">Planner: {planner ? targetLabel(planner) : <Status mark="question"
        text={preferences.planner ? PLANNER_UNAVAILABLE : planners.length ? 'None chosen' : noPlannerWords(state, targets)}
        tone="attention" />}{' '}
        <button className="link-button accent"
        disabled={!workspace} onClick={plan} type="button">Change</button></p>
      {!workspace && <span className="muted">Choose a folder first.<button className="link-button accent"
        disabled={state.busy} onClick={() => void app.chooseWorkspace().catch(() => {})} type="button">
        <Glyph name="folder" small />Choose a folder…</button></span>}
      <button className="primary large" disabled={disabled || !goal.text.trim()} onClick={start} type="button">
        Start task</button>
    </div>
    {planning && <PlanDialog app={app} draft={{ ...draft, planning: preferences }} onClose={() => setPlanning(false)}
      onUse={choose} opener={opener} state={state} />}
  </div></div>;
}
