import { defineConfig, type ReporterDescription } from '@playwright/test';

const reporter = (process.env.FIXTURE_REPORTERS ?? 'list,json')
  .split(',')
  .map((name): ReporterDescription =>
    name === 'json' ? ['json', { outputFile: 'test-results/results.json' }] : [name]
  );

export default defineConfig({ fullyParallel: true, outputDir: './test-results', reporter });
