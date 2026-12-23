import { test } from '@playwright/test';
import { recordExecution } from '../execution';
import { declareSharedTests } from '../shared';

test('shows avatar', { tag: '@smoke' }, recordExecution);
test('uses Chrome sync', { tag: '@chrome-only' }, recordExecution);

declareSharedTests();
