import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

function resolveChromiumLaunchOptions() {
  if (process.env.PLAYWRIGHT_CHROME_PATH && existsSync(process.env.PLAYWRIGHT_CHROME_PATH)) {
    return { executablePath: process.env.PLAYWRIGHT_CHROME_PATH };
  }
  // In CI (mcr.microsoft.com/playwright container) or when bundled Chromium is installed,
  // let Playwright use its bundled browser automatically.
  if (process.env.CI) {
    return {};
  }
  // Local macOS developer ergonomics: fall back to system Google Chrome if ms-playwright
  // browsers haven't been downloaded locally.
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const hasBundled = existsSync(`${process.env.HOME}/Library/Caches/ms-playwright`);
  if (process.platform === "darwin" && !hasBundled && existsSync(macChrome)) {
    return { executablePath: macChrome };
  }
  return {};
}

export default defineConfig({
  testDir: "./tests",
  timeout: 45_000,
  expect: {
    timeout: 12_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  use: {
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: resolveChromiumLaunchOptions(),
  },
});
