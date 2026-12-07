// Model replies as chats render them: one JSON object presented the ways routers and workers write it, and router
// replies whose content does not fit the planner decision. Each variant either parses or is refused with a reason the router
// or the owner is shown.

/** The outcome receipt every worker reply ends with. */
export const RECEIPT_TRAILER = '\n--- NATIVE OUTCOME RECEIPT V1 ---\n{"version":1,"reportedStatus":"completed"}\n' +
  '--- END NATIVE OUTCOME RECEIPT V1 ---';

/** Ways a reply presents its one JSON object among other text; the object is read from every one. */
export const PRESENTATIONS: Record<string, (json: string) => string> = {
  'bare': (json) => json,
  'in a code fence': (json) => `Here it is:\n\`\`\`json\n${json}\n\`\`\``,
  'after a page code label': (json) => `json\nCopy code\n${json}`,
  'after prose with braces': (json) => `The {kind} field comes first:\n${json}`,
  'before prose with braces': (json) => `${json}\nI left out {speed} where no source gave one.`,
  'after a stray quote': (json) => `Note the "draft label.\n${json}`,
  'before another object': (json) => `${json}\n{"version":1,"reportedStatus":"completed"}`,
  'before the receipt': (json) => `${json}${RECEIPT_TRAILER}`,
  'in paragraphs as a page renders them': (json) => JSON.stringify(JSON.parse(json), null, 2).replaceAll('\n', '\n\n'),
};

/** The object's text broken in two by the page, which no reader rejoins. */
export function splitInTwo(json: string): string {
  const middle = json.indexOf(',') + 1;
  return `${json.slice(0, middle)}\n\nContinued:\n\n${json.slice(middle)}`;
}

/** The decision every router reply below carries when it parses. */
export const FINISH = { kind: 'finish', answer: 'done' } as const;

export interface RouterReply { name: string; reply: string; refused?: RegExp }

const ASK = { kind: 'ask', question: 'Which audience?' } as const;

/** Router replies: each presentation of the decision, which parses, and the shapes refused with their reason. */
export const ROUTER_REPLIES: RouterReply[] = [
  ...Object.entries(PRESENTATIONS).map(([name, present]) => ({ name, reply: present(JSON.stringify(FINISH)) })),
  {
    name: 'two decisions, of which the first is read',
    reply: `${JSON.stringify(FINISH)}\n${JSON.stringify({ ...FINISH, answer: 'second thoughts' })}`,
  },
  { name: 'wrapped in a key named after its kind', reply: JSON.stringify({ finish: FINISH }) },
  { name: 'with a field the contract does not have', reply: JSON.stringify({ ...FINISH, rationale: 'enough' }) },
  {
    name: 'split in two', reply: splitInTwo(JSON.stringify(FINISH)),
    refused: /planner reply holds no valid JSON object/,
  },
  {
    name: 'a list written as a sentence', reply: JSON.stringify({ kind: 'send', steps: 'ask the researcher' }),
    refused: /planner decision\.steps must be a list \(a JSON array\)/,
  },
  {
    name: 'a field under another name', reply: JSON.stringify({ kind: 'ask', query: ASK.question }),
    refused: /planner decision\.question is required/,
  },
  {
    name: 'the kind under another name', reply: JSON.stringify({ ...FINISH, kind: undefined, type: 'finish' }),
    refused: /planner decision\.kind is required/,
  },
];
