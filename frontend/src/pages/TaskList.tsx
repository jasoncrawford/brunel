import { useState, useEffect, useCallback } from "react";
import { Link, useSearchParams } from "react-router";
import { useAdminWs } from "../hooks/useAdminWs.ts";
import { usePageTitle } from "../hooks/usePageTitle.ts";
import type { AdminMessage, Task, TaskStatus } from "../types.ts";
import { shortWorkerId } from "../../../shared/utils.ts";
import TaskLink from "../TaskLink.tsx";
import { taskKey } from "../paths.ts";

export default function TaskList() {
  usePageTitle("Tasks \u2013 Brunel");
  const [searchParams, setSearchParams] = useSearchParams();
  const statusFilter = (searchParams.get("status") ?? "all") as "all" | TaskStatus;
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const url = statusFilter === "all" ? "/api/tasks" : `/api/tasks?status=${statusFilter}`;
    setLoading(true);
    fetch(url)
      .then((r) => r.json() as Promise<Task[]>)
      .then((data) => { setTasks(data); setLoading(false); })
      .catch((err) => { console.error(err); setLoading(false); });
  }, [statusFilter]);

  const handleMessage = useCallback((msg: AdminMessage) => {
    if (msg.type === "snapshot") {
      const statusMap = new Map(msg.tasks.map((t) => [taskKey(t.repo, t.taskId), t.status]));
      setTasks((prev) => prev.map((row) => {
        const newStatus = statusMap.get(taskKey(row.repo, row.taskId));
        return newStatus && newStatus !== row.status ? { ...row, status: newStatus } : row;
      }));
    }
  }, []);

  useAdminWs(handleMessage);

  function setFilter(s: "all" | TaskStatus) {
    if (s === "all") setSearchParams({});
    else setSearchParams({ status: s });
  }

  return (
    <div>
      <h2>Tasks</h2>

      <div style={{ marginBottom: "1rem" }}>
        {(["all", "pending", "blocked", "assigned", "pushed", "merged", "closed", "complete"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setFilter(s)}
            style={{
              marginRight: "0.5rem",
              fontWeight: statusFilter === s ? "bold" : "normal",
              textDecoration: statusFilter === s ? "underline" : "none",
              background: "none",
              border: "1px solid var(--border)",
              cursor: "pointer",
              padding: "2px 8px",
            }}
          >
            {s}
          </button>
        ))}
      </div>

      {loading ? <p>Loading…</p> : tasks.length === 0 ? <p>No tasks.</p> : (
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={th}>Issue</th>
              <th style={th}>Repo</th>
              <th style={th}>Title</th>
              <th style={th}>Status</th>
              <th style={th}>Worker</th>
              <th style={th}>PR</th>
              <th style={th}>Created</th>
              <th style={th}>Completed</th>
              <th style={th}>Tokens / Cost</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={taskKey(t.repo, t.taskId)}>
                <td style={td}><TaskLink repo={t.repo} taskId={t.taskId}>#{t.issueNumber}</TaskLink></td>
                <td style={td}>{t.repo ?? "—"}</td>
                <td style={td}>{t.title}</td>
                <td style={td}>{t.status}</td>
                <td style={td}>{t.assignedWorkerId
                  ? <Link to={`/workers/${t.assignedWorkerId}`}>{shortWorkerId(t.assignedWorkerId)}</Link>
                  : "—"}</td>
                <td style={td}>{t.prUrl
                  ? <a href={t.prUrl} target="_blank" rel="noreferrer">#{t.prNumber}</a>
                  : "—"}</td>
                <td style={td}>{t.createdAt ? new Date(t.createdAt).toLocaleString() : "—"}</td>
                <td style={td}>{t.completedAt ? new Date(t.completedAt).toLocaleString() : "—"}</td>
                <td style={td}>{fmtStats(t)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--border)", padding: "4px 8px" };
const td: React.CSSProperties = { padding: "4px 8px", borderBottom: "1px solid var(--border-subtle)" };

function fmtStats(t: Task): string {
  if (t.inputTokens == null && t.outputTokens == null) return "—";
  const inK = ((t.inputTokens ?? 0) / 1000).toFixed(1);
  const outK = ((t.outputTokens ?? 0) / 1000).toFixed(1);
  const cost = t.costUsd != null ? ` · $${t.costUsd.toFixed(4)}` : "";
  return `${inK}k in / ${outK}k out${cost}`;
}
