import { describe, it, expect, vi, afterEach, type Mock } from "vitest";
import { execFile } from "node:child_process";
import { GithubToken } from "../src/agent/models/github-token.js";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

// execFile is heavily overloaded; the tests mock one call shape, so type the mock loosely.
const mockExecFile = vi.mocked(execFile) as unknown as Mock<(...args: any[]) => any>;

afterEach(() => {
  vi.resetAllMocks();
});

describe("GithubToken.resolve", () => {
  it("returns config token without calling gh CLI (highest priority)", async () => {
    const token = await new GithubToken({ githubToken: "config-token" }).resolve();
    expect(token).toBe("config-token");
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("falls back to gh CLI when config token is absent", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(null, { stdout: "ghp_cli_token\n", stderr: "" });
    });
    expect(await new GithubToken({}).resolve()).toBe("ghp_cli_token");
  });

  it("trims whitespace from CLI token output", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(null, { stdout: "  ghp_spaced  \n", stderr: "" });
    });
    expect(await new GithubToken({}).resolve()).toBe("ghp_spaced");
  });

  it("returns null when config token absent and gh CLI fails", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(new Error("not logged in"));
    });
    expect(await new GithubToken({}).resolve()).toBeNull();
  });

  it("returns null when config token absent and gh is not installed (ENOENT)", async () => {
    const err = Object.assign(new Error("not found"), { code: "ENOENT" });
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(err);
    });
    expect(await new GithubToken({}).resolve()).toBeNull();
  });

  it("returns null when config token absent and CLI output is empty", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(null, { stdout: "   ", stderr: "" });
    });
    expect(await new GithubToken({}).resolve()).toBeNull();
  });

  it("returns null when no config token and no gh CLI", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(new Error("gh not found"));
    });
    expect(await new GithubToken({}).resolve()).toBeNull();
  });

  it("gives up on gh auth token after a timeout, so a hung gh can't block a connect", async () => {
    mockExecFile.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
      cb(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }));
    });
    expect(await new GithubToken({}).resolve()).toBeNull();
    expect(mockExecFile).toHaveBeenCalledWith("gh", ["auth", "token"], expect.objectContaining({ timeout: expect.any(Number) }), expect.any(Function));
  });
});
