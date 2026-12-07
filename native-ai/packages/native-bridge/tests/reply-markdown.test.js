// A chat page draws a reply's Markdown: a list item's bullet or number is the page's marker, not text, a heading and
// emphasis are a tag, and a link keeps its address in an attribute. Collected as the page's text, a reply lost them all
// (live, 2026-11-28: a Kimi worker asked to keep a note word for word came back without its five "- " markers, and the
// planner spent a step on it). The reply is collected as the Markdown its page drew.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseHTML } from 'linkedom';

import { renderedReplies } from '../extension/page-reading.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { collectedText } from '../extension/turn-observe.js';
import { pageEnvironment } from './page-environment.js';

const { contract: moonshot } = PROVIDER_CONTRACTS.find((entry) => entry.providerId === 'moonshot');

/** Kimi's reply drawing `markdown` as its answer, collected. */
function collected(markdown) {
  const html = '<html><body><main><div class="chat-content-item chat-content-item-assistant" data-archer-id="r1">' +
    '<div class="segment-content"><div class="markdown-container"><div class="markdown">' +
    `${markdown}</div></div></div></div></main></body></html>`;
  const [reply] = renderedReplies(moonshot, pageEnvironment(html, `${moonshot.providerOrigin}/chat/c`));
  return collectedText(moonshot, { element: reply });
}

test('a rendered list is collected with its markers: a bullet as "- ", an ordered item by its number from the list\'s ' +
  'start, a nested list indented under its item', () => {
  assert.equal(collected('<p>Notes:</p><ul><li>milk</li><li>bread<ul><li>rye</li></ul></li></ul>' +
    '<ol start="3"><li>three</li><li><p>four</p></li></ol>'),
  'Notes:\n\n- milk\n- bread\n  - rye\n\n3. three\n4. four');
});

test('a rendered heading, emphasis, inline code and link are collected as their Markdown', () => {
  assert.equal(collected('<h2>Plan</h2><p>Use <strong>only</strong> the <em>first</em> file, <code>a.md</code>, ' +
    'from <a href="https://example.com/a">the page</a> or https://example.com/b.</p>'),
  '## Plan\n\nUse **only** the *first* file, `a.md`, from [the page](https://example.com/a) or https://example.com/b.');
});

test('a rendered code block is collected fenced, its code whole and its header left out', () => {
  assert.equal(collected('<p>The code:</p><pre><div class="segment-code-header"><span>JSON</span>' +
    '<button>Copy</button></div><code class="language-json">{\n  "a": 1\n}\n</code></pre>'),
  'The code:\n\n```json\n{\n  "a": 1\n}\n```');
});

test('a rendered quote, table and rule are collected as their Markdown', () => {
  assert.equal(collected('<blockquote><p>Said once.</p><p>Said twice.</p></blockquote><hr>' +
    '<table><thead><tr><th>Name</th><th>Count</th></tr></thead><tbody><tr><td>a|b</td><td>2</td></tr></tbody></table>'),
  '> Said once.\n>\n> Said twice.\n\n---\n\n| Name | Count |\n| --- | --- |\n| a\\|b | 2 |');
});

test('what the page does not draw is no part of the collected reply', () => {
  assert.equal(collected('<p>Shown.</p><p style="display: none">Hidden.</p><p hidden>Also hidden.</p>' +
    '<script>no()</script>'), 'Shown.');
});

test('a line break the page keeps, in text whose white space it lays out as lines, is a line of the collected reply',
  () => {
    assert.equal(collected('<p><span style="white-space: pre-line">1\n</span><span style="white-space: pre-line">2\n' +
      '</span><span style="white-space: pre-line">3</span></p><p>Joined\nhere.</p>'), '1\n2\n3\n\nJoined here.');
  });

test('inline code holding backticks is collected in a fence longer than any run of them, spaced where it opens or ' +
  'closes with one', () => {
  assert.equal(collected('<p>Run <code>a``b</code> and <code>`x</code>.</p>'), 'Run ```a``b``` and `` `x ``.');
});

test('a link whose text is its address is collected as the text the page shows, not the address as Chrome parses it',
  () => {
    // Chrome's `href` is the parsed URL: a path's slash added, a host in punycode and a path percent-encoded.
    const { HTMLAnchorElement } = parseHTML('<a></a>');
    const own = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href');
    Object.defineProperty(HTMLAnchorElement.prototype, 'href', {
      configurable: true, get() { return new URL(this.getAttribute('href'), 'https://www.kimi.com/').href; },
    });
    try {
      assert.equal(collected('<p>See <a href="https://example.com">https://example.com</a> and ' +
        '<a href="https://例え.jp/パス">https://例え.jp/パス</a>.</p>'), 'See https://example.com and https://例え.jp/パス.');
    } finally {
      Object.defineProperty(HTMLAnchorElement.prototype, 'href', own);
    }
  });

// ChatGPT draws a cited source as a pill: a link laid out as a flex box around a favicon, the site's name and a count
// of further sources, inside wrappers drawn as `contents` and `inline-flex` (the kept 2026-10-15 conversation page).
// Read as blocks, a saved memo held the site's name and "+1" on lines of their own and lost the address (2026-12-06).
test('a link the page lays out as a box is collected as one link, its text on one line', () => {
  const pill = '<span style="display: contents"><span style="display: contents">' +
    '<span style="display: inline-flex"><a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC1/" style="display: flex">' +
    '<span style="display: flex"><span style="display: flex"><span style="display: block"><img alt=""></span>' +
    '<span style="display: block; white-space: nowrap">pmc.ncbi.nlm.nih.gov</span></span>' +
    '<span aria-hidden="true" style="display: flex">+1</span></span></a></span></span></span>';
  assert.equal(collected(`<p>Start with the pilot.${pill}</p><p>Next.</p>`),
    'Start with the pilot.[pmc.ncbi.nlm.nih.gov +1](https://pmc.ncbi.nlm.nih.gov/articles/PMC1/)\n\nNext.');
});

test('a link the page lays out as a box, in no inline box, is a block of its own', () => {
  const card = (name) => `<a href="https://${name.toLowerCase()}.example/" style="display: block">${name}</a>`;
  assert.equal(collected(`<p>Sources:</p>${card('Alpha')}${card('Beta')}<p>End.</p>`),
    'Sources:\n\n[Alpha](https://alpha.example/)\n\n[Beta](https://beta.example/)\n\nEnd.');
});
