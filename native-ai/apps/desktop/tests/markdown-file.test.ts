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
  assert.match(html, new RegExp('<ol><li>The audience evidence is being checked\\.</li>'
    + '<li><strong>Pricing</strong> waits for the page\\.</li></ol>'));
  assert.match(html, /<ul><li>a bullet<\/li><\/ul>/);
  assert.doesNotMatch(html, /\*\*/);
  assert.equal(renderSafeMarkdown('a ** lone pair'), '<p>a ** lone pair</p>', 'an unclosed marker stays as written');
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
  assert.match(html, /<h1>last<\/h1><\/div>$/);
});
