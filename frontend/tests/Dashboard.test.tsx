import { render, screen, act } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Dashboard from "../src/pages/Dashboard.tsx";
import type { LogEntry, AdminMessage } from "../src/types.ts";

// Capture useAdminWs callback so tests can trigger fake WS messages
let capturedHandler: ((msg: AdminMessage) => void) | null = null;

vi.mock("../src/hooks/useAdminWs.ts", () => ({
  useAdminWs: (handler: (msg: AdminMessage) => void) => {
    capturedHandler = handler;
  },
}));

vi.mock("../src/hooks/useConfig.ts", () => ({
  useConfig: () => ({ taskLabel: "brunel:ready" }),
}));

function renderDashboard() {
  return render(
    <MemoryRouter>
      <Dashboard />
    </MemoryRouter>
  );
}

const webhookEntry: LogEntry = {
  kind: "webhook",
  id: 1,
  timestamp: "2026-01-01T10:00:00.000Z",
  taskId: "42",
  workerId: null,
  summary: "issues/labeled #42",
};

describe("Dashboard", () => {
  beforeEach(() => {
    capturedHandler = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows empty state when no events", () => {
    renderDashboard();
    expect(screen.getByText("No events yet.")).toBeInTheDocument();
  });

  it("does not add events to log on snapshot messages", async () => {
    renderDashboard();
    act(() => {
      capturedHandler!({ type: "snapshot", tasks: [], workers: [] });
    });
    expect(screen.getByText("No events yet.")).toBeInTheDocument();
  });

  it("shows PR column header in tasks table", async () => {
    renderDashboard();
    act(() => {
      capturedHandler!({
        type: "snapshot",
        tasks: [{ taskId: "42", issueNumber: 42, title: "Fix bug", status: "assigned", assignedWorkerId: "w1" }],
        workers: [],
      });
    });
    expect(screen.getByText("PR")).toBeInTheDocument();
  });

  it("shows PR link when task has a prUrl", async () => {
    renderDashboard();
    act(() => {
      capturedHandler!({
        type: "snapshot",
        tasks: [{ taskId: "42", issueNumber: 42, title: "Fix bug", status: "assigned", prNumber: 7, prUrl: "https://github.com/test/repo/pull/7" }],
        workers: [],
      });
    });
    const link = screen.getByRole("link", { name: "#7" });
    expect(link).toHaveAttribute("href", "https://github.com/test/repo/pull/7");
  });

  it("links tasks and workers' current tasks to repo-scoped task URLs (issue #1320)", async () => {
    renderDashboard();
    act(() => {
      capturedHandler!({
        type: "snapshot",
        tasks: [
          { taskId: "38", issueNumber: 38, title: "Task A", status: "assigned", repo: "owner/repo-a" },
          { taskId: "38", issueNumber: 38, title: "Task B", status: "pending", repo: "owner/repo-b" },
        ],
        workers: [{ workerId: "w1", status: "assigned", repo: "owner/repo-a", currentTaskId: "38" }],
        repos: [],
      } as AdminMessage);
    });
    const hrefs = screen.getAllByRole("link", { name: "#38" }).map((l) => l.getAttribute("href"));
    expect(hrefs).toEqual([
      "/repos/owner/repo-a/tasks/38",
      "/repos/owner/repo-b/tasks/38",
      "/repos/owner/repo-a/tasks/38",
    ]);
  });

  it("shows dash when task has no prUrl", async () => {
    renderDashboard();
    act(() => {
      capturedHandler!({
        type: "snapshot",
        tasks: [{ taskId: "42", issueNumber: 42, title: "Fix bug", status: "pending" }],
        workers: [],
      });
    });
    // PR column should show "—" for tasks without a PR
    const cells = screen.getAllByText("—");
    expect(cells.length).toBeGreaterThan(0);
  });

  it("replaces existing events when a new initial_log arrives (reconnect)", async () => {
    const freshEntry: LogEntry = { kind: "webhook", id: 10, timestamp: "2026-01-02T00:00:00.000Z", taskId: null, workerId: null, summary: "new event after reconnect" };
    renderDashboard();

    act(() => {
      capturedHandler!({ type: "initial_log", entries: [webhookEntry] });
    });
    expect(screen.getByText("issues/labeled #42")).toBeInTheDocument();

    act(() => {
      capturedHandler!({ type: "initial_log", entries: [freshEntry] });
    });
    expect(screen.getByText("new event after reconnect")).toBeInTheDocument();
    expect(screen.queryByText("issues/labeled #42")).not.toBeInTheDocument();
  });

  it("does not fetch from /api/log on mount", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderDashboard();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/log");
  });

  it("shows repos install hint", () => {
    renderDashboard();
    expect(screen.getByText(/Install the/)).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Brunel Foreman GitHub app" });
    expect(link).toHaveAttribute("href", "https://github.com/apps/brunel-foreman");
  });

  it("shows tasks label hint with taskLabel", () => {
    renderDashboard();
    expect(screen.getByText(/Tag GitHub issues with/)).toBeInTheDocument();
    expect(screen.getByText("brunel:ready")).toBeInTheDocument();
  });

  it("shows workers start hint with brunel-agent link", () => {
    renderDashboard();
    expect(screen.getByText(/To start a worker/)).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "brunel-agent" });
    expect(link).toHaveAttribute("href", "https://www.npmjs.com/package/brunel-agent");
  });

  it("shows repos section even when repos list is empty", () => {
    renderDashboard();
    act(() => {
      capturedHandler!({ type: "snapshot", tasks: [], workers: [] });
    });
    expect(screen.getByText(/Repos \(0\)/)).toBeInTheDocument();
    expect(screen.getByText("No repos.")).toBeInTheDocument();
  });
});
