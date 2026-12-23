/**
 * Diagnostics for the pagination tests' next-page (`?before=`) request.
 *
 * Once in a while in CI the next-page fetch starts but never settles (#1388,
 * #1481); the cause is still unknown. `trackNextPage` follows the request
 * through each stage so a failure says where it stalled: never sent by the
 * page, sent but never reached the route handler, handled but never
 * fulfilled, or fulfilled but never rendered. A `requestfailed` event for the
 * request is recorded and included in every failure message.
 */
import { expect, type Locator, type Page, type Route } from "@playwright/test";

export interface NextPageTracker {
  /** Fulfill the next-page request from a route handler, recording each stage. */
  fulfill(route: Route, json: unknown): Promise<void>;
  /**
   * Fail with a stage-specific message unless the request was sent, handled
   * and fulfilled, and `row` (a row from the next page) became visible.
   */
  expectRendered(row: Locator): Promise<void>;
}

/**
 * Matches the next-page request for the list served at `pathname`: the same
 * path with a `before` cursor. Pass it to `trackNextPage` and use it in the
 * spec's route handler to tell the next-page request from the first page.
 */
export function isNextPageOf(pathname: string): (url: URL) => boolean {
  return (url) => url.pathname === pathname && url.searchParams.has("before");
}

/** Start tracking before `page.goto()`, so the request can't be missed. */
export function trackNextPage(page: Page, isNextPageUrl: (url: URL) => boolean): NextPageTracker {
  const stages = { sent: false, handled: false, fulfilled: false };
  // requestfailed error text → count (the page may retry the request many times)
  const failures = new Map<string, number>();

  page.on("request", (req) => {
    if (isNextPageUrl(new URL(req.url()))) stages.sent = true;
  });
  page.on("requestfailed", (req) => {
    if (isNextPageUrl(new URL(req.url()))) {
      const error = req.failure()?.errorText ?? "unknown error";
      failures.set(error, (failures.get(error) ?? 0) + 1);
    }
  });

  // Runs one stage's check, adding any `requestfailed` reason to its failure message.
  const check = async (assertion: () => Promise<void>) => {
    try {
      await assertion();
    } catch (err) {
      if (err instanceof Error && failures.size) {
        const summary = [...failures].map(([error, count]) => `${error} (×${count})`).join("; ");
        err.message += `\nnext-page requestfailed: ${summary}`;
      }
      throw err;
    }
  };

  const expectSettled = async () => {
    await check(() =>
      expect.poll(() => stages.sent, { message: "page never sent the next-page request" }).toBe(true),
    );
    await check(() =>
      expect
        .poll(() => stages.handled, { message: "next-page request was sent but never reached the route handler" })
        .toBe(true),
    );
    await check(() =>
      expect
        .poll(() => stages.fulfilled, { message: "next-page route handler never finished fulfilling" })
        .toBe(true),
    );
  };

  return {
    async fulfill(route, json) {
      stages.handled = true;
      await route.fulfill({ json });
      stages.fulfilled = true;
    },
    async expectRendered(row) {
      await expectSettled();
      await check(() =>
        expect(row, "next-page response was fulfilled but its rows never rendered").toBeVisible(),
      );
    },
  };
}
