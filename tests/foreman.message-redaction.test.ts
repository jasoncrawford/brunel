import { describe, it, expect, beforeEach } from "vitest";
import { ForemanMessage } from "../src/foreman/models/foreman-message.js";
import { resetDb } from "./helpers/task.js";

beforeEach(() => {
  resetDb();
});

async function loggedPayload(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ForemanMessage.log({ direction: "sent", workerId: "redact-w1", taskId: null, repoId: null, msgType: "x", payload });
  const [msg] = await ForemanMessage.queryForWorker("redact-w1");
  return msg.payload;
}

describe("ForemanMessage.log redacts credentials", () => {
  it("masks the worker's GitHub token and worker secret from worker_hello", async () => {
    const payload = await loggedPayload({ type: "worker_hello", workerId: "redact-w1", githubToken: "ghp_secret", workerSecret: "s3cret" });
    expect(payload.githubToken).toBe("[token]");
    expect(payload.workerSecret).toBe("[token]");
    expect(payload.workerId).toBe("redact-w1");
  });

  it("masks the installation token inside githubAuth but keeps the other fields", async () => {
    const githubAuth = {
      token: "ghs_secret",
      expiresAt: "2026-12-20T21:00:00Z",
      bot: { login: "b[bot]", name: "b[bot]", email: "1+b[bot]@users.noreply.github.com" },
      supervisor: { login: "u", name: "u", email: "2+u@users.noreply.github.com" },
    };
    const payload = await loggedPayload({ type: "github_token", githubAuth });
    expect(payload.githubAuth).toEqual({ ...githubAuth, token: "[token]" });
    expect(JSON.stringify(payload)).not.toContain("ghs_secret");
  });

  it("does not mutate the caller's payload", async () => {
    const original = { type: "worker_hello", githubToken: "ghp_secret" };
    await loggedPayload(original);
    expect(original.githubToken).toBe("ghp_secret");
  });
});
