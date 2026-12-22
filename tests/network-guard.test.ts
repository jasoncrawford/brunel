import { describe, it, expect } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import { takeBlockedRequests } from "./helpers/network-guard.js";

describe("network guard (tests/setup.ts)", () => {
  it("rejects a fetch to a non-local host with a clear message, and records it", async () => {
    await expect(fetch("https://api.github.com/repos/o/r/issues/1")).rejects.toThrow(
      /Unit tests must not make network requests.*https:\/\/api\.github\.com\/repos\/o\/r\/issues\/1/,
    );
    // Drain what was recorded so this test's own afterEach check passes.
    expect(takeBlockedRequests()).toEqual(["GET https://api.github.com/repos/o/r/issues/1"]);
  });

  it("records the method of a blocked Request", async () => {
    await expect(fetch(new Request("https://example.com/x", { method: "POST" }))).rejects.toThrow();
    expect(takeBlockedRequests()).toEqual(["POST https://example.com/x"]);
  });

  it("allows requests to the tests' own local servers", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      for (const host of ["127.0.0.1", "localhost"]) {
        const res = await fetch(`http://${host}:${port}/`);
        expect(await res.text()).toBe("ok");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(takeBlockedRequests()).toEqual([]);
  });

  it("does not let a GitHub token from the environment reach tests", () => {
    for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "BRUNEL_GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
      expect(process.env[key], key).toBeUndefined();
    }
  });
});
