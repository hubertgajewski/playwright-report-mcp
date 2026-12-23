import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  projects: [
    { name: 'Desktop Chrome' },
    { name: 'Desktop Firefox', grepInvert: /@chrome-only/ },
    { name: 'mobile', testMatch: /checkout\.spec\.ts/ },
  ],
});
