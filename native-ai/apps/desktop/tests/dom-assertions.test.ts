import assert from 'node:assert/strict';
import { dirname, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURE = `${desktop}/tests/node-assertions.fixture.ts`;

/**
 * Whether a value of `type` can hold a page node, itself or in a list. assert describes a failing value with
 * util.inspect at depth 1000, getters included, and a linkedom node links to the rest of its document, so a failing
 * assertion handed a node never finishes and grows without bound.
 */
function holdsNode(type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  return (type.isUnion() ? type.types : [type]).some((part) => {
    if ((part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) === 0) return false;
    const item = part.getNumberIndexType();
    return part.getProperty('ownerDocument') !== undefined || (item !== undefined && holdsNode(item, seen));
  });
}

const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

/** Each assert argument in `files` that can hold a page node or compares nodes, as `file:line: code`. */
function nodeAssertions(program: ts.Program, files: readonly string[]): string[] {
  const checker = program.getTypeChecker();
  const isNode = (node: ts.Node) => holdsNode(checker.getTypeAtLocation(node));
  const comparesNodes = (node: ts.Node): boolean => (ts.isBinaryExpression(node)
    && EQUALITY.has(node.operatorToken.kind) && (isNode(node.left) || isNode(node.right)))
    || (ts.forEachChild(node, comparesNodes) ?? false);
  const found: string[] = [];
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const visit = (node: ts.Node): void => {
      const callee = ts.isCallExpression(node) ? node.expression : undefined;
      const owner = callee && ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
      if (ts.isCallExpression(node) && owner && ts.isIdentifier(owner) && owner.text === 'assert') {
        for (const argument of node.arguments.filter((each) => isNode(each) || comparesNodes(each))) {
          const line = source.getLineAndCharacterOfPosition(argument.getStart(source)).line + 1;
          found.push(`${relative(desktop, file)}:${line}: ${argument.getText(source)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

test('no desktop test hands a page node to an assertion, nor compares nodes inside one: each asserts on a boolean '
  + 'or on text', () => {
  const config = ts.getParsedCommandLineOfConfigFile(`${desktop}/tsconfig.json`, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  })!;
  const files = config.fileNames.filter((file) => file.startsWith(`${desktop}/tests/`));
  assert.ok(files.includes(FIXTURE) && files.some((file) => file.endsWith('/team-stage.test.ts')),
    'the scan reads the rendered-view tests and its own examples');
  const program = ts.createProgram(files, { ...config.options, noEmit: true });
  assert.deepEqual(nodeAssertions(program, [FIXTURE]).map((entry) => entry.replace(/^[^:]+:\d+: /, '')), [
    'page.find(\'.dialog\')', 'page.root.querySelector(\'button\')', 'panel()', 'field',
    '[...page.root.querySelectorAll(\'li\')]', 'page.root.querySelectorAll(\'li\')',
    'activeElement() === page.find(\'button\')',
  ], 'the scan finds each way a node reaches an assertion, and leaves booleans and text alone');
  assert.deepEqual(nodeAssertions(program, files.filter((file) => file !== FIXTURE)), []);
});
