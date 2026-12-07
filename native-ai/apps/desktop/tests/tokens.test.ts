import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const RENDERER = join(dirname(fileURLToPath(import.meta.url)), '../renderer');
const STYLES = join(RENDERER, 'styles');

/** Every `--name: value;` declared in the first block that `selector` opens. */
function block(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `tokens declare ${selector}`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
  return new Map([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]));
}

/** One theme's values: each `light-dark(light, dark)` read for that theme, every other value as written. */
const PAIR = /light-dark\(([^,()]+(?:\([^()]*\))?),\s*([^()]+(?:\([^()]*\))?)\)/g;
function theme(tokens: Map<string, string>, which: 'light' | 'dark'): Map<string, string> {
  return new Map([...tokens].map(([name, value]) => [name, value.replace(PAIR,
    (_, light: string, dark: string) => (which === 'light' ? light : dark).trim())]));
}

const channel = (value: number) => {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
  return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
};
function contrast(foreground: string, background: string): number {
  const [light, dark] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (light! + 0.05) / (dark! + 0.05);
}

test('the tokens are one palette in both themes: white canvas and rail, the stage tinted, one teal accent',
  async () => {
  const css = await readFile(join(STYLES, 'tokens.css'), 'utf8');
  const tokens = block(css, ':root');
  const light = theme(tokens, 'light');
  const dark = theme(tokens, 'dark');
  for (const [name, lightValue, darkValue] of [
    ['--bg', '#ffffff', '#141716'], ['--rail', '#ffffff', '#101312'], ['--stage', '#f5f6f4', '#1b201e'],
    ['--surface', '#ffffff', '#222826'], ['--sunken', '#f0f1ef', '#282e2b'], ['--ink', '#1c2220', '#e7eae8'],
    ['--ink-2', '#4d5652', '#b0b8b4'], ['--ink-3', '#687069', '#8f9794'], ['--accent', '#2c6e67', '#7fc6bb'],
    ['--attn', '#8a5d0c', '#e4b862'], ['--danger', '#a8423d', '#ef8b84'], ['--done', '#3f845a', '#86cfa0'],
  ] as const) {
    assert.equal(light.get(name), lightValue, `${name} in light`);
    assert.equal(dark.get(name), darkValue, `${name} in dark`);
  }
  const declared = [...css.matchAll(/(--[a-z0-9-]+):/g)].map(([, name]) => name!);
  assert.deepEqual(declared.filter((name, index) => declared.indexOf(name) !== index), [],
    'each token is declared once: the dark palette is not written a second time');
  assert.match(css, /:root\[data-theme='dark'\] \{ color-scheme: dark; \}/, 'a chosen theme only picks the scheme');
  for (const file of await readdir(STYLES)) {
    assert.doesNotMatch(await readFile(join(STYLES, file), 'utf8'), /#1c6b53|--text-soft|--canvas\b|--warning\b/,
      `${file} keeps no earlier accent or token name`);
  }
});

test('every text tone and the accent meet WCAG AA on every surface they sit on, in both themes', async () => {
  const css = await readFile(join(STYLES, 'tokens.css'), 'utf8');
  const themes: Array<[string, Map<string, string>]> = [
    ['light', theme(block(css, ':root'), 'light')], ['dark', theme(block(css, ':root'), 'dark')],
  ];
  for (const [theme, tokens] of themes) {
    const pairs: Array<[string, string]> = [
      ...['--ink', '--ink-2', '--ink-3'].flatMap((ink) =>
        ['--bg', '--surface', '--stage', '--sunken', '--rail'].map((surface): [string, string] => [ink, surface])),
      ['--accent', '--bg'], ['--accent', '--surface'], ['--on-accent', '--accent'], ['--attn', '--bg'],
      ['--attn', '--attn-soft'], ['--danger', '--bg'], ['--done', '--bg'],
    ];
    for (const [foreground, background] of pairs) {
      const ratio = contrast(tokens.get(foreground)!, tokens.get(background)!);
      assert.ok(ratio >= 4.5, `${theme}: ${foreground} on ${background} is ${ratio.toFixed(2)}:1`);
    }
  }
});

test('type uses two weights, sentence case and no eyebrows', async () => {
  for (const file of await readdir(STYLES)) {
    const css = await readFile(join(STYLES, file), 'utf8');
    for (const [, weight] of css.matchAll(/font-weight:\s*(\d+)/g)) {
      assert.ok(Number(weight) <= 500, `${file}: weight ${weight}`);
    }
    assert.doesNotMatch(css, /text-transform:\s*uppercase/, `${file}: no uppercase labels`);
    assert.doesNotMatch(css, /\.eyebrow/, `${file}: no eyebrow style`);
  }
  const views: string[] = [];
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith('.tsx')) views.push(path);
    }
  };
  await walk(RENDERER);
  for (const view of views) {
    assert.doesNotMatch(await readFile(view, 'utf8'), /eyebrow/, `${view}: no eyebrow`);
  }
});

test('a state reads as a dot and a word, with no tinted pill behind it', async () => {
  const files = await readdir(STYLES);
  const css = (await Promise.all(files.map((file) => readFile(join(STYLES, file), 'utf8')))).join('\n');
  let checked = 0;
  for (const [, selectors, rule] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const pills = selectors!.split(',').map((selector) => selector.trim()).filter((selector) =>
      /^\.(status|team-activity)(\.|-[a-z]|$|\s)/.test(selector) && !/::before|-dot\b/.test(selector));
    if (pills.length === 0) continue;
    checked += 1;
    assert.doesNotMatch(rule!, /background(-color)?:\s*(?!none|transparent)[^;]+/, `${pills.join(', ')}: ${rule}`);
  }
  assert.ok(checked > 0, 'the state styles were read');
});

test('one dot-and-word chip, coloured by tone: teal moving and green done on the mark, amber needs you and red '
  + 'failed on the word', async () => {
  const files = await readdir(STYLES);
  const css = (await Promise.all(files.map((file) => readFile(join(STYLES, file), 'utf8')))).join('\n');
  assert.doesNotMatch(css, /\.status-[a-z]|\.team-activity/, 'no second colour map keyed by raw values');
  for (const [tone, token, part] of [['moving', '--accent', '::before'], ['attention', '--attn', ''],
    ['done', '--done', '::before'], ['failed', '--danger', '']] as const) {
    const rule = new RegExp(`\\.status\\.tone-${tone}${part}\\s*\\{[^}]*color:\\s*var\\(${token}\\)`);
    assert.match(css, rule, `${tone} draws ${part ? 'its mark' : 'its word'} in ${token}`);
  }
  for (const tone of ['moving', 'done']) {
    assert.doesNotMatch(css, new RegExp(`\\.status\\.tone-${tone}\\s*\\{[^}]*color:`),
      `a ${tone} word stays in the secondary ink`);
  }
  assert.match(css, /\.delivery\.tone-attention\s*\{[^}]*color:\s*var\(--attn\)/, 'an uncertain delivery reads amber');
  for (const file of await readdir(STYLES)) {
    if (file === 'tokens.css') continue;
    assert.doesNotMatch(await readFile(join(STYLES, file), 'utf8'), /monospace|ui-monospace/,
      `${file} uses var(--mono), not its own monospace stack`);
  }
});

test('a named menu button reads at the size of the choices beside it; only the ⋯ glyph is drawn larger', async () => {
  const css = await readFile(join(STYLES, 'primitives.css'), 'utf8');
  const sized = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, , rule]) => /font-size/.test(rule!))
    .flatMap(([, selectors]) => selectors!.split(',').map((selector) => selector.trim()));
  assert.ok(sized.includes('.overflow-trigger.icon-button'), 'the ⋯ glyph is drawn larger');
  assert.ok(!sized.includes('.overflow-trigger'), 'a named menu button keeps the text size of its row');
});

test('every ⋯ is a bare glyph in the secondary ink, on the desktop and the phone, until hovered', async () => {
  const css = await readFile(join(STYLES, 'primitives.css'), 'utf8');
  const rule = css.match(/\.overflow-trigger\.icon-button\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /color:\s*var\(--ink-2\)/, 'the secondary ink, as a ghost icon button is drawn');
  assert.match(rule, /background:\s*transparent/);
  assert.match(rule, /border-color:\s*transparent/);
  assert.match(css, /\.overflow-trigger\.icon-button:hover:not\(:disabled\)[^{]*\{[^}]*color:\s*var\(--ink\)/,
    'the full ink once hovered');
});

test('monospace is only for commands, codes, the policy JSON and technical values, never for words', async () => {
  const mono: string[] = [];
  for (const file of await readdir(STYLES)) {
    const css = await readFile(join(STYLES, file), 'utf8');
    for (const [, selectors, rule] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (/font-family:\s*var\(--mono\)/.test(rule!)) {
        mono.push(...selectors!.split(',').map((selector) => selector.replace(/\/\*[\s\S]*?\*\//g, '').trim()));
      }
    }
  }
  assert.deepEqual(mono.sort(),
    ['.extension-steps code', '.json-editor', '.lifecycle dd', '.pairing-code strong', '.technical-details dd', 'code',
      'pre'].sort());
});

test('the phone\'s own stylesheet gives no class a meaning the shared stylesheets already give it', async () => {
  /** Each class a stylesheet styles by itself, as a bare `.name` selector. */
  const bare = (css: string) => new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^{}]*\}/g)]
    .flatMap(([, selectors]) => selectors!.split(',').map((selector) => selector.trim()))
    .filter((selector) => /^\.[a-z][a-z0-9-]*$/.test(selector)));
  const phone = bare(await readFile(join(STYLES, 'remote.css'), 'utf8'));
  const shared = await readFile(join(RENDERER, 'styles.css'), 'utf8');
  for (const [, file] of shared.matchAll(/@import '\.\/styles\/([^']+)'/g)) {
    const both = [...bare(await readFile(join(STYLES, file!), 'utf8'))].filter((name) => phone.has(name));
    assert.deepEqual(both, [], `${file} and the phone's stylesheet both style ${both.join(', ')}`);
  }
});

test('the replay play head is a hollow ring, so the tick under it shows through', async () => {
  const css = await readFile(join(STYLES, 'stage.css'), 'utf8');
  const rule = css.match(/\.playhead\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /border:\s*2px solid var\(--accent\)/, 'an accent ring');
  assert.match(rule, /background:\s*transparent/, 'with nothing inside it');
});
