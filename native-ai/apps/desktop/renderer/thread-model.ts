import type { TaskConversationItem } from '../shared/contracts.ts';
import { deliveryWords } from './format.ts';

type Item = TaskConversationItem;
type Instruction = Extract<Item, { kind: 'user_instruction' }>;
type Reply = Extract<Item, { kind: 'native_reply' }>;

/** A step's outcome with the reply its turn gave, which the thread shows as one answer. */
export type ThreadItem = Exclude<Item, { kind: 'native_outcome' }>
  | (Extract<Item, { kind: 'native_outcome' }> & { reply?: Pick<Reply, 'answer'> });

/**
 * The thread's items with each step's reply joined to its outcome, in the outcome's place: the outcome says how the step
 * went and which files it made, the reply what it said. A reply whose turn has no outcome yet stays by itself.
 */
export function stepAnswers(items: readonly Item[]): ThreadItem[] {
  const ended = new Set(items.flatMap((item) => item.kind === 'native_outcome' ? [item.attemptId] : []));
  const replies = new Map(items.flatMap((item) => item.kind === 'native_reply' ? [[item.attemptId, item]] : []));
  return items.flatMap((item): ThreadItem[] => {
    if (item.kind === 'native_reply') return ended.has(item.attemptId) ? [] : [item];
    if (item.kind !== 'native_outcome') return [item];
    const reply = replies.get(item.attemptId);
    return [reply ? { ...item, reply: { answer: reply.answer } } : item];
  });
}

const OPENING_BLOCKS = 3;
const OPENING_CHARS = 400;

/**
 * Where a reply folds: its first Markdown blocks, up to three and about four hundred characters (at least one), and the
 * rest. A blank line inside a code fence does not end its block.
 */
export function replyOpening(reply: string): { opening: string; rest: string } {
  const blocks: string[] = [];
  let fenced = false;
  for (const part of reply.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    if (fenced) blocks[blocks.length - 1] += `\n\n${part}`;
    else blocks.push(part);
    if (((part.match(/^\s*```/gm) ?? []).length) % 2 === 1) fenced = !fenced;
  }
  let taken = 0;
  let chars = 0;
  while (taken < blocks.length && (taken === 0 || (taken < OPENING_BLOCKS && chars + blocks[taken]!.length
    <= OPENING_CHARS))) chars += blocks[taken++]!.length;
  return { opening: blocks.slice(0, taken).join('\n\n'), rest: blocks.slice(taken).join('\n\n') };
}

/**
 * Which messages the thread shows: from your last instruction, or the planner's question after it that waits for you,
 * to the newest; a message you just sent still shows the answer it follows. The rest fold behind › n earlier
 * messages, in their order.
 */
export function threadWindow<T extends Pick<Item, 'kind'>>(items: readonly T[]): { earlier: T[]; shown: T[] } {
  const last = items.findLastIndex(({ kind }) => kind === 'user_instruction' || kind === 'question');
  const justSent = last > 0 && last === items.length - 1 && items[last]!.kind === 'user_instruction';
  const from = last < 0 ? 0 : justSent ? last - 1 : last;
  return { earlier: items.slice(0, from), shown: items.slice(from) };
}

export interface DeliveryCaption {
  text: string;
  tone: 'neutral' | 'attention';
  /** The session to check again, when nobody knows whether the instruction reached it. */
  check?: string;
}

/**
 * Where an instruction went, in words, never more than is known: queued is never sent, and an unknown delivery is
 * amber with a check of the session it went to. While a seat's outcome is unknown, an instruction the planner has not
 * used yet waits for it, which is said once, neutrally.
 */
export function deliveryCaption(item: Instruction, product?: string, heldBy?: string): DeliveryCaption {
  if (item.delivery === 'future_routing' && heldBy) {
    return { text: `Held until ${heldBy}'s outcome is known`, tone: 'neutral' };
  }
  const text = deliveryWords(item.delivery, product);
  const session = item.sessionIds[0];
  return item.delivery === 'delivery_unknown'
    ? { text, tone: 'attention', ...session ? { check: session } : {} }
    : { text, tone: 'neutral' };
}
