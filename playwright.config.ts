import { defineConfig, devices } from "@playwright/test";
import { BASE_URL, TEST_SERVER_PORT } from "./tests/browser/test-server.js";

export default defineConfig({
  testDir: "./tests/browser",
  globalSetup: "./tests/browser/global-setup.ts",
  timeout: 30_000,
  use: {
    baseURL: BASE_URL,
    headless: true,
    // Keep a trace of any failed test (CI uploads test-results/) so a stalled
    // request shows up in its network timeline (#1481).
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npx tsx tests/browser/server.ts",
    url: `${BASE_URL}/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    // PORT must be set before the process starts so dotenv (loaded inside
    // src/foreman.ts) does not override it with the value from .env.
    env: { PORT: String(TEST_SERVER_PORT) },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
