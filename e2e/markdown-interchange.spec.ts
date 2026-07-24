import { expect, test } from "@playwright/test";
import {
  cleanupAcceptanceData,
  createAcceptanceIdentity,
  registerAndVerify,
  requestEncryptedAuthApi,
} from "./support";

test.beforeEach(() => {
  cleanupAcceptanceData();
});

test.afterAll(() => {
  cleanupAcceptanceData();
});

test("imports complete Markdown without losing source or rendering unsafe HTML", async ({ page }) => {
  const identity = createAcceptanceIdentity("e2e-markdown");
  await registerAndVerify(page.context().request, identity);
  const login = await requestEncryptedAuthApi(page.context().request, {
    email: identity.email,
    purpose: "login",
    secrets: { password: identity.password },
  });
  expect(login.ok()).toBe(true);

  await page.goto("/");
  const titleInput = page.locator("textarea.document-title-input").first();
  await expect(titleInput).toBeVisible();

  const longLine = `unsafe-${"x".repeat(180)}`;
  const markdown = [
    "# Complete Markdown",
    "",
    "```mermaid",
    "flowchart TD",
    "  A --> B",
    "```",
    "",
    "Paragraph with $x^2$ and [^note].",
    "",
    "[^note]: Footnote content",
    "",
    `<div>${longLine}<script>alert(1)</script><iframe src=\"javascript:alert(2)\"></iframe></div>`,
    "",
  ].join("\n");

  await page.getByRole("button", { name: "Import Markdown" }).click();
  const dialog = page.getByRole("dialog", { name: "Import Markdown" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "complete.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(markdown, "utf8"),
  });
  await expect(dialog.getByRole("status").getByText("Complete Markdown")).toBeVisible();

  const importResponse = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === "POST"
      && new URL(response.url()).pathname.endsWith("/markdown-import")
      && response.status() === 201;
  });
  await dialog.getByRole("button", { name: "Import as new document" }).click();
  await importResponse;
  await expect(dialog).toBeHidden();
  await expect(titleInput).toHaveValue("Complete Markdown");

  await expect(page.getByText("Paragraph with $x^2$ and [^note].", { exact: true })).toBeVisible();
  const mermaidRow = page.locator(".block-row-markdown").first();
  await expect(mermaidRow).toHaveCount(1);
  await expect(mermaidRow.getByTestId("mermaid-preview").locator("svg")).toBeVisible();

  await mermaidRow.getByRole("tab").nth(1).click();
  await expect(mermaidRow.locator("textarea.markdown-source-editor")).toHaveValue(
    "```mermaid\nflowchart TD\n  A --> B\n```",
  );
  await mermaidRow.getByRole("tab").nth(0).click();
  await expect(mermaidRow.getByTestId("mermaid-preview").locator("svg")).toBeVisible();

  const article = page.locator("article.document");
  expect(await article.locator("script, iframe, object").count()).toBe(0);

  await page.waitForTimeout(1500);
  await expect(page.getByText("Paragraph with $x^2$ and [^note].", { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect(await article.locator(".markdown-source-preview").evaluateAll((elements) => elements.every((element) => {
    const style = window.getComputedStyle(element);
    return element.scrollWidth <= element.clientWidth && style.whiteSpace === "pre-wrap";
  }))).toBe(true);
});
