// Tasks are always scoped to a repo: task IDs are only unique within a repo,
// so anything that identifies a task (URLs, React keys, lookups) must include the repo.

/** Dashboard URL for a task. */
export function taskPath(repo: string, taskId: string): string {
  return `/repos/${repo}/tasks/${taskId}`;
}

/** Globally unique key for a task, e.g. for React keys or maps spanning repos. */
export function taskKey(repo: string | undefined, taskId: string): string {
  return `${repo ?? ""}#${taskId}`;
}
