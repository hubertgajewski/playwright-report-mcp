import { test } from '@playwright/test';
import { recordExecution } from './execution';

/** Declares tests whose source location is this file, not the calling spec. */
export function declareSharedTests() {
  test('shared behavior', recordExecution);
  test.describe('Shared suite', () => {
    test('shared nested behavior', recordExecution);
  });
}
