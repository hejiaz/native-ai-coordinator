import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export default async function* executedTestReporter(source) {
  const sourceHashes = new Map();
  for await (const event of source) {
    if (!['test:pass', 'test:fail'].includes(event.type)) continue;
    const { file, name, skip, todo } = event.data;
    if (typeof file !== 'string' || typeof name !== 'string') continue;
    const status = event.type === 'test:fail'
      ? 'failed'
      : todo
        ? 'todo'
        : skip
          ? 'skipped'
          : 'passed';
    let sourceSha256 = sourceHashes.get(file);
    if (!sourceSha256) {
      sourceSha256 = createHash('sha256').update(await readFile(file)).digest('hex');
      sourceHashes.set(file, sourceSha256);
    }
    yield `${JSON.stringify({ file, name, status, sourceSha256 })}\n`;
  }
}
