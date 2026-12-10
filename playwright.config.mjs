import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', testMatch: '**/*.spec.mjs', timeout: 60_000, workers: 1,
  use: { baseURL: 'http://127.0.0.1:8789', channel: 'msedge', headless: true },
});
