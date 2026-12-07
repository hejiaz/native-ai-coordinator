import {
  AccountBinding, Artifact, Assignment, Instruction, Job, JobTemplate, NativeSession, Outcome, parse,
  SubscriptionAccount, SubscriptionResourceEvidence, Task, Usage, Workspace, Worktree,
} from '@native-ai/shared';
import { DispatchApproval, parseTurn, SessionInput } from './turns.ts';

export function validateCanonicalRecord(table: string, value: Record<string, unknown>): void {
  switch (table) {
    case 'workspaces': parse(Workspace, value, 'workspace'); break;
    case 'account_bindings': parse(AccountBinding, value, 'account binding'); break;
    case 'subscription_accounts': parse(SubscriptionAccount, value, 'subscription account'); break;
    case 'job_templates': parse(JobTemplate, value, 'job template'); break;
    case 'tasks': parse(Task, value, 'task'); break;
    case 'instructions': parse(Instruction, value, 'instruction'); break;
    case 'native_sessions': parse(NativeSession, value, 'session'); break;
    case 'assignments': parse(Assignment, value, 'assignment'); break;
    case 'attempts': parseTurn(value, 'attempt'); break;
    case 'artifacts': parse(Artifact, value, 'artifact'); break;
    case 'outcomes': parse(Outcome, value, 'outcome'); break;
    case 'approvals': parse(DispatchApproval, value, 'approval'); break;
    case 'usage_records': parse(Usage, value, 'usage'); break;
    case 'subscription_resources': parse(SubscriptionResourceEvidence, value, 'subscription resource'); break;
    case 'jobs': parse(Job, value, 'job'); break;
    case 'worktrees': parse(Worktree, value, 'worktree'); break;
    case 'session_inputs': parse(SessionInput, value, 'session input'); break;
    default: throw new Error(`persisted record validator is missing for ${table}`);
  }
}
