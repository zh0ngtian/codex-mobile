import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { CodexProjectState } from "./codex-projects.js";
import { readDesktopPinnedThreads } from "./desktop-thread-pins.js";
import type { RpcMessage, SessionCallOptions } from "./http-session.js";
import {
  loadProjectThreadRecords, PROJECTLESS_GROUP_ID, type ProjectThreadPage, type ThreadListResponse,
} from "./project-thread-list.js";
import { isThreadRunning } from "./thread-visibility.js";
import { canonicalRpc } from "./rpc-replay.js";
import type { RemoteRequestAuthorization, TargetResolver } from "./targets.js";

const REFRESH_MS = 30_000;
const VIEW_TTL_MS = 86_400_000;
type Thread = Record<string, any>;
type RemoteContext = RemoteRequestAuthorization["context"];
type WorkspaceView = {
  revision: number;
  pages: Array<[string, ProjectThreadPage]>;
  ungrouped?: Thread[];
};

export type RemoteWorkspaceSelection = {
  projects: { defaultCollapsed: boolean; exceptions: string[] };
  prioritized: string[];
  projectless: string[];
};

export type RemoteWorkspaceSnapshot = {
  projectState?: CodexProjectState;
  pins?: { revision: number; threads: Thread[] };
  summaries?: Thread[];
  models?: Record<string, any>[];
  rateLimits?: Record<string, any>;
  view?: WorkspaceView;
};

type View = { selection: RemoteWorkspaceSelection; result?: WorkspaceView };
type TargetState = {
  base: Omit<RemoteWorkspaceSnapshot, "view">;
  sessions: Map<string, { key: string; seenAt: number }>;
  views: Map<string, View>;
  previousRunning: Set<string>;
};

export function workspaceSelection(value: unknown): RemoteWorkspaceSelection | undefined {
  const values = (items: unknown): items is string[] => Array.isArray(items) &&
    items.every(item => typeof item === "string" && item.length > 0 && item.length <= 4096);
  const input = value as Partial<RemoteWorkspaceSelection> | undefined;
  if (typeof input?.projects?.defaultCollapsed !== "boolean" ||
    !values(input.projects.exceptions) || !values(input.prioritized) || !values(input.projectless)) return;
  const unique = (items: string[]) => [...new Set(items)].sort();
  return {
    projects: { defaultCollapsed: input.projects.defaultCollapsed, exceptions: unique(input.projects.exceptions) },
    prioritized: unique(input.prioritized), projectless: unique(input.projectless),
  };
}

export class RemoteWorkspace {
  private readonly lifetime = new AbortController();
  private readonly states = new Map<string, TargetState>();
  private readonly pending = new Map<string, Promise<void>>();
  private discovering?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private revision = 0;

  constructor(private options: {
    resolver: TargetResolver;
    projects(authorization: RemoteRequestAuthorization, signal: AbortSignal): Promise<CodexProjectState>;
    rpc(context: RemoteContext, message: RpcMessage, call: SessionCallOptions): Promise<RpcMessage>;
    updated(context: RemoteContext): void;
  }) {}

  private state(key: string) {
    let state = this.states.get(key);
    if (!state) {
      state = { base: {}, sessions: new Map(), views: new Map(), previousRunning: new Set() };
      this.states.set(key, state);
    }
    return state;
  }

  /** 读取只登记显示范围，刷新由网关时钟派发。 */
  read(context: RemoteContext, sessionId: string, selection: RemoteWorkspaceSelection): RemoteWorkspaceSnapshot {
    const state = this.state(context.authorizationKey);
    const key = JSON.stringify(selection);
    let view = state.views.get(key);
    if (!view) {
      view = { selection };
      state.views.set(key, view);
    }
    state.sessions.set(sessionId, { key, seenAt: Date.now() });
    const prioritized = new Set([...state.previousRunning, ...selection.prioritized]);
    return {
      ...state.base,
      summaries: state.base.summaries?.filter(thread => isThreadRunning(thread.status) || prioritized.has(String(thread.id))),
      view: view.result,
    };
  }

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), REFRESH_MS);
    this.timer.unref();
  }

  private tick() {
    if (this.discovering || this.lifetime.signal.aborted) return;
    this.discovering = this.options.resolver.directory(this.lifetime.signal).then(({ data, assertCurrent }) => {
      assertCurrent();
      for (const { reference, online } of data.targets) {
        if (!online) continue;
        const key = JSON.stringify(reference);
        if (this.pending.has(key)) continue;
        const running = this.refresh(reference).catch(() => undefined).finally(() => this.pending.delete(key));
        this.pending.set(key, running);
      }
    }).catch(() => undefined).finally(() => { this.discovering = undefined; });
  }

  private async refresh(reference: Parameters<TargetResolver["authorizeRemoteRequest"]>[0]) {
    const signal = this.lifetime.signal;
    const authorization = await this.options.resolver.authorizeRemoteRequest(reference, signal);
    const { context } = authorization;
    const state = this.state(context.authorizationKey);
    const { base, sessions, views } = state;
    const assertCurrent = () => { signal.throwIfAborted(); authorization.assertCurrent(); };
    const call = { deadline: performance.now() + 60_000, signal, remoteAuthorization: authorization };
    const requests = new Map<string, Promise<any>>();
    const inFlight = new Set<Promise<unknown>>();
    const request = (method: string, params?: Record<string, unknown>) => {
      const key = canonicalRpc([method, params]);
      const existing = requests.get(key);
      if (existing) return existing;
      const pending = (async () => {
        while (inFlight.size >= 2) await Promise.race(inFlight);
        assertCurrent();
        const rpc = this.options.rpc(context, { id: randomUUID(), method, ...(params ? { params } : {}) }, call);
        const settled = rpc.then(() => undefined, () => undefined);
        inFlight.add(settled);
        try {
          const response = await rpc;
          if (response.error != null || response.result == null) throw response.error ?? new Error("远程状态不可用");
          return response.result;
        } finally {
          inFlight.delete(settled);
        }
      })();
      requests.set(key, pending);
      return pending;
    };

    const now = Date.now();
    const selected = new Set<string>();
    for (const [session, { key, seenAt }] of sessions) {
      if (now - seenAt < VIEW_TTL_MS) selected.add(key);
      else sessions.delete(session);
    }
    const active: View[] = [];
    for (const [key, view] of views) {
      if (selected.has(key)) active.push(view);
      else views.delete(key);
    }

    const projects = this.options.projects(authorization, signal).then(value => {
      assertCurrent();
      base.projectState = value;
    });
    const pins = readDesktopPinnedThreads(request).then(threads => {
      assertCurrent();
      base.pins = { revision: ++this.revision, threads };
    });
    const previouslyRunning = (base.summaries ?? []).filter(thread => isThreadRunning(thread.status)).map(thread => String(thread.id));
    const summaries = request("mobile/sidebar/summaries", {
      threadIds: [...new Set([...previouslyRunning, ...active.flatMap(view => view.selection.prioritized)])].sort(),
      includeRunning: true,
    }).then(({ data }) => {
      assertCurrent();
      if (Array.isArray(data)) {
        base.summaries = data;
        state.previousRunning = new Set(previouslyRunning);
      }
    });
    const models = request("model/list", { limit: 100, includeHidden: false }).then(({ data }) => {
      assertCurrent();
      if (Array.isArray(data)) base.models = data;
    });
    const rateLimits = request("account/rateLimits/read").then(result => {
      assertCurrent();
      base.rateLimits = result;
    });

    const pages = Promise.allSettled([projects, pins]).then(async () => {
      if (!base.projectState || !base.pins) return;
      const projectState = base.projectState;
      const pinned = base.pins.threads.map(thread => String(thread.id));
      for (const view of active) {
        assertCurrent();
        const next = await this.refreshView(view, projectState, pinned, request);
        assertCurrent();
        view.result = next;
      }
    });
    await Promise.allSettled([pages, summaries, models, rateLimits]);
    assertCurrent();
    if (sessions.size) this.options.updated(context);
  }

  private async refreshView(
    { selection, result }: View,
    projectState: CodexProjectState,
    pinned: string[],
    request: (method: string, params: Record<string, unknown>) => Promise<any>,
  ): Promise<WorkspaceView> {
    const exceptions = new Set(selection.projects.exceptions);
    const expanded = (cwd: string) => exceptions.has(cwd) === selection.projects.defaultCollapsed;
    const projectless = [...new Set([...projectState.projectlessThreadIds, ...selection.projectless])];
    const excluded = new Set([...pinned, ...selection.prioritized]);
    const client = { request, ...projectState };
    const pages = new Map(result?.pages);
    const visible = projectState.projects.filter(expanded);
    for (const cwd of pages.keys()) if (!visible.includes(cwd) && cwd !== PROJECTLESS_GROUP_ID) pages.delete(cwd);
    for (const cwd of visible) {
      try {
        pages.set(cwd, await loadProjectThreadRecords(
          client, cwd, null, new Set([...excluded, ...projectless]), new Set([...pinned, ...projectless]),
        ));
      } catch {
        // 单个项目失败保留最近一次成功结果。
      }
    }
    if (projectless.length && expanded(PROJECTLESS_GROUP_ID)) {
      try {
        const { data, nextCursor } = await request("mobile/sidebar/projectless", {
          threadIds: projectless, excludedThreadIds: [...excluded], fixedExcludedThreadIds: pinned, cursor: null,
        }) as ThreadListResponse;
        pages.set(PROJECTLESS_GROUP_ID, { threads: data, hasMore: !!nextCursor, nextCursor: nextCursor ?? null });
      } catch {
        // 下一轮继续更新原分组。
      }
    } else {
      pages.delete(PROJECTLESS_GROUP_ID);
    }
    let ungrouped: Thread[] | undefined;
    if (!projectState.projects.length && !projectless.length) {
      try {
        const { data } = await request("thread/list", { limit: 50, sortKey: "recency_at", useStateDbOnly: true }) as ThreadListResponse;
        ungrouped = data;
      } catch {
        ungrouped = result?.ungrouped;
      }
    }
    return { revision: ++this.revision, pages: [...pages], ungrouped };
  }

  async close() {
    this.lifetime.abort();
    clearInterval(this.timer);
    await this.discovering;
    await Promise.all(this.pending.values());
  }
}
