import { describe, it, expect, vi, afterEach, beforeEach, type Mock } from "vitest";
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

describe("GithubToken: recovering from a rejected token", () => {
  const ghReturns = (token: string) => mockExecFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
    cb(null, { stdout: `${token}\n`, stderr: "" });
  });
  let savedEnv: { GITHUB_TOKEN?: string; GH_TOKEN?: string };
  beforeEach(() => {
    savedEnv = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("falls back to gh once the configured token has been rejected", async () => {
    ghReturns("ghp_cli");
    const source = new GithubToken({ githubToken: "env-token" });
    source.reject("env-token");
    expect(await source.resolve()).toBe("ghp_cli");
  });

  it("keeps using the configured token if a different token was rejected", async () => {
    const source = new GithubToken({ githubToken: "env-token" });
    source.reject("some-other-token");
    expect(await source.resolve()).toBe("env-token");
  });

  it("asks gh for its own login, not the GITHUB_TOKEN/GH_TOKEN it would otherwise report", async () => {
    process.env.GITHUB_TOKEN = "env-token";
    process.env.GH_TOKEN = "env-token";
    ghReturns("ghp_cli");
    await new GithubToken({}).resolve();
    const env = mockExecFile.mock.calls[0][2].env as NodeJS.ProcessEnv;
    expect(env).toBeDefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("set() makes a token the one resolved, ahead of the configured token", async () => {
    const source = new GithubToken({ githubToken: "env-token" });
    source.set("pasted-token");
    expect(await source.resolve()).toBe("pasted-token");
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("set() puts the token in GITHUB_TOKEN, so gh run by the agent uses it", () => {
    delete process.env.GH_TOKEN;
    new GithubToken({}).set("pasted-token");
    expect(process.env.GITHUB_TOKEN).toBe("pasted-token");
    expect(process.env.GH_TOKEN).toBeUndefined();
  });

  it("set() also replaces GH_TOKEN, which gh prefers, if it is set", () => {
    process.env.GH_TOKEN = "old-token";
    new GithubToken({}).set("pasted-token");
    expect(process.env.GH_TOKEN).toBe("pasted-token");
    expect(process.env.GITHUB_TOKEN).toBe("pasted-token");
  });

  it("reject() clears GITHUB_TOKEN/GH_TOKEN holding the rejected token, so the agent's gh and git use gh's login", () => {
    process.env.GITHUB_TOKEN = "env-token";
    process.env.GH_TOKEN = "env-token";
    new GithubToken({ githubToken: "env-token" }).reject("env-token");
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
    expect(process.env.GH_TOKEN).toBeUndefined();
  });

  it("reject() leaves an environment variable that holds a different token", () => {
    process.env.GITHUB_TOKEN = "env-token";
    process.env.GH_TOKEN = "other-token";
    new GithubToken({ githubToken: "env-token" }).reject("env-token");
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
    expect(process.env.GH_TOKEN).toBe("other-token");
  });

  it("reject() of a pasted token clears it from the environment set() put it in", () => {
    delete process.env.GH_TOKEN;
    const source = new GithubToken({});
    source.set("pasted-token");
    source.reject("pasted-token");
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
  });

  it("falls back to gh if a pasted token is rejected too", async () => {
    ghReturns("ghp_cli");
    const source = new GithubToken({ githubToken: "env-token" });
    source.reject("env-token");
    source.set("pasted-token");
    expect(await source.resolve()).toBe("pasted-token");
    source.reject("pasted-token");
    expect(await source.resolve()).toBe("ghp_cli");
  });
});
