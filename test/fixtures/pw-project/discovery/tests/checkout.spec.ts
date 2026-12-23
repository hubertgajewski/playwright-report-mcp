import { test } from '@playwright/test';
import { recordExecution } from './execution';
import { declareSharedTests } from './shared';

test.describe('Checkout', () => {
  test('shows total', { tag: ['@smoke', '@cart'] }, recordExecution);
  test('applies discount', recordExecution);
});

for (const state of ['signed in', 'signed out']) {
  test.describe(state, () => {
    test.describe('Payment', () => {
      test('opens donate page', recordExecution);
    });
  });
}

declareSharedTests();
