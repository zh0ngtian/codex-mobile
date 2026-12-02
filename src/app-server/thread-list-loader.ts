import { isThreadRunning } from "../ui/conversation";
import { AppServerRpcError, type AppServerRequestOptions } from "./client";
import {
  dedupeThreadsById, isListableThread, loadProjectThreadRecords, PROJECTLESS_GROUP_ID,
  PROJECT_THREAD_BATCH_SIZE, threadTimestamp, type ProjectThreadPage, type ThreadListResponse,
} from "../../server/project-thread-list";

export { dedupeThreadsById, loadProjectThreadRecords, PROJECTLESS_GROUP_ID, PROJECT_THREAD_BATCH_SIZE };
import type { DesktopProjectMembership } from "../../server/codex-projects";

type ThreadRecord = Record<string, any>;

interface ThreadListClient {
  readonly projectWorktrees?: Record<string, string[]>;
  readonly projectMembership?: DesktopProjectMembership;
  readonly sidebarIndex?: boolean;
  request(method: string, params: unknown, options?: AppServerRequestOptions): Promise<any>;
}

export type ProjectThreadLoadState = "idle" | "loading" | "ready" | "error";

interface ThreadListLoaderCallbacks {
  onData?: (threads: ThreadRecord[]) => void;
  onPinnedData?: (threads: ThreadRecord[]) => void;
  onProjectStart?: (cwd: string) => void;
  onProjectData?: (
    cwd: string,
    threads: ThreadRecord[],
    hasMore: boolean,
    nextCursor: string | null,
  ) => void;
  onProjectError?: (cwd: string, reason: Error) => void;
  onSettled?: () => void;
}

interface ThreadListLoadOptions {
  silent?: boolean;
  pinnedThreadIds?: string[];
  prioritizedThreadIds?: string[];
  includeRunningThreads?: boolean;
  rememberedRunningThreadIds?: string[];
  onSidechatSummaries?: (branches: ThreadRecord[]) => void;
  preferredProjectCwds?: string[];
  expandedProjectCwds?: string[];
}

async function loadPrioritizedThreadRecords(
  client: ThreadListClient,
  explicitIds: Set<string>,
  includeRunningThreads: boolean,
  onData: (threads: ThreadRecord[]) => void,
  onSidechats?: (branches: ThreadRecord[]) => void,
) {
  if (client.sidebarIndex) {
    const result = await client.request("mobile/sidebar/summaries", {
      threadIds: [...explicitIds], includeRunning: includeRunningThreads,
      ...(onSidechats ? { includeSidechats: true } : {}),
    });
    if (Array.isArray(result.sidechats)) onSidechats?.(result.sidechats);
    onData(dedupeThreadsById(result.data));
    return;
  }
  const ids = new Set<string>();
  const records: ThreadRecord[] = [];
  const requests: Promise<void>[] = [];
  const read = (threadId: string) => {
    if (ids.has(threadId)) return;
    ids.add(threadId);
    requests.push((async () => {
      const result = await client.request("thread/read", { threadId, includeTurns: false });
      if (String(result.thread?.id ?? "") !== threadId) return;
      const { turns: _turns, ...metadata } = result.thread;
      if (!isListableThread(metadata) ||
        (!explicitIds.has(threadId) && !isThreadRunning(metadata.status))) return;
      records.push(metadata);
      onData(dedupeThreadsById(records));
    })().catch(() => undefined));
  };
  // 本机明确关注/未读不等待 loaded 目录，也不等待其他慢摘要。
  explicitIds.forEach(read);
  if (includeRunningThreads) {
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    try {
      do {
        const result = await client.request("thread/loaded/list", {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        for (const id of result.data ?? []) {
          if (typeof id === "string" && id) read(id);
        }
        cursor = result.nextCursor ?? null;
        if (!cursor || seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      } while (cursor);
    } catch {
      // 旧服务端或单页失败不影响已发现对话与本机关注、未读摘要。
    }
  }
  await Promise.all(requests);
  if (!records.length) onData([]);
}

export function mergeThreadListPage(
  current: ThreadRecord[],
  incoming: ThreadRecord[],
  retainedIds: Set<string>,
) {
  return dedupeThreadsById([
    ...incoming,
    ...current.filter((thread) => retainedIds.has(String(thread.id)) ||
      thread.isPinned === true || thread.isUnread === true || isThreadRunning(thread.status)),
  ]);
}

function markProjectlessThreads(
  threads: ThreadRecord[],
  projectlessThreadIds: Set<string>,
) {
  return threads.map((thread) =>
    projectlessThreadIds.has(String(thread.id))
      ? { ...thread, isProjectless: true }
      : thread,
  );
}

async function loadProjectlessThreadPage(
  client: ThreadListClient,
  threadIds: string[],
  pinnedThreadIds: Set<string>,
  fixedExcludedThreadIds: Set<string>,
) {
  return loadProjectlessThreadRecords(
    client,
    threadIds,
    PROJECT_THREAD_BATCH_SIZE,
    pinnedThreadIds,
    fixedExcludedThreadIds,
  );
}

export function nextProjectThreadLimit(currentCount: number) {
  return Math.max(0, Math.floor(currentCount)) + PROJECT_THREAD_BATCH_SIZE;
}

export async function loadProjectlessThreadRecords(
  client: ThreadListClient,
  threadIds: string[],
  targetCount: number,
  pinnedThreadIds: Set<string> = new Set(),
  fixedExcludedThreadIds: Set<string> = pinnedThreadIds,
  cursor?: string | null,
) {
  if (client.sidebarIndex) {
    if (targetCount <= 0 || !threadIds.length) return { threads: [], hasMore: false, nextCursor: null };
    const data: ThreadRecord[] = [];
    let nextCursor = cursor ?? null;
    do {
      const result = await client.request("mobile/sidebar/projectless", {
        threadIds, excludedThreadIds: [...pinnedThreadIds], fixedExcludedThreadIds: [...fixedExcludedThreadIds], cursor: nextCursor,
      });
      data.push(...result.data); nextCursor = result.nextCursor ?? null;
    } while (!cursor && nextCursor && data.length < targetCount);
    return { threads: data, hasMore: !!nextCursor, nextCursor };
  }
  const targetIds = new Set(threadIds.filter((id) => id && !fixedExcludedThreadIds.has(id)));
  const effectiveTargetCount = Math.min(
    Math.max(0, Math.floor(targetCount)),
    targetIds.size,
  );
  if (!effectiveTargetCount) return { threads: [], hasMore: false };
  // 本机 ID 不保证有序；只核对本组轻量摘要，运行与空闲共同计入最近五条。
  const found = await Promise.all([...targetIds].map(async (threadId) => {
    try {
      const result = await client.request("thread/read", { threadId, includeTurns: false });
      const thread = result.thread;
      if (String(thread?.id ?? "") !== threadId || !isListableThread(thread)) {
        return null;
      }
      if (pinnedThreadIds.has(threadId) && !isThreadRunning(thread.status)) return null;
      const { turns: _turns, ...metadata } = thread;
      return { ...metadata, isProjectless: true } as ThreadRecord;
    } catch (error) {
      // 上游对已从持久化索引消失的遗留 ID 返回此精确错误；其他读取失败需交给分组错误状态。
      if (error instanceof AppServerRpcError && error.code === -32600 &&
        error.message === `thread not loaded: ${threadId}`) return null;
      throw error;
    }
  }));
  const threads = dedupeThreadsById(found.filter((thread): thread is ThreadRecord => thread !== null))
    .sort((left, right) => threadTimestamp(right) - threadTimestamp(left) ||
      (String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0));
  return {
    threads: threads.slice(0, effectiveTargetCount),
    hasMore: threads.length > effectiveTargetCount,
  };
}

export function createLatestThreadListLoader(
  callbacks: ThreadListLoaderCallbacks,
) {
  let pending:
    | { client: ThreadListClient; promise: Promise<void> }
    | null = null;
  let latestSequence = 0;
  const projectAttempts = new Map<string, number>();
  let currentProjectlessThreadIds = new Set<string>();
  let currentPinnedThreadIds = new Set<string>();
  let currentManualPinnedThreadIds = new Set<string>();

  const nextProjectAttempt = (cwd: string) => {
    const attempt = (projectAttempts.get(cwd) ?? 0) + 1;
    projectAttempts.set(cwd, attempt);
    return attempt;
  };

  const loadProject = (
    client: ThreadListClient,
    cwd: string,
    sequence = latestSequence,
    options: ThreadListLoadOptions = {},
  ) => {
    const attempt = nextProjectAttempt(cwd);
    if (!options.silent) callbacks.onProjectStart?.(cwd);
    return loadProjectThreadRecords(
      client,
      cwd,
      null,
      new Set([...currentPinnedThreadIds, ...currentProjectlessThreadIds]),
      new Set([...currentManualPinnedThreadIds, ...currentProjectlessThreadIds]),
    )
      .then(({ threads, hasMore, nextCursor }) => {
        if (
          sequence === latestSequence &&
          projectAttempts.get(cwd) === attempt
        ) {
          const projectThreads = threads.filter(
            (thread) =>
              !currentProjectlessThreadIds.has(String(thread.id)),
          );
          callbacks.onProjectData?.(
            cwd,
            projectThreads,
            hasMore,
            nextCursor,
          );
        }
      })
      .catch((reason: unknown) => {
        if (
          sequence === latestSequence &&
          projectAttempts.get(cwd) === attempt
        ) {
          callbacks.onProjectError?.(
            cwd,
            reason instanceof Error ? reason : new Error(String(reason)),
          );
        }
      });
  };

  const loadProjectless = (
    client: ThreadListClient,
    threadIds: string[],
    sequence = latestSequence,
    options: ThreadListLoadOptions = {},
  ) => {
    const attempt = nextProjectAttempt(PROJECTLESS_GROUP_ID);
    if (!options.silent) callbacks.onProjectStart?.(PROJECTLESS_GROUP_ID);
    return loadProjectlessThreadPage(client, threadIds, currentPinnedThreadIds, currentManualPinnedThreadIds)
      .then(({ threads, hasMore, ...page }) => {
        if (
          sequence === latestSequence &&
          projectAttempts.get(PROJECTLESS_GROUP_ID) === attempt
        ) {
          callbacks.onProjectData?.(
            PROJECTLESS_GROUP_ID,
            threads,
            hasMore,
            "nextCursor" in page ? page.nextCursor as string | null : null,
          );
        }
      })
      .catch((reason: unknown) => {
        if (
          sequence === latestSequence &&
          projectAttempts.get(PROJECTLESS_GROUP_ID) === attempt
        ) {
          callbacks.onProjectError?.(
            PROJECTLESS_GROUP_ID,
            reason instanceof Error ? reason : new Error(String(reason)),
          );
        }
      });
  };

  return {
    applyWorkspace(
      projectlessThreadIds: string[],
      { summaries, view }: { summaries?: ThreadRecord[]; view?: { pages: Array<[string, ProjectThreadPage]>; ungrouped?: ThreadRecord[] } },
      options: { pinnedThreadIds: string[]; prioritizedThreadIds: string[] },
      settled: boolean,
    ) {
      currentProjectlessThreadIds = new Set(projectlessThreadIds);
      currentManualPinnedThreadIds = new Set(options.pinnedThreadIds);
      currentPinnedThreadIds = new Set([...options.pinnedThreadIds, ...options.prioritizedThreadIds]);
      if (summaries) callbacks.onPinnedData?.(markProjectlessThreads(summaries, currentProjectlessThreadIds));
      if (view?.ungrouped) callbacks.onData?.(dedupeThreadsById(view.ungrouped));
      for (const [cwd, page] of view?.pages ?? []) {
        callbacks.onProjectData?.(cwd, page.threads, page.hasMore, page.nextCursor);
      }
      if (settled) callbacks.onSettled?.();
    },
    invalidate() {
      ++latestSequence;
      pending = null;
    },
    load(
      client: ThreadListClient,
      projects: string[] = [],
      projectlessThreadIds: string[] = [],
      options: ThreadListLoadOptions = {},
    ) {
      if (pending?.client === client) return pending.promise;

      const sequence = ++latestSequence;
      currentProjectlessThreadIds = new Set(projectlessThreadIds);
      const explicitIds = new Set([
        ...(options.pinnedThreadIds ?? []),
        ...(options.prioritizedThreadIds ?? []),
      ]);
      // 仅同轮、同客户端复用；新刷新与手动重试必须重新取最新状态。
      const reads = new Map<string, Promise<any>>();
      const backgroundClient = (priority: "background" | "background-visible"): ThreadListClient => ({
        sidebarIndex: client.sidebarIndex,
        projectWorktrees: client.projectWorktrees,
        projectMembership: client.projectMembership,
        request: (method, params) => {
          if (sequence !== latestSequence) return Promise.reject(new DOMException("Refresh superseded", "AbortError"));
          const id = method === "thread/read" && (params as any)?.includeTurns === false
            ? String((params as any).threadId) : null;
          const requestOptions = { priority };
          if (!id) return client.request(method, params, requestOptions);
          let request = reads.get(id);
          if (!request) {
            request = client.request(method, params, requestOptions);
            reads.set(id, request);
          }
          return request;
        },
      });
      const background = backgroundClient("background");
      const visibleBackground = backgroundClient("background-visible");
      currentPinnedThreadIds = explicitIds;
      currentManualPinnedThreadIds = new Set(options.pinnedThreadIds);
      const publishPrioritized = (threads: ThreadRecord[]) => {
        if (sequence !== latestSequence) return;
        callbacks.onPinnedData?.(
          markProjectlessThreads(threads, new Set(projectlessThreadIds)),
        );
      };
      const loadProjects = () => {
        if (sequence !== latestSequence) return Promise.resolve();
        const preferred = new Set(options.preferredProjectCwds);
        const expanded = options.expandedProjectCwds === undefined ? null : new Set(options.expandedProjectCwds);
        const visibleProjects = projects.filter(cwd => !expanded || expanded.has(cwd));
        const loadProjectlessPage = projectlessThreadIds.length && (!expanded || expanded.has(PROJECTLESS_GROUP_ID));
        const orderedProjects = [...visibleProjects.filter(cwd => preferred.has(cwd)), ...visibleProjects.filter(cwd => !preferred.has(cwd))];
        const projectlessFirst = loadProjectlessPage && preferred.has(PROJECTLESS_GROUP_ID)
          ? loadProjectless(visibleBackground, projectlessThreadIds, sequence, options) : null;
        const projectRequests = projects.length
          ? orderedProjects.map((cwd) => loadProject(preferred.has(cwd) ? visibleBackground : background, cwd, sequence, options))
          : projectlessThreadIds.length
            ? []
            : [background.request("thread/list", { limit: 50, sortKey: "recency_at", useStateDbOnly: true })
              .then((result: ThreadListResponse) => {
                if (sequence === latestSequence) {
                  callbacks.onData?.(markProjectlessThreads(
                    dedupeThreadsById(result.data), new Set(projectlessThreadIds),
                  ));
                }
              })];
        if (loadProjectlessPage) {
          projectRequests.push(projectlessFirst ?? loadProjectless(background, projectlessThreadIds, sequence, options));
        }
        return Promise.all(projectRequests).then(() => undefined);
      };
      // 旧网关会逐条读取摘要，继续让展开项目先派发。
      const legacyProjectRequest = client.sidebarIndex ? undefined : loadProjects();
      const summaryIds = new Set([...explicitIds, ...(options.rememberedRunningThreadIds ?? [])]);
      const priorityRequest = summaryIds.size || options.includeRunningThreads
        ? loadPrioritizedThreadRecords(client.sidebarIndex ? visibleBackground : background,
          summaryIds, options.includeRunningThreads === true, publishPrioritized,
          options.onSidechatSummaries && (branches => {
            if (sequence === latestSequence) options.onSidechatSummaries?.(branches);
          }))
        : Promise.resolve();
      const projectRequest = legacyProjectRequest ?? loadProjects();
      const promise = Promise.allSettled([priorityRequest, projectRequest])
        .then((results) => {
          if (sequence !== latestSequence) return;
          const failure = results.find(result => result.status === "rejected");
          if (failure?.status === "rejected") throw failure.reason;
          callbacks.onSettled?.();
        })
        .finally(() => {
          if (pending?.promise === promise) pending = null;
        });

      pending = { client, promise };
      return promise;
    },
    loadProject(
      client: ThreadListClient,
      cwd: string,
      options: ThreadListLoadOptions = {},
    ) {
      if (options.pinnedThreadIds) currentManualPinnedThreadIds = new Set(options.pinnedThreadIds);
      if (options.pinnedThreadIds || options.prioritizedThreadIds) {
        currentPinnedThreadIds = new Set([
          ...(options.pinnedThreadIds ?? []), ...(options.prioritizedThreadIds ?? []),
        ]);
      }
      return loadProject(client, cwd);
    },
    loadProjectless(
      client: ThreadListClient,
      threadIds: string[],
      options: ThreadListLoadOptions = {},
    ) {
      currentProjectlessThreadIds = new Set(threadIds);
      if (options.pinnedThreadIds) currentManualPinnedThreadIds = new Set(options.pinnedThreadIds);
      if (options.pinnedThreadIds || options.prioritizedThreadIds) {
        currentPinnedThreadIds = new Set([
          ...(options.pinnedThreadIds ?? []), ...(options.prioritizedThreadIds ?? []),
        ]);
      }
      return loadProjectless(client, threadIds);
    },
  };
}
