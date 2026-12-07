import assert from 'node:assert/strict';

import { activeElement, isFocused, type Mounted, text } from './dom.ts';

/**
 * Each way a page node can reach an assertion, which the scan in dom-assertions.test.ts must find, beside the boolean
 * and text forms it must leave alone. The scan reads this file; nothing runs it.
 */
export function handsNodesToAssert(page: Mounted): void {
  const panel = () => page.find('aside');
  const field = page.find('textarea') as NonNullable<ReturnType<Mounted['find']>> & { value: string };
  assert.equal(page.find('.dialog'), undefined);
  assert.equal(page.root.querySelector('button'), null);
  assert.ok(panel());
  assert.ok(field);
  assert.deepEqual([...page.root.querySelectorAll('li')], []);
  assert.deepEqual(page.root.querySelectorAll('li'), []);
  assert.ok(activeElement() === page.find('button'));
  assert.equal(page.has('.dialog'), false);
  assert.ok(isFocused(page.find('button')));
  assert.equal(text(page.find('h2')), 'Title');
  assert.equal(field.value, '');
}
