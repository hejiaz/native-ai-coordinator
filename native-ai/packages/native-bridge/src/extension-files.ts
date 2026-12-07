import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

const BUILD_MODULE = 'build.js';

/** Names the source files, excluding the generated build literal and manifest registration projections. */
export async function extensionFilesDigest(directory: string): Promise<string> {
  const files: string[] = [];
  const visit = async (path: string): Promise<void> => {
    for (const entry of await fs.readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile()) files.push(relative(directory, child).split(sep).join('/'));
    }
  };
  await visit(directory);
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    if (file === BUILD_MODULE) continue;
    let content = await fs.readFile(join(directory, file));
    if (file === 'manifest.json') {
      const { version: _version, ...manifest } = JSON.parse(content.toString()) as Record<string, unknown>;
      const background = manifest.background as { service_worker: string };
      // The URL's structure is part of this build format; only its self-referential digest value is generated.
      background.service_worker = `${sourceWorker(background.service_worker)}?build=`;
      content = Buffer.from(JSON.stringify(manifest));
    }
    hash.update(`${file}\0${content.length}\0`).update(content);
  }
  return hash.digest('hex');
}

/**
 * Copies the extension the app bundles to `folder`, the one Chrome loads unpacked, unless it already holds that build,
 * and answers the build: the bundle's digest. Chrome keeps a folder of its own this way: replacing the app bundle never
 * empties what it loaded. The generated module names the code's build even when Chrome's manifest is newer than
 * its cached worker modules. Chrome's registration version is a projection of that same digest, so changed code
 * also changes the version Chrome uses to decide whether to register its worker. The worker URL names that same
 * build: if an old active registration survives a reload, Chrome must fetch a new graph instead of reusing it by URL.
 */
export async function publishExtension(bundled: string, folder: string): Promise<string> {
  const build = await extensionFilesDigest(bundled);
  const version = registrationVersion(build);
  const manifest = JSON.parse(await fs.readFile(join(bundled, 'manifest.json'), 'utf8')) as Record<string, unknown>;
  const background = manifest.background as { service_worker: string };
  const worker = `${sourceWorker(background.service_worker)}?build=${build}`;
  if (await isPublished(folder, build, version, worker)) return build;
  const next = `${folder}.next`;
  await fs.rm(next, { recursive: true, force: true });
  await fs.mkdir(dirname(folder), { recursive: true });
  await fs.cp(bundled, next, { recursive: true });
  const manifestPath = join(next, 'manifest.json');
  await fs.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version,
    background: { ...background, service_worker: worker },
  }, null, 2)}\n`);
  await fs.writeFile(join(next, BUILD_MODULE), `export const BUILD = "${build}";\n`);
  await fs.rm(folder, { recursive: true, force: true });
  await fs.rename(next, folder);
  return build;
}

/**
 * The manifest version published with `build`: Chrome accepts four 16-bit decimal components. This projection is not
 * the full build identity; the host compares it with the manifest version the running extension reports.
 */
export function registrationVersion(build: string): string {
  const parts = [0, 4, 8, 12].map((offset) => Number.parseInt(build.slice(offset, offset + 4), 16));
  return parts.some((part) => part !== 0) ? parts.join('.') : '0.0.0.1';
}

/** Only this publisher's generated suffix is excluded; the worker's source path remains part of the digest. */
function sourceWorker(worker: string): string {
  return worker.replace(/\?build=[0-9a-f]{64}$/, '');
}

/** The stamp alone cannot establish that the files and both generated registration fields are current. */
async function isPublished(folder: string, build: string, version: string, worker: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await fs.readFile(join(folder, 'manifest.json'), 'utf8'));
    return await publishedExtensionBuild(folder) === build &&
      manifest.version === version && manifest.background?.service_worker === worker &&
      await extensionFilesDigest(folder) === build;
  } catch {
    return false;
  }
}

/** Read the generated module as a literal, never execute code from the published folder in the host. */
export async function publishedExtensionBuild(folder: string): Promise<string | undefined> {
  try {
    const source = await fs.readFile(join(folder, BUILD_MODULE), 'utf8');
    return /^export const BUILD = "([0-9a-f]{64})";\n$/.exec(source)?.[1];
  } catch {
    return undefined;
  }
}
