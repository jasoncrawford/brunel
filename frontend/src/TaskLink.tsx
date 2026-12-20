import type { ReactNode } from "react";
import { Link } from "react-router";
import { taskPath } from "./paths.ts";

/** Link to a task's detail page. Renders plain text if the repo is unknown, since a task can't be addressed without it. */
export default function TaskLink({ repo, taskId, children }: { repo: string | undefined; taskId: string; children: ReactNode }) {
  if (!repo) return <>{children}</>;
  return <Link to={taskPath(repo, taskId)}>{children}</Link>;
}
