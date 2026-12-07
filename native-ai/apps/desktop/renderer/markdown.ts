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
 * Small deliberately non-extensible Markdown subset: headings, paragraphs, bulleted and numbered lists, code, bold and
 * links. It creates app-owned markup only; raw HTML is always escaped and links are limited to explicit HTTP(S)
 * destinations.
 */
export function renderSafeMarkdown(markdown: string): string {
  if (typeof markdown !== 'string') throw new TypeError('Markdown source must be a string');
  if (!rendersAsMarkdown(markdown)) throw new Error('Markdown exceeds render limit');

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const rendered: string[] = [];
  let codeLines: string[] | undefined;
  let listItems: string[] = [];
  let listTag: 'ul' | 'ol' = 'ul';

  const flushList = (): void => {
    if (listItems.length === 0) return;
    const body = listItems.map((item) => `<li>${renderInline(item)}</li>`).join('');
    rendered.push(`<${listTag}>${body}</${listTag}>`);
    listItems = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flushList();
      if (codeLines) {
        rendered.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        codeLines = undefined;
      } else {
        codeLines = [];
      }
      continue;
    }
    if (codeLines) {
      codeLines.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushList();
      const level = heading[1].length;
      rendered.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }
    const list = /^\s*(?:([-*])|\d+[.)])\s+(.+)$/.exec(line);
    if (list) {
      const tag = list[1] ? 'ul' : 'ol';
      if (tag !== listTag) flushList();
      listTag = tag;
      listItems.push(list[2]);
      continue;
    }
    flushList();
    if (line.trim() === '') continue;
    rendered.push(`<p>${renderInline(line)}</p>`);
  }
  flushList();
  if (codeLines) rendered.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  return rendered.join('\n');
}

function renderInline(input: string): string {
  let output = '';
  let cursor = 0;
  while (cursor < input.length) {
    if (input[cursor] === '`') {
      const close = input.indexOf('`', cursor + 1);
      if (close > cursor + 1) {
        output += `<code>${escapeHtml(input.slice(cursor + 1, close))}</code>`;
        cursor = close + 1;
        continue;
      }
    }
    if (input.startsWith('**', cursor)) {
      const close = input.indexOf('**', cursor + 2);
      if (close > cursor + 2) {
        output += `<strong>${escapeHtml(input.slice(cursor + 2, close))}</strong>`;
        cursor = close + 2;
        continue;
      }
    }
    if (input[cursor] === '[') {
      const labelEnd = input.indexOf('](', cursor + 1);
      const hrefEnd = labelEnd < 0 ? -1 : input.indexOf(')', labelEnd + 2);
      if (labelEnd > cursor + 1 && hrefEnd > labelEnd + 2) {
        const source = input.slice(cursor, hrefEnd + 1);
        const label = input.slice(cursor + 1, labelEnd);
        const href = safeHttpUrl(input.slice(labelEnd + 2, hrefEnd));
        output += href
          ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
          : escapeHtml(source);
        cursor = hrefEnd + 1;
        continue;
      }
    }
    output += escapeHtml(input[cursor]);
    cursor++;
  }
  return output;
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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]);
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
