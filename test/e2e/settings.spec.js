"use strict";

const { test, expect } = require("@playwright/test");
const { PORT, ACCOUNT_MANAGER_URL } = require("./constants");

test.beforeEach(async ({ page }) => {
  await page.goto("./");
  await page.waitForSelector('[data-testid="screen-main"]');
  await page.click("button[data-tab='settings']");
  await expect(page.locator('[data-testid="tab-settings"]')).toBeVisible();
});

test("settings tab shows theme section", async ({ page }) => {
  await expect(page.locator(".settings-title:has-text('Theme')")).toBeVisible();
});

// Theme persistence helpers. The shared beforeEach has already loaded the app
// and opened Settings; these helpers re-seed storage and reload from there.

async function seedStoredTheme(page, value) {
  await page.addInitScript((theme) => {
    window.localStorage.setItem("theme", theme);
  }, value);
  await page.reload();
  await reopenSettings(page);
}

async function clearStoredTheme(page) {
  await page.addInitScript(() => {
    window.localStorage.removeItem("theme");
  });
  await page.reload();
  await reopenSettings(page);
}

async function reopenSettings(page) {
  await page.waitForSelector('[data-testid="screen-main"]');
  await page.click("button[data-tab='settings']");
  await expect(page.locator('[data-testid="tab-settings"]')).toBeVisible();
}

function storedTheme(page) {
  return page.evaluate(() => window.localStorage.getItem("theme"));
}

test("legacy stored theme 'light' migrates to paper-violet", async ({ page }) => {
  await seedStoredTheme(page, "light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "violet");
  await expect.poll(() => storedTheme(page)).toBe("paper-violet");
});

test("clicking the Forest swatch applies and persists paper-forest", async ({ page }) => {
  await seedStoredTheme(page, "paper-violet");
  await page.locator(".scheme-swatch:has-text('Forest')").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "forest");
  await expect.poll(() => storedTheme(page)).toBe("paper-forest");
});

for (const { colorScheme, family, scheme } of [
  { colorScheme: "dark", family: "aurora", scheme: "nebula" },
  { colorScheme: "light", family: "paper", scheme: "violet" },
]) {
  test(`default theme follows ${colorScheme} colour scheme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await clearStoredTheme(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", family);
    await expect(page.locator("html")).toHaveAttribute("data-scheme", scheme);
  });
}

test("clicking the active family's theme card keeps its scheme", async ({ page }) => {
  await seedStoredTheme(page, "paper-forest");
  await page.locator(".theme-card:has-text('Paper')").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "paper");
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "forest");
});

test("settings tab shows Connect Claude section", async ({ page }) => {
  await expect(page.locator(".settings-title:has-text('Connect Claude')")).toBeVisible();
  await expect(page.locator("text=MCP endpoint")).toBeVisible();
});

test("settings tab shows account manager link", async ({ page }) => {
  await expect(page.locator(".settings-title:has-text('Account')")).toBeVisible();
  // Either shows a link to account manager or an info message about ACCOUNT_MANAGER_URL.
  // Use .or() so the assertion retries until one of the two stable states renders.
  await expect(
    page.locator("a:has-text('Open Account Manager')").or(page.getByText("ACCOUNT_MANAGER_URL"))
  ).toBeVisible();
});

test("settings tab shows logout button", async ({ page }) => {
  await expect(page.locator('[data-testid="logout-btn"]')).toBeVisible();
});

test("logout leaves the main app", async ({ page }) => {
  await page.click('[data-testid="logout-btn"]');
  await page.waitForURL(
    url => !url.href.includes(`localhost:${PORT}/gamebacklog`) || url.href.includes("/auth/login"),
    { timeout: 10000 }
  );
  await expect(page.locator('[data-testid="screen-main"]')).toHaveCount(0);
});
