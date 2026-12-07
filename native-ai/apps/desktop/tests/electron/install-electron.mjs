#!/usr/bin/env node
// Unpacks an Electron release zip for the real-Electron tests, only when it is the release the lock file pins: its
// name must be that version's, and its SHA-256 the one the pinned electron package lists for it (the package whose
// own integrity package-lock.json pins). It downloads nothing; fetch the zip from the Electron release yourself.
//   node install-electron.mjs <electron-vX.Y.Z-platform-arch.zip> <empty or new directory>
// It prints the binary to set as ELECTRON_PATH.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const PACKAGE = new URL('../../../../node_modules/electron/', import.meta.url);
const LOCK = new URL('../../../../package-lock.json', import.meta.url);

/** The binary inside an unpacked release for `platform`. */
const BINARY = { darwin: 'Electron.app/Contents/MacOS/Electron', linux: 'electron' };

export function verifyRelease(zip) {
  const { version } = JSON.parse(readFileSync(new URL('package.json', PACKAGE), 'utf8'));
  const pinned = JSON.parse(readFileSync(LOCK, 'utf8')).packages['node_modules/electron'].version;
  if (version !== pinned) throw new Error(`the installed electron package is ${version}; the lock file pins ${pinned}`);
  const name = basename(zip);
  const expected = JSON.parse(readFileSync(new URL('checksums.json', PACKAGE), 'utf8'))[name];
  if (!name.startsWith(`electron-v${pinned}-`) || !expected) {
    throw new Error(`${name} is not a release zip of the pinned Electron ${pinned}`);
  }
  const actual = createHash('sha256').update(readFileSync(zip)).digest('hex');
  if (actual !== expected) throw new Error(`${name} has SHA-256 ${actual}; the pinned release has ${expected}`);
  return name;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const [zip, directory] = process.argv.slice(2);
  if (!zip || !directory) throw new Error('usage: install-electron.mjs <release zip> <empty or new directory>');
  verifyRelease(zip);
  mkdirSync(directory, { recursive: true });
  if (readdirSync(directory).length > 0) throw new Error(`${directory} is not empty`);
  execFileSync('unzip', ['-q', zip, '-d', directory], { stdio: 'inherit' });
  const binary = BINARY[process.platform];
  if (!binary) throw new Error(`no Electron binary layout is known for ${process.platform}`);
  process.stdout.write(`${join(resolve(directory), binary)}\n`);
}
