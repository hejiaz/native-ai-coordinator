import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Node strips types from .ts files but does not load .tsx; each view is transpiled with the app's JSX runtime.
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.tsx')) return nextLoad(url, context);
    const fileName = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(fileName, 'utf8'), {
      fileName,
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});

/**
 * Imports a renderer view module (`.tsx`) relative to this folder. Its exports are typed by the caller, since the
 * repository's type checks that read the tests do not all compile JSX.
 */
export async function importView<T>(relativePath: string): Promise<T> {
  return await import(new URL(relativePath, import.meta.url).href) as T;
}
