import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests against the full stack (Nginx gateway, three sync servers,
 * Postgres, Redis). Start it first:
 *
 *   docker compose --env-file e2e.env up -d --build --wait
 *   npm run test:e2e
 *
 * E2E_BASE_URL points somewhere else if needed.
 */
export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: 'results/e2e.json' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8080',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  outputDir: 'e2e/.output',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
