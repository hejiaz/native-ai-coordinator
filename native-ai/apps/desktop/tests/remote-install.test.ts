// The phone remote installs to the home screen from its web manifest; no service worker, so nothing is cached offline.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const PUBLIC = new URL('../renderer/remote/public/', import.meta.url);

interface ManifestIcon { src: string; sizes: string; type: string; purpose?: string }

async function pngSize(url: URL): Promise<string> {
  const bytes = await readFile(url);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', `${url.pathname} is a PNG`);
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
}

async function canvasColors(): Promise<string[]> {
  const tokens = await readFile(new URL('../renderer/styles/tokens.css', import.meta.url), 'utf8');
  const [, light, dark] = tokens.match(/--bg: light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\);/u) ?? [];
  return [light!, dark!];
}

test('the remote manifest opens the remote standalone, in its own scope, with its canvas colors', async () => {
  const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', PUBLIC), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest.name, 'Native AI Coordinator remote');
  assert.equal(manifest.short_name, 'Native AI');
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
  const [light] = await canvasColors();
  assert.equal(manifest.background_color, light);
  assert.equal(manifest.theme_color, light);
});

test('every manifest icon exists at its declared size, with a 192 and 512 icon and a maskable 512', async () => {
  const { icons } = JSON.parse(await readFile(new URL('manifest.webmanifest', PUBLIC), 'utf8')) as { icons: ManifestIcon[] };
  for (const icon of icons) {
    assert.equal(icon.type, 'image/png');
    assert.equal(await pngSize(new URL(icon.src, PUBLIC)), icon.sizes, icon.src);
  }
  const offered = icons.map(({ sizes, purpose = 'any' }) => `${sizes} ${purpose}`).sort();
  assert.deepEqual(offered, ['192x192 any', '512x512 any', '512x512 maskable']);
});

test('the remote page links the manifest, a 180px apple-touch icon, and a theme color for each scheme', async () => {
  const html = await readFile(new URL('../renderer/remote/index.html', import.meta.url), 'utf8');
  assert.match(html, /<link rel="manifest" href="\.\/manifest\.webmanifest" \/>/u);
  const touch = /<link rel="apple-touch-icon" href="\.\/([^"]+)" \/>/u.exec(html);
  assert.ok(touch, 'the page names an apple-touch icon');
  assert.equal(await pngSize(new URL(touch[1]!, PUBLIC)), '180x180');
  const [light, dark] = await canvasColors();
  assert.match(html, new RegExp(`<meta name="theme-color" media="\\(prefers-color-scheme: light\\)" content="${light}" />`, 'u'));
  assert.match(html, new RegExp(`<meta name="theme-color" media="\\(prefers-color-scheme: dark\\)" content="${dark}" />`, 'u'));
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="Native AI" \/>/u);
  assert.doesNotMatch(html, /serviceWorker/u, 'no service worker: a stale cached shell could drive stale commands');
});
