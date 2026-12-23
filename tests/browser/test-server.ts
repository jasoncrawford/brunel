/**
 * The specs' side of the shared browser test server (`server.ts`).
 *
 * One definition of the server's address and of each call the specs make to
 * it: real GitHub-style webhooks on `/webhook`, and the test-only `/test/*`
 * endpoints. `playwright.config.ts` takes its `baseURL` and port from here too.
 */

export const TEST_SERVER_PORT = 14567;
export const BASE_URL = `http://localhost:${TEST_SERVER_PORT}`;

/** POST a GitHub-style webhook payload to the foreman's /webhook endpoint. */
export async function postWebhook(name: string, payload: object): Promise<void> {
  const res = await fetch(`${BASE_URL}/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-github-event": name,
      "x-github-delivery": `test-${Date.now()}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Webhook POST failed: ${res.status}`);
}

/**
 * Link a GitHub App installation to a repo via the test endpoint. Never use the
 * shared `owner/repo` (see "Browser tests" in docs/testing.md).
 */
export async function linkInstallation(fullName: string, accountLogin: string): Promise<void> {
  const res = await fetch(`${BASE_URL}/test/link-installation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fullName, accountLogin, accountType: "Organization" }),
  });
  if (!res.ok) throw new Error(`link-installation failed: ${res.status}`);
}

/** Connect a mock idle worker via the test endpoint; returns its workerId. */
export async function connectWorker(): Promise<string> {
  const res = await fetch(`${BASE_URL}/test/connect-worker`, { method: "POST" });
  if (!res.ok) throw new Error(`connect-worker failed: ${res.status}`);
  const { workerId } = (await res.json()) as { workerId: string };
  return workerId;
}

/** Disconnect a mock worker via the test endpoint. */
export async function disconnectWorker(workerId: string): Promise<void> {
  await fetch(`${BASE_URL}/test/workers/${workerId}`, { method: "DELETE" });
}
