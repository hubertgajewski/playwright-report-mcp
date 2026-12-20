import { expect, test } from '@playwright/test';
import { setTimeout as delay } from 'node:timers/promises';

test('passes on retry', async ({}, info) => {
  expect(info.retry).toBe(1);
  await delay(400);
});

test('runs concurrently', async ({}, info) => {
  await info.attach('source', { path: __filename });
  await delay(600);
});

test('last test', async () => {
  await delay(400);
});
