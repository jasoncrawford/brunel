import { useState, useEffect, useCallback } from "react";
import { useParams, Link } from "react-router";
import { useAdminWs } from "../hooks/useAdminWs.ts";
import { usePageTitle } from "../hooks/usePageTitle.ts";
import { useConfig } from "../hooks/useConfig.ts";
import type { Task, Worker, Repo, LogEntry, AdminMessage } from "../types.ts";
import { shortWorkerId } from "../../../shared/utils.ts";
import TaskLink from "../TaskLink.tsx";
import { taskKey } from "../paths.ts";

export default function RepoDetail() {
  const { owner, repo: repoName } = useParams<{ owner: string; repo: string }>();
  const fullName = `${owner}/${repoName}`;

  const [repo, setRepo] = useState<Repo | null>(null);
  usePageTitle(repo ? `${repo.fullName} \u2013 Brunel` : "Brunel");
  const { taskLabel } = useConfig();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [recentLog, setRecentLog] = useState<LogEntry[]>([]);

  useEffect(() => {
    fetch(`/api/repos/${fullName}`)
      .then((r) => r.json() as Promise<Repo>)
      .then((r) => {
        setRepo(r);
        return fetch(`/api/repos/${r.fullName}/log`);
      })
      .then((r) => r.json() as Promise<LogEntry[]>)
      .then((entries) => setRecentLog(entries.slice(0, 50)))
      .catch(console.error);
  }, [fullName]);

  const handleMessage = useCallback((msg: AdminMessage) => {
    if (msg.type === "snapshot") {
      const repoRecord = msg.repos.find((r) => r.fullName === fullName);
      if (repoRecord) {
        // Preserve extended REST-only fields (installation) that are absent from WS snapshots
        setRepo((prev) => ({ ...repoRecord, installation: prev?.installation }));
        const repoTasks = msg.tasks.filter((t) => t.repo === repoRecord.fullName);
        setTasks(repoTasks);
        setWorkers(msg.workers.filter((w) => w.repo === repoRecord.fullName));
      }
    } else if (msg.type === "log_event") {
      if (repo && msg.entry.repo === repo.fullName) {
        setRecentLog((prev) => [msg.entry, ...prev].slice(0, 50));
      }
    }
  }, [fullName, repo]);

  useAdminWs(handleMessage);

  return (
    <div>
      <h2>{repo ? repo.fullName : fullName}</h2>
      <p><Link to="/">← Dashboard</Link></p>

      {repo?.status === "new" && (
        <section style={{ marginBottom: "2rem", padding: "1rem", background: "var(--warn-bg)", border: "1px solid var(--warn-border)", borderRadius: "4px" }}>
          <strong>This repo is not yet activated.</strong>
          <p style={{ margin: "0.5rem 0 0" }}>
            No tasks will be assigned until the repo is activated. To activate it, run{" "}
            <code>brunel</code> in this repo — the worker will prompt you to activate on first connection.
          </p>
        </section>
      )}

      <section style={{ marginBottom: "2rem" }}>
        <h3>GitHub App</h3>
        {repo?.installation === undefined ? null : repo.installation === null ? (
          <p>Not installed</p>
        ) : (
          <p>
            Installed — <strong>{repo.installation.accountLogin}</strong>
            {" "}({repo.installation.accountType})
          </p>
        )}
      </section>

      <section>
        <h3>Tasks ({tasks.length})</h3>
        {tasks.length === 0 ? <p>No tasks.</p> : (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={th}>Issue</th>
                <th style={th}>Title</th>
                <th style={th}>Status</th>
                <th style={th}>Worker</th>
                <th style={th}>PR</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((t) => (
                <tr key={taskKey(t.repo, t.taskId)}>
                  <td style={td}><TaskLink repo={t.repo} taskId={t.taskId}>#{t.issueNumber}</TaskLink></td>
                  <td style={td}>{t.title}</td>
                  <td style={td}>{t.status}</td>
                  <td style={td}>{t.assignedWorkerId
                    ? <Link to={`/workers/${t.assignedWorkerId}`}>{shortWorkerId(t.assignedWorkerId)}</Link>
                    : "—"}</td>
                  <td style={td}>{t.prUrl
                    ? <a href={t.prUrl} target="_blank" rel="noreferrer">#{t.prNumber}</a>
                    : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p style={hint}>Tag <a href={`https://github.com/${fullName}/issues`} target="_blank" rel="noreferrer">GitHub issues</a> with <code>{taskLabel}</code> to assign them to workers.</p>
      </section>

      <section style={{ marginTop: "2rem" }}>
        <h3>Workers ({workers.filter((w) => w.status === "ready").length} ready · {workers.filter((w) => w.status === "assigned").length} assigned)</h3>
        {workers.length === 0 ? <p>No workers connected.</p> : (
          <ul>
            {workers.map((w) => (
              <li key={w.workerId}>
                <Link to={`/workers/${w.workerId}`}>{shortWorkerId(w.workerId)}</Link>
                {" — "}{w.status}
                {w.currentTaskId && <> working on <TaskLink repo={w.repo} taskId={w.currentTaskId}>#{w.currentTaskId}</TaskLink></>}
              </li>
            ))}
          </ul>
        )}
        <p style={hint}>To start a worker, run <code>brunel worker:start</code> in a repo (install <a href="https://www.npmjs.com/package/brunel-agent" target="_blank" rel="noreferrer">brunel-agent</a> first).</p>
      </section>

      <section style={{ marginTop: "2rem" }}>
        <h3>Recent Events</h3>
        {recentLog.length === 0 ? <p>No events yet.</p> : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: "monospace", fontSize: "0.85em" }}>
            <thead>
              <tr>
                <th style={th}>Time</th>
                <th style={th}>Kind</th>
                <th style={th}>Summary</th>
                <th style={th}>Task</th>
                <th style={th}>Worker</th>
              </tr>
            </thead>
            <tbody>
              {recentLog.map((e) => (
                <tr key={`${e.kind}-${e.id}`}>
                  <td style={td}>{new Date(e.timestamp).toLocaleTimeString()}</td>
                  <td style={td}>{e.kind}</td>
                  <td style={td}>{e.summary}</td>
                  <td style={td}>{e.taskId ? <TaskLink repo={e.repo} taskId={e.taskId}>#{e.taskId}</TaskLink> : "—"}</td>
                  <td style={td}>{e.workerId ? <Link to={`/workers/${e.workerId}`}>{shortWorkerId(e.workerId)}</Link> : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--border)", padding: "4px 8px" };
const td: React.CSSProperties = { padding: "4px 8px", borderBottom: "1px solid var(--border-subtle)" };
const hint: React.CSSProperties = { fontSize: "0.85em", color: "var(--muted)", marginTop: "0.5rem" };
