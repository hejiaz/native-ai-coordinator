// A catalog the size of a real one: seven providers whose modes offer about 91 targets (49 models) per account, with
// the model notes and target facts routing reads. Every account offers the same models, as one owner's do.

import {
  accountSurfaceId, bindingIdOf, catalogTargetId, MODE_KINDS, type ModelNote, type ModelNotes, type NativeOperation,
  type ResolvedTarget,
} from '@native-ai/shared';

import type { TargetDecisionContext } from '../src/index.ts';

/** Per provider and mode, each model and the efforts it offers; none means the provider's default effort. */
export const REAL_SIZE_PROVIDERS: Record<string, Record<string, Record<string, string[]>>> = {
  openai: {
    chat: { provider_default: [], 'gpt-5.6': ['low', 'medium', 'high', 'xhigh'], 'gpt-5.5': ['low', 'medium', 'high'],
      'gpt-5.6-mini': [] },
    work: { provider_default: [], 'gpt-5.6': ['low', 'medium', 'high'] },
    coding_agent: { 'gpt-5.6-codex': ['low', 'medium', 'high', 'xhigh', 'max'], 'gpt-5.6-mini': [] },
  },
  anthropic: {
    cowork: { provider_default: [], 'claude-opus-5-5': ['low', 'high'], 'claude-sonnet-5': [] },
    research: { provider_default: [], 'claude-opus-5-5': [] },
    coding_agent: { 'claude-opus-5-5': ['low', 'medium', 'high', 'max'], 'claude-sonnet-5': ['low', 'medium', 'high'],
      'claude-haiku-4-5': [] },
  },
  google: {
    chat: { provider_default: [], 'gemini-3-pro': ['low', 'medium', 'high'], 'gemini-3-ultra': ['low', 'high'],
      'gemini-3-flash': [] },
    deep_research: { provider_default: [] },
    spark: { provider_default: [] },
    coding_agent: { 'gemini-3-pro': ['low', 'medium', 'high'], 'gemini-3-flash': ['low', 'high'] },
  },
  xai: {
    chat: { provider_default: [], 'grok-5': ['low', 'medium', 'high'], 'grok-5-fast': [], 'grok-5-heavy': [] },
    build: { provider_default: [], 'grok-5-code': ['low', 'medium', 'high'] },
  },
  moonshot: {
    chat: { provider_default: [], 'kimi-k3': ['low', 'high'], 'kimi-k3-thinking': ['low', 'medium', 'high'] },
    coding_agent: { 'kimi-k3-code': ['low', 'medium', 'high'] },
    work: { provider_default: [], 'kimi-k3': [], 'kimi-k3-thinking': ['low', 'high'] },
  },
  zhipu: {
    chat: { provider_default: [], 'glm-5': ['low', 'high'], 'glm-5-air': ['low', 'high'] },
    agent: { provider_default: [], 'glm-5': ['low', 'medium', 'high'], 'glm-5-air': ['low', 'high'] },
  },
  deepseek: {
    chat: { provider_default: [], 'deepseek-v4': ['low', 'high'], 'deepseek-v4-think': ['low', 'medium', 'high'] },
    search: { provider_default: [], 'deepseek-v4': [], 'deepseek-v4-think': ['low', 'high'] },
  },
};

const WORKER_OPERATIONS: NativeOperation[] = ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect'];
const KNOWN_USAGE: TargetDecisionContext['allowance'] =
  { state: 'fresh', remainingPercent: 60, binding: { windowId: 'five-hour', kind: '5h', resetsAt: null } };
const AT = '2026-10-01T00:00:00.000Z';

export interface RealSizeCatalog {
  eligible: ResolvedTarget[];
  operationSupportByTarget: Record<string, NativeOperation[]>;
  /** The first account's usage is known; every other account's is unknown. */
  targetContextById: Record<string, TargetDecisionContext>;
  /** A note on every kind of mode, vendor and model, each of its two facts `factLength` characters long. */
  notes: ModelNotes;
}

export function realSizeCatalog(accounts: number, factLength = 120): RealSizeCatalog {
  const eligible: ResolvedTarget[] = [];
  const operationSupportByTarget: Record<string, NativeOperation[]> = {};
  const targetContextById: Record<string, TargetDecisionContext> = {};
  for (let account = 1; account <= accounts; account++) {
    for (const [providerId, modes] of Object.entries(REAL_SIZE_PROVIDERS)) {
      const accountBindingId = bindingIdOf({
        method: 'browser', providerId, browserProfileId: `Profile ${account}`, accountId: `owner${account}@example.com`,
      });
      for (const [nativeModeId, models] of Object.entries(modes)) {
        const operations = nativeModeId === 'coding_agent'
          ? [...WORKER_OPERATIONS, 'workspace_read' as const, 'workspace_write' as const] : WORKER_OPERATIONS;
        for (const [modelId, efforts] of Object.entries(models)) {
          const surfaceId = accountSurfaceId(accountBindingId, `${nativeModeId}/${modelId}`);
          for (const effortId of efforts.length ? efforts : ['provider_default']) {
            const targetId = catalogTargetId(surfaceId, effortId);
            const key = { providerId, accountBindingId, nativeModeId, modelId, effortId };
            eligible.push({ targetId, surfaceId, key });
            operationSupportByTarget[targetId] = operations;
            targetContextById[targetId] = {
              reachesWorkspace: nativeModeId === 'coding_agent', maturity: 'preview',
              allowance: account === 1 ? KNOWN_USAGE : 'unknown',
            };
          }
        }
      }
    }
  }
  return { eligible, operationSupportByTarget, targetContextById, notes: notesFor(factLength) };
}

function notesFor(factLength: number): ModelNotes {
  const fact = (subject: string, kind: string) => `${subject} ${kind}: `.padEnd(factLength, 'detail ').slice(0, factLength);
  const state = { updatedAt: AT, locked: false, origin: 'seed' as const };
  const facts = (name: string) => ({ strengths: fact(name, 'strengths'), weaknesses: fact(name, 'weaknesses') });
  const models: ModelNote[] = [];
  for (const [providerId, modes] of Object.entries(REAL_SIZE_PROVIDERS)) {
    const efforts = new Map<string, string[]>();
    for (const offered of Object.values(modes)) {
      for (const [modelId, levels] of Object.entries(offered)) {
        if (modelId !== 'provider_default' && (efforts.get(modelId)?.length ?? -1) < levels.length) {
          efforts.set(modelId, levels);
        }
      }
    }
    for (const [modelId, levels] of efforts) {
      models.push({ providerId, modelId, ...levels.length ? { efforts: levels } : {}, ...facts(modelId), ...state });
    }
  }
  return {
    version: 3, plannerInstructions: 'Prefer the browser chats for research.', plans: {},
    modes: MODE_KINDS.map((modeKind) => ({ modeKind, ...facts(modeKind), ...state })),
    vendors: Object.keys(REAL_SIZE_PROVIDERS).map((providerId) => ({ providerId, ...facts(providerId), ...state })),
    models,
  };
}
