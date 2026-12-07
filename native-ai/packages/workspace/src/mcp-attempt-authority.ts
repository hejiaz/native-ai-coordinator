import { jsonSchema, record, v } from '@native-ai/shared';

const ID = 'must be a non-empty string without surrounding spaces, of at most 512 UTF-8 bytes';

/** An id a tool call names exactly: non-empty, unpadded, without NUL, and at most 512 UTF-8 bytes. */
export const toolId = () => v.pipe(v.string(ID), v.check((value) => value !== '' && value.trim() === value &&
  !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= 512, ID));

/** The attempt and session a scoped tool call acts for; the caller revalidates both before any side effect. */
export const ATTEMPT_AUTHORITY = { attemptId: toolId(), sessionId: toolId() };
const AttemptToolAuthority = record(ATTEMPT_AUTHORITY);
export type AttemptToolAuthority = v.InferOutput<typeof AttemptToolAuthority>;

export interface WorkspaceToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

type ToolInput = ReturnType<typeof record<v.ObjectEntries>>;

/** `input` with the attempt authority a scoped call must carry. */
export const withAuthority = <const T extends v.ObjectEntries>(input: { entries: T }) =>
  record({ ...ATTEMPT_AUTHORITY, ...input.entries });

/** What `tools/list` advertises, derived from the same inputs each call is parsed with. */
export const toolDefinitions = (
  tools: Record<string, { description: string; input: ToolInput }>, scoped = false,
): WorkspaceToolDefinition[] => Object.entries(tools).map(([name, { description, input }]) =>
  ({ name, description, inputSchema: jsonSchema(scoped ? withAuthority(input) : input) }));
