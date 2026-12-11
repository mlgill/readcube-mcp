import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import type { BrowserSelectionMetadata, SelectionSnapshot } from "../../src/selection.js";

export const selectionFixture = () => readFile(new URL("./selection.html", import.meta.url), "utf8");

/** Isolated real Chromium DOM. Every request is fulfilled locally: no account,
 * live service, existing profile or browser-state mock is involved. */
export async function selectionBrowser() {
  const browser = await chromium.launch();
  return {
    close: () => browser.close(),
    async capture(
      expression: string,
      html: string,
      url: string,
      metadata: BrowserSelectionMetadata,
    ): Promise<SelectionSnapshot> {
      const page = await browser.newPage();
      try {
        await page.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
        await page.goto(url);
        return await page.evaluate(`(${expression})(${JSON.stringify(metadata)})`);
      } finally {
        await page.close();
      }
    },
  };
}
