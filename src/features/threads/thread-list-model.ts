import { titleOf, type DisplayRecord } from "../../ui/app-display";
import { isThreadRunning } from "../../ui/conversation";
import { t } from "../../i18n";
import { PROJECTLESS_GROUP_ID } from "../../app-server/thread-list-loader";
import { isVisibleThread } from "./thread-visibility";
import { pathBasename } from "../../lib/path-basename";
import { projectCwdOf } from "./project-worktrees";

export interface ThreadSource {
  id: string;
  name: string;
}

export interface AggregatedThreadItem extends DisplayRecord {
  backendId: string;
  backendName: string;
  threadId: string;
  projectName: string;
  timestamp: number;
  pinned: boolean;
  unread: boolean;
  sidechatRunning?: boolean;
  sidechatUnread?: boolean;
  thread: DisplayRecord;
}

export interface ProjectThreadGroup {
  cwd: string;
  projectName: string;
  threads: AggregatedThreadItem[];
}

export function projectNameOf(thread: DisplayRecord) {
  if (thread.isProjectless === true || thread.cwd === PROJECTLESS_GROUP_ID) {
    return t("无项目");
  }
  const cwd = projectCwdOf(thread).trim();
  return pathBasename(cwd) || t("未识别项目");
}

function threadTimestamp(thread: DisplayRecord) {
  // 恢复会话会更新 updatedAt；最近任务排序使用只在任务开始时推进的 recencyAt。
  return Number(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt ?? 0);
}

export function aggregateThreads(
  backends: ThreadSource[],
  threadsByBackend: Record<string, DisplayRecord[]>,
  snapshots: Record<string, { sidechatAttention: Record<string, { sidechatRunning: boolean; sidechatUnread: boolean }> }> = {},
) {
  return backends
    .flatMap((backend) =>
      (threadsByBackend[backend.id] ?? []).filter(isVisibleThread).map(
        (thread): AggregatedThreadItem => ({
          ...thread,
          backendId: backend.id,
          backendName: backend.name,
          threadId: String(thread.id),
          projectName: projectNameOf(thread),
          timestamp: threadTimestamp(thread),
          pinned: thread.isPinned === true,
          unread:
            thread.isUnread === true && !isThreadRunning(thread.status),
          ...snapshots[backend.id]?.sidechatAttention[String(thread.id)],
          thread,
        }),
      ),
    )
    .sort(
      (left, right) =>
        right.timestamp - left.timestamp ||
        left.threadId.localeCompare(right.threadId),
    );
}

export function filterAggregatedThreads(
  threads: AggregatedThreadItem[],
  query: string,
  includeBackendName = true,
) {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return threads;
  return threads.filter((item) =>
    [
      titleOf(item.thread),
      ...(includeBackendName ? [item.backendName] : []),
      item.projectName,
    ]
      .join("\n")
      .toLocaleLowerCase()
      .includes(normalized),
  );
}

export function mergeAggregatedThreadSearchResults(
  serverMatches: AggregatedThreadItem[],
  metadataMatches: AggregatedThreadItem[],
) {
  const merged = new Map<string, AggregatedThreadItem>();
  for (const item of [...metadataMatches, ...serverMatches]) {
    const key = `${item.backendId}:${item.threadId}`;
    const current = merged.get(key);
    merged.set(
      key,
      current
        ? {
            ...current,
            ...item,
            thread: { ...current.thread, ...item.thread },
          }
        : item,
    );
  }
  return [...merged.values()].sort(
    (left, right) =>
      right.timestamp - left.timestamp ||
      left.threadId.localeCompare(right.threadId),
  );
}

export function isThreadPrioritized(thread: AggregatedThreadItem) {
  return thread.pinned;
}

export function splitAllThreads(threads: AggregatedThreadItem[]) {
  return {
    pinned: threads.filter(isThreadPrioritized),
    recent: threads.filter((thread) => !isThreadPrioritized(thread)),
  };
}

export function groupThreadsByProject(
  threads: AggregatedThreadItem[],
  projectDirectories: string[] = [],
): ProjectThreadGroup[] {
  const projectOrder = new Map(
    projectDirectories.map((cwd, index) => [cwd, index]),
  );
  const groups = new Map<string, AggregatedThreadItem[]>();
  for (const cwd of projectDirectories) groups.set(cwd, []);
  for (const thread of threads) {
    const cwd = thread.isProjectless
      ? PROJECTLESS_GROUP_ID
      : projectCwdOf(thread);
    const group = groups.get(cwd) ?? [];
    group.push(thread);
    groups.set(cwd, group);
  }
  return [...groups.entries()]
    .map(([cwd, projectThreads]) => ({
      cwd,
      projectName: projectNameOf({ cwd }),
      threads: projectThreads.sort(
        (left, right) => right.timestamp - left.timestamp,
      ),
    }))
    .sort((left, right) => {
      const leftOrder = projectOrder.get(left.cwd);
      const rightOrder = projectOrder.get(right.cwd);
      if (leftOrder !== undefined || rightOrder !== undefined) {
        if (leftOrder === undefined) return 1;
        if (rightOrder === undefined) return -1;
        return leftOrder - rightOrder;
      }
      const timeDifference =
        (right.threads[0]?.timestamp ?? 0) -
        (left.threads[0]?.timestamp ?? 0);
      return timeDifference || left.projectName.localeCompare(right.projectName);
    });
}
