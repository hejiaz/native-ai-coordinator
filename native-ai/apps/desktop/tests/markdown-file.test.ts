import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { renderSafeMarkdown } from '../renderer/markdown.ts';
import { SafeFilePreview } from '../renderer/safe-file-preview.ts';

test('Markdown rendering escapes raw HTML and refuses unsafe links', () => {
  const html = renderSafeMarkdown([
    '# Result',
    '',
    '<script>alert(1)</script>',
    '[safe](https://example.com/report?q=1)',
    '[unsafe](javascript:alert(1))',
    '`<img src=x onerror=alert(1)>`',
  ].join('\n'));

  assert.match(html, /<h1>Result<\/h1>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /href="https:\/\/example\.com\/report\?q=1"/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.doesNotMatch(html, /<script|<img/i);
  assert.match(html, /<code>&lt;img src=x onerror=alert\(1\)&gt;<\/code>/);
});

test('Markdown rendering draws bold as bold and a numbered list as a list, escaping what they hold', () => {
  const html = renderSafeMarkdown([
    '**Positioning:** control without <b>complexity</b>.',
    '',
    '1. The audience evidence is being checked.',
    '2. **Pricing** waits for the page.',
    '- a bullet',
  ].join('\n'));
  assert.match(html, /<p><strong>Positioning:<\/strong> control without &lt;b&gt;complexity&lt;\/b&gt;\.<\/p>/);
  assert.match(html, new RegExp('<ol>\\s*<li>The audience evidence is being checked\\.</li>\\s*'
    + '<li><strong>Pricing</strong> waits for the page\\.</li>\\s*</ol>'));
  assert.match(html, /<ul>\s*<li>a bullet<\/li>\s*<\/ul>/);
  assert.doesNotMatch(html, /\*\*/);
  assert.match(renderSafeMarkdown('a ** lone pair'), /^<p>a \*\* lone pair<\/p>\s*$/, 'an unclosed marker stays as written');
});

test('the file view renders markdown through the safe renderer instead of a plain text preformatted block', () => {
  const html = renderToStaticMarkup(SafeFilePreview({
    mediaType: 'markdown',
    content: '# Result\n\n<script>alert(1)</script>\n\n[safe](https://example.com/report)',
  }));
  assert.match(html, /class="markdown-preview"/);
  assert.match(html, /<h1>Result<\/h1>/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('markdown past the 512 KiB render bound is shown whole as plain text, never rendered as markdown', () => {
  const content = `<script>x</script>\n${'# heading\n'.repeat(60 * 1024)}# last`;
  assert.ok(new TextEncoder().encode(content).byteLength > 512 * 1024);
  const html = renderToStaticMarkup(SafeFilePreview({ mediaType: 'markdown', content }));
  assert.doesNotMatch(html, /class="markdown-preview"|<h1>/, 'it is not rendered as markdown');
  assert.match(html, /too large to render as Markdown/);
  assert.match(html, /# last<\/pre>$/, 'the whole file is shown');
  assert.doesNotMatch(html, /<script>/);
  assert.throws(() => renderSafeMarkdown(content), /render limit/);
});

test('markdown within the render bound still renders as markdown', () => {
  const content = `${'# heading\n'.repeat(1024)}# last`;
  const html = renderToStaticMarkup(SafeFilePreview({ mediaType: 'markdown', content }));
  assert.match(html, /class="markdown-preview"/);
  assert.match(html, /<h1>last<\/h1>\s*<\/div>$/);
});

test('Markdown rendering draws what model replies use: italics, quotes, tables, nested lists and strike-through', () => {
  const html = renderSafeMarkdown([
    'An *emphasised* word and ~~a withdrawn claim~~.',
    '',
    '> A quoted source line.',
    '',
    '| Model | Score |',
    '| --- | --- |',
    '| A | **11** |',
    '',
    '- outer',
    '  - inner',
  ].join('\n'));
  assert.match(html, /<em>emphasised<\/em>/);
  assert.match(html, /<s>a withdrawn claim<\/s>/);
  assert.match(html, /<blockquote>\s*<p>A quoted source line\.<\/p>\s*<\/blockquote>/);
  assert.match(html, /<table>[\s\S]*<th>Model<\/th>[\s\S]*<td><strong>11<\/strong><\/td>[\s\S]*<\/table>/);
  assert.match(html, /<li>outer\s*<ul>\s*<li>inner<\/li>/);
});

test('Markdown rendering draws no images and links only to HTTP(S), and stays fast on a long line of open markers', () => {
  const html = renderSafeMarkdown([
    '![tracker](https://example.com/pixel.png)',
    '[mail](mailto:someone@example.com) [file](file:///etc/passwd) [data](data:text/html,x) <https://example.com/auto>',
  ].join('\n'));
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /href="(?:mailto|file|data):/);
  assert.match(html, /href="https:\/\/example\.com\/auto"/);
  // Time grows with the line, not its square: a wall-clock limit fails on a busy machine, a ratio does not.
  const fastest = (length: number) => Math.min(...[0, 1, 2].map(() => {
    const started = performance.now();
    renderSafeMarkdown('['.repeat(length));
    return performance.now() - started;
  }));
  const ratio = fastest(256 * 1024) / Math.max(fastest(32 * 1024), 1);
  assert.ok(ratio < 24, `8 times the markers take ${ratio.toFixed(1)} times as long; a quadratic renderer takes about 64`);
});

test('Markdown rendering keeps a single line break and sets no inline style, which the window policy refuses', () => {
  assert.match(renderSafeMarkdown('Step 1: read\nStep 2: write'), /Step 1: read<br>\s*Step 2: write/);
  const table = renderSafeMarkdown('| a | b | c |\n|:--|--:|:-:|\n| 1 | 2 | 3 |');
  assert.match(table, /<td class="align-right">2<\/td>/);
  assert.doesNotMatch(table, /style=/);
});
