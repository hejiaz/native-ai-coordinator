import { isRecord, jsonObjectLines } from '@native-ai/shared';
import type { CliAgentConfig } from './cli-configs.ts';
import { readAgyAccount, AGY_SUBSCRIPTION_SETTINGS } from './antigravity-account.ts';
export { classifyAgyAccount } from './antigravity-account.ts';


function result(output: string): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  const reader = jsonObjectLines((event) => {
    if (event.event === 'result' && isRecord(event.result)) found = event.result;
  });
  reader.write(output);
  reader.end();
  return found;
}

export function agyConfig(bin: string, opts: { model?: string; effort?: string } = {}): CliAgentConfig {
  const args = (kind: string, root?: string) => [
    '--mode', kind === 'router' ? 'plan' : 'auto', '--settings', JSON.stringify(AGY_SUBSCRIPTION_SETTINGS),
    '--output-format', 'stream-json',
    ...opts.model ? ['--model', opts.model] : [], ...opts.effort ? ['--effort', opts.effort] : [],
    ...root ? ['--add-dir', root] : [],
  ];
  return {
    providerName: 'google', nativeModeId: 'coding_agent', bin, versionArgs: ['--version'],
    accountProbe: { read: readAgyAccount },
    makeCreateArgv: (prompt, kind, root, options = []) => [...args(kind, root), ...options, '-p', prompt],
    makeResumeArgv: (sid, prompt, kind, root, options = []) =>
      ['--conversation', sid, ...args(kind, root), ...options, '-p', prompt],
    interactiveResumeArgv: (sid) => ['--conversation', sid],
    replySchema: { flag: '--json-schema', via: 'argument' },
    watchTurn: () => {
      let initialized = false;
      return (event) => {
        if (event.event === 'init') {
          if (!isRecord(event.init) || event.init.permission_mode !== 'request-review') {
            return 'Antigravity did not report native request-review permissions';
          }
          initialized = true;
        }
        return initialized ? null : 'Antigravity acted before reporting native permissions';
      };
    },
    parseSessionId: (output) => {
      const id = result(output)?.conversation_id;
      return typeof id === 'string' && id.trim() ? id : null;
    },
    parseReply: (output) => {
      const final = result(output);
      if (isRecord(final?.structured_output)) return JSON.stringify(final.structured_output);
      return typeof final?.response === 'string' ? final.response : null;
    },
    parseTerminal: (output, code) => {
      if (code !== 0) return 'failed';
      const final = result(output);
      if (['ERROR', 'FAILED', 'CANCELED', 'INTERRUPTED', 'INVALID'].includes(String(final?.status))) return 'failed';
      return final?.status === 'SUCCESS' && typeof final.conversation_id === 'string' && final.conversation_id.trim()
        ? 'completed' : 'unknown';
    },
    parseFailure: (output) => {
      const final = result(output);
      return final?.status !== 'SUCCESS' && typeof final?.response === 'string' ? final.response : null;
    },
    parsePermissionDenials: agyDenials,
    authGate: /not signed in|please (?:sign|log) in|authentication failed|oauth.*expired/i,
    forbiddenInheritedBillingEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH',
      'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI', 'CLOUDSDK_AUTH_ACCESS_TOKEN'],
    modelSelection: true, effortSelection: true, resumeSelection: true,
  };
}

/** Only the native tool's error owns its permission decision; reply/prompt text is never inspected. */
function agyDenials(output: string): string | null {
  const denied: string[] = [];
  const reader = jsonObjectLines((event) => {
    const step = event.event === 'step_update' && isRecord(event.step_update) ? event.step_update : null;
    const tool = step?.step_type === 'tool' && isRecord(step.tool_info) ? step.tool_info : null;
    const error = tool && isRecord(tool.error) ? tool.error : null;
    if (step?.state === 'ERROR' && error?.type === 'TOOL_ERROR' && typeof error.message === 'string' &&
        /permission check failed.*user denied permission/s.test(error.message)) {
      denied.push(typeof tool?.name === 'string' ? tool.name : 'an action');
    }
  });
  reader.write(output);
  reader.end();
  return denied.length ? `Antigravity denied native permission for ${[...new Set(denied)].join(', ')}` : null;
}
