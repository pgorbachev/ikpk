import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.', testMatch: 'occurrence-start-time.browser.ts',
  globalSetup: './helpers/occurrence-start-time-global.ts',
  outputDir: '../test-results/occurrence-start-time', workers: 1,
  timeout: 20_000, expect: { timeout: 2_000 },
  use: { headless: true, viewport: { width: 1280, height: 900 } },
  projects: ['Asia/Nicosia', 'America/Los_Angeles', 'Asia/Tokyo'].map((timezoneId) => ({
    name: timezoneId.replace('/', '-'), use: { timezoneId },
  })),
});
