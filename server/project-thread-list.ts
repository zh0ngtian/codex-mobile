import type { DesktopProjectMembership } from "./codex-projects.js";
import { isThreadRunning, isVisibleThread } from "./thread-visibility.js";

type ThreadRecord = Record<string, any>;

interface ProjectThreadClient {
  readonly projectWorktrees?: Record<string, string[]>;
  readonly projectMembership?: DesktopProjectMembership;
  request(method: "thread/list", params: Record<string, unknown>): Promise<any>;
}

export interface ThreadListResponse {
  data: ThreadRecord[];
  nextCursor?: string | null;
}

export type ProjectThreadPage = Awaited<ReturnType<typeof loadProjectThreadRecords>>;
export const PROJECT_THREAD_BATCH_SIZE = 5;
export const PROJECTLESS_GROUP_ID = "codex-mobile://projectless";

export function assignedProjectCwd(thread: Record<string, any>, membership?: DesktopProjectMembership) {
  if (!membership || thread.isProjectless === true) return undefined;
  if (typeof thread.projectId === "string" && Object.hasOwn(membership.byProjectId, thread.projectId)) {
    return membership.byProjectId[thread.projectId];
  }
  if (typeof thread.id === "string" && Object.hasOwn(membership.byThreadId, thread.id)) {
    return membership.byThreadId[thread.id];
  }
  return undefined;
}

export function isListableThread(thread: ThreadRecord) {
  return isVisibleThread(thread) && thread.archived !== true &&
    !(typeof thread.path === "string" && /(?:^|[\\/])archived_sessions(?:[\\/]|$)/.test(thread.path));
}

export function threadTimestamp(thread: ThreadRecord) {
  // 恢复会话会更新 updatedAt；最近任务排序使用只在任务开始时推进的 recencyAt。
  return Number(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt ?? 0);
}

export function dedupeThreadsById(threads: ThreadRecord[]) {
  // 同批稀疏摘要不能抹掉已确认的子会话身份。
  const hiddenIds = new Set(threads.filter((thread) => !isVisibleThread(thread))
    .map((thread) => String(thread.id ?? "").trim()));
  const unique = new Map<string, ThreadRecord>();
  const unidentified: ThreadRecord[] = [];
  for (const thread of threads) {
    const id = String(thread.id ?? "").trim();
    if (!isVisibleThread(thread) || (id && hiddenIds.has(id))) continue;
    if (!id) {
      unidentified.push(thread);
      continue;
    }
    const current = unique.get(id);
    // 排序时间不决定元数据新鲜度，同一会话仍保留最新快照。
    if (
      !current ||
      Number(thread.updatedAt ?? thread.createdAt ?? 0) >
        Number(current.updatedAt ?? current.createdAt ?? 0)
    ) {
      unique.set(id, thread);
    }
  }
  return [...unique.values(), ...unidentified].sort(
    (left, right) => threadTimestamp(right) - threadTimestamp(left),
  );
}

export async function loadProjectThreadRecords(
  client: ProjectThreadClient,
  cwd: string,
  cursor?: string | null,
  excludedThreadIds: Set<string> = new Set(),
  fixedExcludedThreadIds: Set<string> = excludedThreadIds,
) {
  let threads: ThreadRecord[] = [];
  const seenCursors = new Set<string>(cursor ? [cursor] : []);
  let nextCursor = cursor ?? null;
  const membership = client.projectMembership;
  const extraRoots = membership && Object.hasOwn(membership.extraRoots, cwd) ? membership.extraRoots[cwd] : [];
  const worktrees = client.projectWorktrees ?? {};
  const ownRoots = [cwd, ...(worktrees[cwd] ?? [])];
  const queryRoots = [...new Set([
    ...ownRoots,
    ...extraRoots.flatMap(root => [root, ...(worktrees[root] ?? [])]),
  ])];
  while (true) {
    const limit = PROJECT_THREAD_BATCH_SIZE - threads.length;
    const result: ThreadListResponse = await client.request("thread/list", {
      limit,
      cwd: queryRoots.length > 1 ? queryRoots : cwd,
      sortKey: "recency_at",
      useStateDbOnly: true,
      ...(nextCursor ? { cursor: nextCursor } : {}),
    });
    const eligible = result.data.filter((thread) => {
      if (!isListableThread(thread)) return false;
      const assigned = assignedProjectCwd(thread, membership);
      if (assigned ? assigned !== cwd : extraRoots.length > 0 && !ownRoots.includes(thread.cwd)) return false;
      const id = String(thread.id);
      return !excludedThreadIds.has(id) || (isThreadRunning(thread.status) && !fixedExcludedThreadIds.has(id));
    });
    threads = dedupeThreadsById([...threads, ...eligible]);
    nextCursor = result.nextCursor ?? null;
    if (nextCursor && seenCursors.has(nextCursor)) {
      return { threads, hasMore: false, nextCursor: null };
    }
    // 子会话、主动关注及空闲未读不占本批名额；运行会话与空闲共同计数。
    if (!nextCursor ||
      (!excludedThreadIds.size && eligible.length === result.data.length) ||
      threads.length >= PROJECT_THREAD_BATCH_SIZE) {
      return {
        threads,
        hasMore: nextCursor
          ? true
          : result.nextCursor === null
            ? false
            : result.data.length >= limit,
        nextCursor,
      };
    }
    seenCursors.add(nextCursor);
  }
}
