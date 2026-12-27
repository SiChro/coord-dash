import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAmount } from '../src/format.ts';

test('two digits of cents', () => {
  assert.equal(formatAmount(1234), '12.34 €');
});
