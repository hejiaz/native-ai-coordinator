import MarkdownIt from 'markdown-it';

/** The largest Markdown rendered as Markdown (owner, 2026-11-25): larger text is shown whole as plain text. */
export const MAX_MARKDOWN_BYTES = 512 * 1024;
const UTF8_ENCODER = new TextEncoder();
/** What is shown in place of rendering Markdown past MAX_MARKDOWN_BYTES. */
export const TOO_LARGE_FOR_MARKDOWN = 'This is too large to render as Markdown; it is shown as plain text.';

/** Whether `markdown` is rendered as Markdown, or shown as plain text for its size. */
export function rendersAsMarkdown(markdown: string): boolean {
  return UTF8_ENCODER.encode(markdown).byteLength <= MAX_MARKDOWN_BYTES;
}

/**
 * CommonMark with tables and strike-through. Raw HTML is escaped, images are not drawn (a reply's image would be a
 * remote fetch), and a link is kept only to an HTTP(S) address without credentials; any other stays as text. A single
 * line break stays a break, and a table column's alignment is a class: the window policy refuses inline style.
 */
const renderer = new MarkdownIt({ html: false, breaks: true, linkify: false, typographer: false })
  .disable(['image']);
renderer.validateLink = (url) => safeHttpUrl(url) !== undefined;
renderer.normalizeLink = (url) => safeHttpUrl(url) ?? '';
renderer.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  tokens[index]!.attrSet('target', '_blank');
  tokens[index]!.attrSet('rel', 'noopener noreferrer');
  return self.renderToken(tokens, index, options);
};

for (const cell of ['th_open', 'td_open'] as const) {
  renderer.renderer.rules[cell] = (tokens, index, options, _env, self) => {
    const token = tokens[index]!;
    const align = /^text-align:(left|right|center)$/.exec(String(token.attrGet('style') ?? ''))?.[1];
    token.attrs = align ? [['class', `align-${align}`]] : null;
    return self.renderToken(tokens, index, options);
  };
}

export function renderSafeMarkdown(markdown: string): string {
  if (typeof markdown !== 'string') throw new TypeError('Markdown source must be a string');
  if (!rendersAsMarkdown(markdown)) throw new Error('Markdown exceeds render limit');
  return renderer.render(markdown);
}

function safeHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}
