import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 30000,
  retries: 0,
  use: {
    baseURL: 'http://127.0.0.1:4171',
  },
  webServer: {
    command: 'npx tsx server.ts',
    url: 'http://127.0.0.1:4171/api/health',
    reuseExistingServer: false,
    timeout: 45000,
    env: {
      PORT: '4171',
      NODE_ENV: 'development',
      INNOVA_JWT_SECRET: 'playwright_engine_isolated_test_secret_64bytes_0123456789abcdef01',
      STRIPE_WEBHOOK_SECRET: 'whsec_playwright_engine_test_secret_987654321',
      FIREBASE_PROJECT_ID: '',
      FIREBASE_CLIENT_EMAIL: '',
      FIREBASE_PRIVATE_KEY: '',
    },
  },
});
