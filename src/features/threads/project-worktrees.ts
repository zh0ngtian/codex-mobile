import type { DesktopProjectMembership } from "../../../server/codex-projects";
import { assignedProjectCwd } from "../../../server/project-thread-list";

/** 展示归属独立于执行目录。 */
export type ProjectWorktrees = Record<string, string[]>;

export function projectCwdOf(thread: Record<string, any>): string {
  return String(thread.projectCwd ?? thread.cwd ?? "");
}

export function withProjectWorktree(thread: Record<string, any>, projects: ProjectWorktrees, membership?: DesktopProjectMembership) {
  const { projectCwd: _previous, ...record } = thread;
  if (thread.isProjectless === true) return record;
  const owner = assignedProjectCwd(thread, membership) ??
    Object.keys(projects).find(root => projects[root].includes(thread.cwd));
  return owner ? { ...record, projectCwd: owner } : record;
}
