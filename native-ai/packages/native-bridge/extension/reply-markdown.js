// A reply as the Markdown its page drew. A chat page renders a reply's Markdown: a list item's bullet or number is the
// page's marker and no text, a heading or emphasis is a tag, a link keeps its address in an attribute, and a code block
// draws a header above its code. So a reply read as the page's text loses its structure; this reads it back from the
// elements. What the page does not draw is no part of it, and a formula is its TeX. The chat page's content script
// (turn-observe.js) and the report frame script (report-frame.js) both read a reply by this one rule. A classic script:
// it only names the rule on the world's global, like frame-point.js.
//
// `leftOut`: selectors of what is drawn in a reply but is no part of it (a code block's header). `footnote`: a run
// report's footnote marker (`marker`) and the attribute holding its number (`number`), written as `[n]`.
globalThis.nativeAiReplyMarkdown = (() => {
  const BLOCKS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI',
    'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL']);
  const NO_TEXT = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'IMG', 'SVG', 'svg', 'CANVAS', 'VIDEO', 'AUDIO']);
  const WRAPS = { STRONG: '**', B: '**', EM: '*', I: '*', DEL: '~~', S: '~~' };

  /** The style the page lays `element` out by: Chrome's computed style, or, with no layout, its own style. */
  const styleOf = (element) => element.ownerDocument?.defaultView?.getComputedStyle?.(element) ?? element.style ?? {};
  const laidOut = (element) => typeof element.ownerDocument?.defaultView?.getComputedStyle === 'function';

  function displayOf(element) {
    const display = styleOf(element).display;
    if (display) return display;
    if (element.tagName === 'LI') return 'list-item';
    return BLOCKS.has(element.tagName) ? 'block' : 'inline';
  }

  /** Whether the page draws `element` at all: not hidden, and no element that holds no text. */
  function drawn(element) {
    if (NO_TEXT.has(element.tagName)) return false;
    if (!laidOut(element) && element.hasAttribute?.('hidden')) return false;
    return displayOf(element) !== 'none';
  }

  const isBlock = (element) => !/^(inline|contents)/.test(displayOf(element));
  /** Whether the box the page lays `element` out in is an inline one, past the wrappers it draws no box for. */
  function inInlineBox(element) {
    let parent = element.parentElement;
    while (parent && displayOf(parent) === 'contents') parent = parent.parentElement;
    return parent !== null && parent !== undefined && /^inline/.test(displayOf(parent));
  }

  /** A text node's text as the page lays it out: white space collapsed, its line breaks kept where its style keeps them. */
  function spaced(node) {
    const text = String(node.textContent ?? '');
    const keeps = node.parentElement && /^(pre|break-spaces)/.test(styleOf(node.parentElement).whiteSpace ?? '');
    return keeps ? text.replace(/\r\n?/g, '\n').replace(/[ \t\f]+/g, ' ') : text.replace(/[ \t\n\r\f]+/g, ' ');
  }
  const invisible = (element) => ['hidden', 'collapse'].includes(styleOf(element).visibility);

  /** Blocks written in order: inline text gathers into the current block until a block element ends it. */
  function writer() {
    const blocks = [];
    let line = '';
    // The inline text written before the first block, as written: it stands on the line it was written after.
    let lead;
    const end = () => {
      const text = line.split('\n').map((each) => each.replace(/[ \t\r\f]+/g, ' ').trim()).join('\n')
        .replace(/^\n+|\n+$/g, '');
      if (blocks.length === 0 && lead === undefined) lead = text === '' ? '' : line;
      if (text !== '') blocks.push(text);
      line = '';
    };
    const writer = {
      text: (text) => { line += text; },
      block: (text) => { end(); if (text.trim() !== '') blocks.push(text); },
      blocks: () => { end(); return blocks; },
      raw: () => line,
      empty: () => blocks.length === 0,
      /** Writes what this writer holds into `out` as a page lays an inline element holding blocks out. */
      into: (out) => {
        out.text(lead);
        for (const block of blocks.slice(lead === '' ? 0 : 1)) out.block(block);
        out.text(line);
      },
    };
    return writer;
  }

  function markdown(root, rules) {
    const leftOut = (element) => rules.leftOut.some((selector) => element.matches?.(selector));

    function write(node, out) {
      for (const child of node.childNodes ?? []) {
        if (child.nodeType === 3) {
          if (!child.parentElement || !invisible(child.parentElement)) out.text(spaced(child));
        } else if (child.nodeType === 1 && drawn(child) && !leftOut(child)) {
          element(child, out);
        }
      }
    }

    /** `node`'s content as blocks of its own. */
    function blocksOf(node) {
      const out = writer();
      write(node, out);
      return out.blocks();
    }

    function element(child, out) {
      const tag = child.tagName;
      if (rules.footnote && child.matches?.(rules.footnote.marker)) {
        out.text(`[${child.getAttribute(rules.footnote.number)}]`);
        return;
      }
      if (child.classList?.contains('katex')) {
        const tex = child.querySelector('.katex-mathml annotation')?.textContent;
        if (tex) {
          if (child.closest('.katex-display')) out.block(tex);
          else out.text(tex);
          return;
        }
      }
      if (tag === 'BR') return out.text('\n');
      if (tag === 'INPUT') {
        if (child.getAttribute('type') === 'checkbox') out.text(child.checked || child.hasAttribute('checked') ? '[x] ' : '[ ] ');
        return undefined;
      }
      if (/^H[1-6]$/.test(tag)) return out.block(`${'#'.repeat(Number(tag[1]))} ${oneLine(blocksOf(child))}`);
      if (tag === 'UL' || tag === 'OL') return out.block(list(child));
      // A code editor (CodeMirror) draws its code as a line element per line, in no PRE.
      if (tag === 'PRE' || child.classList?.contains('cm-content')) return out.block(code(child));
      if (tag === 'BLOCKQUOTE') {
        return out.block(blocksOf(child).join('\n\n').split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n'));
      }
      if (tag === 'TABLE') return out.block(table(child));
      if (tag === 'HR') return out.block('---');
      if (isBlock(child) && addressOf(child) === '') {
        for (const block of blocksOf(child)) out.block(block);
        return undefined;
      }
      // A link is one link however the page lays it out: on the line where an inline box holds it (a citation pill,
      // ChatGPT), else a block of its own.
      if (isBlock(child) && !inInlineBox(child)) {
        const own = writer();
        inline(child, own);
        return out.block(oneLine(own.blocks()));
      }
      inline(child, out);
      return undefined;
    }

    /** An inline element: its text, in its emphasis, code or link where it is one and holds text of its own. */
    function inline(child, out) {
      const tag = child.tagName;
      const href = addressOf(child);
      const marks = WRAPS[tag] ?? (tag === 'CODE' ? '`' : undefined);
      if (marks === undefined && href === '') return write(child, out);
      const inner = writer();
      write(child, inner);
      // An element holding blocks is no Markdown span: its text is laid out as the page lays it. A link holding blocks
      // is one link still, its text on one line.
      if (!inner.empty() && href === '') return inner.into(out);
      const text = inner.empty() ? inner.raw() : oneLine(inner.blocks());
      const [, before, words, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
      if (words === '') return out.text(text);
      if (href !== '') {
        const address = child.href || href;
        // A link whose text is its address is its text: Chrome's `href` is the address parsed, not as the reply wrote it.
        return out.text(`${before}${words === address || words === href ? words : `[${words}](${address})`}${after}`);
      }
      if (marks !== '`') return out.text(`${before}${marks}${words}${marks}${after}`);
      const fence = '`'.repeat(Math.max(0, ...[...words.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
      const pad = /^`|`$/.test(words) ? ' ' : '';
      return out.text(`${before}${fence}${pad}${words}${pad}${fence}${after}`);
    }

    function list(element) {
      const ordered = element.tagName === 'OL';
      const start = Number.parseInt(element.getAttribute('start') ?? '1', 10);
      let number = Number.isInteger(start) ? start : 1;
      const items = [];
      for (const child of element.children ?? []) {
        if (!drawn(child) || leftOut(child)) continue;
        if (child.tagName !== 'LI' && displayOf(child) !== 'list-item') {
          items.push(...blocksOf(child));
          continue;
        }
        const marker = ordered ? `${number++}. ` : '- ';
        const [first = '', ...rest] = blocksOf(child).join('\n').split('\n');
        items.push([`${marker}${first}`, ...rest.map((line) => (line ? `${' '.repeat(marker.length)}${line}` : line))]
          .join('\n'));
      }
      return items.join('\n');
    }

    /** A code block fenced, its code as the page draws it: each line it draws as a block on a line of its own. */
    function code(element) {
      let text = '';
      const walk = (node) => {
        for (const child of node.childNodes ?? []) {
          if (child.nodeType === 3) {
            text += String(child.textContent ?? '');
          } else if (child.nodeType === 1 && drawn(child) && !leftOut(child)) {
            if (child.tagName === 'BR') {
              text += '\n';
              continue;
            }
            const block = isBlock(child);
            if (block && text !== '' && !text.endsWith('\n')) text += '\n';
            walk(child);
            if (block && text !== '' && !text.endsWith('\n')) text += '\n';
          }
        }
      };
      walk(element);
      const language = /(?:^|\s)language-([^\s]+)/.exec(element.querySelector?.('code')?.getAttribute('class') ?? '')?.[1]
        ?? '';
      const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
      const fence = '`'.repeat(Math.max(3, longest + 1));
      return `${fence}${language}\n${text.replace(/\n+$/, '')}\n${fence}`;
    }

    function table(element) {
      const rows = [...element.querySelectorAll('tr')].filter(drawn).map((row) => [...row.children]
        .filter((cell) => ['TD', 'TH'].includes(cell.tagName) && drawn(cell))
        .map((cell) => oneLine(blocksOf(cell)).replace(/\|/g, '\\|')));
      if (rows.length === 0) return '';
      const line = (cells) => `| ${cells.join(' | ')} |`;
      return [line(rows[0]), line(rows[0].map(() => '---')), ...rows.slice(1).map(line)].join('\n');
    }

    return blocksOf(root).join('\n\n');
  }

  /** A link's address as the reply wrote it; none for an element that is no link, or a link to this page or a script. */
  function addressOf(element) {
    const href = element.tagName === 'A' ? element.getAttribute('href') ?? '' : '';
    return /^(#|javascript:)/i.test(href) ? '' : href;
  }

  const oneLine = (blocks) => blocks.join(' ').replace(/\s*\n\s*/g, ' ');

  return (root, { leftOut = [], footnote } = {}) => (root ? markdown(root, { leftOut, footnote }) : '');
})();
