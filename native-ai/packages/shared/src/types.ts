// Product-wide domain contracts. Keep this package provider-neutral: provider names belong to their owning modules.
import { oneOf, record, text, v } from './schema.ts';

/** Provenance of collected bytes. Controller-authored bytes never satisfy a native-write claim. */
export const PROVENANCES = ['native_write', 'native_export_to_local', 'controller_authored', 'unknown'] as const;
export type Provenance = (typeof PROVENANCES)[number];

export const NATIVE_OPERATIONS = [
  'connect', 'create', 'attach', 'select_model_effort',
  'workspace_read', 'workspace_write',
  'submit', 'observe', 'collect',
  'activate_idle_turn', 'reopen_closed_session', 'cancel',
  'native_data_access', 'usage_telemetry', 'subscription_resources',
] as const;

export type NativeOperation = typeof NATIVE_OPERATIONS[number];

export const OPERATION_SUPPORT = ['supported', 'unsupported', 'unknown'] as const;
export type OperationSupport = typeof OPERATION_SUPPORT[number];
export const CAPABILITY_EVIDENCE_SOURCES = ['product_doc', 'maintainer_experiment', 'policy_assessment'] as const;
export type CapabilityEvidenceSource = typeof CAPABILITY_EVIDENCE_SOURCES[number];
/** How mature a provider package's integration of a surface is. */
export const INTEGRATION_MATURITIES = ['experimental', 'preview', 'stable'] as const;
export type IntegrationMaturity = typeof INTEGRATION_MATURITIES[number];

export const OperationCapability = record({
  support: oneOf(OPERATION_SUPPORT),
  evidence: oneOf(CAPABILITY_EVIDENCE_SOURCES),
  testedAccount: v.optional(text()),
  testedVersion: v.optional(text()),
  limitations: v.optional(text()),
});
export type OperationCapability = v.InferOutput<typeof OperationCapability>;

/** Every native operation, each classified with its own support and evidence. */
export const OperationCapabilities = record(Object.fromEntries(NATIVE_OPERATIONS.map((operation) =>
  [operation, OperationCapability])) as Record<NativeOperation, typeof OperationCapability>);

/** A value for every native operation, as `valueOf` gives it. */
export function everyOperation(
  valueOf: (operation: NativeOperation) => OperationCapability,
): Record<NativeOperation, OperationCapability> {
  return Object.fromEntries(NATIVE_OPERATIONS.map((operation) => [operation, valueOf(operation)])) as
    Record<NativeOperation, OperationCapability>;
}

/** How an account binding reaches its account: the provider's own page in a browser, or its official client. */
export const BINDING_METHODS = ['browser', 'official_client'] as const;
export type BindingMethod = (typeof BINDING_METHODS)[number];

/** Provisional locator used only until a native product assigns the first durable conversation identity. */
export const PENDING_NATIVE_LOCATOR = 'pending-first-turn';

export interface EventRecord {
  eventId: string;
  taskId: string;
  source: string;
  correlationId: string;
  type: string;
  payload: unknown;
  receivedAt: string;
  handledAt?: string;
}

export const APPROVAL_DECISIONS = ['pending', 'approved', 'denied', 'expired'] as const;
/** A dispatch confirmation's choices: deny the step, or allow it once. */
export const APPROVAL_CHOICES = ['deny', 'allow_once'] as const;
export type ApprovalChoice = (typeof APPROVAL_CHOICES)[number];
