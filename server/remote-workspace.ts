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
import { TargetResolutionError, type RemoteRequestAuthorization, type RemoteTargetReference, type TargetResolver } from "./targets.js";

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
  sidechatSummaries?: Thread[];
  sidechatSummariesRevision?: number;
  models?: Record<string, any>[];
  rateLimits?: Record<string, any>;
  view?: WorkspaceView;
  failedProjects?: string[];
};

type View = {
  revision: number;
  pages: Map<string, ProjectThreadPage>;
  pending: Map<string, Promise<void>>;
  failed: Set<string>;
};
type TargetState = {
  base: Omit<RemoteWorkspaceSnapshot, "view" | "failedProjects">;
  sessions: Map<string, { selection: RemoteWorkspaceSelection; seenAt: number }>;
  views: Map<string, View>;
  previousRunning: Set<string>;
};
type ScheduledTarget = {
  reference: RemoteTargetReference;
  timer?: ReturnType<typeof setInterval>;
  pending?: Promise<void>;
};
type WorkspaceRequest = (method: string, params?: Record<string, unknown>) => Promise<any>;

function viewKey(selection: RemoteWorkspaceSelection) {
  return JSON.stringify([selection.prioritized, selection.projectless]);
}

function projectView(selection: RemoteWorkspaceSelection, state: CodexProjectState) {
  const projectless = [...new Set([...state.projectlessThreadIds, ...selection.projectless])];
  const exceptions = new Set(selection.projects.exceptions);
  const expanded = (cwd: string) => exceptions.has(cwd) === selection.projects.defaultCollapsed;
  const projects = state.projects.filter(expanded);
  if (projectless.length && expanded(PROJECTLESS_GROUP_ID)) projects.push(PROJECTLESS_GROUP_ID);
  if (!state.projects.length && !projectless.length) projects.push("");
  return { projects, projectless };
}

function targetReference({ gatewayId, managed, target }: RemoteContext): RemoteTargetReference {
  return { mode: "remote", gatewayId, account: {
    accountId: managed.accountId, accountUserId: managed.accountUserId,
    ...(Object.hasOwn(managed, "userId") ? { userId: managed.userId } : {}),
  }, target };
}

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
  private readonly targets = new Map<string, ScheduledTarget>();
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

  async read(
    context: RemoteContext,
    sessionId: string,
    selection: RemoteWorkspaceSelection,
    call: SessionCallOptions,
    refresh: boolean,
  ): Promise<RemoteWorkspaceSnapshot> {
    const state = this.state(context.authorizationKey);
    const key = viewKey(selection);
    let view = state.views.get(key);
    if (!view) {
      view = { revision: 0, pages: new Map(), pending: new Map(), failed: new Set() };
      state.views.set(key, view);
    }
    state.sessions.set(sessionId, { selection, seenAt: Date.now() });

    const authorize = async () => {
      const current = call.remoteAuthorization ??
        await this.options.resolver.authorizeRemoteRequest(targetReference(context), call.signal);
      current.assertCurrent();
      if (current.context.authorizationKey !== context.authorizationKey) throw new TargetResolutionError("identity-changed");
      if (!current.target.descriptor.online) throw new TargetResolutionError("target-offline");
      return current;
    };
    if (refresh) {
      const authorization = await authorize();
      await this.refreshTarget(this.target(targetReference(context)), authorization);
    }
    const { projectState, pins } = state.base;
    const groups = projectState ? projectView(selection, projectState) : undefined;
    if (!refresh && projectState && pins && groups?.projects.some(cwd => !view.pages.has(cwd))) {
      const authorization = await authorize();
      const request = this.requester(authorization, call);
      const pinned = pins.threads.map(thread => String(thread.id));
      for (const cwd of groups.projects) {
        if (!view.pages.has(cwd)) await this.loadPage(view, cwd, projectState, groups.projectless, selection.prioritized, pinned, request);
      }
    }

    const prioritized = new Set([...state.previousRunning, ...selection.prioritized]);
    const pages = (groups?.projects ?? []).flatMap(cwd => {
      const page = view.pages.get(cwd);
      return cwd && page ? [[cwd, page] as [string, ProjectThreadPage]] : [];
    });
    const failures = (groups?.projects ?? []).filter(cwd => view.failed.has(cwd));
    return {
      ...state.base,
      summaries: state.base.summaries?.filter(thread => isThreadRunning(thread.status) || prioritized.has(String(thread.id))),
      sidechatSummaries: state.base.sidechatSummaries?.filter(thread => isThreadRunning(thread.status) || prioritized.has(thread.id)),
      view: { revision: view.revision, pages, ungrouped: groups?.projects.includes("") ? view.pages.get("")?.threads : undefined },
      ...(failures.length ? { failedProjects: failures } : {}),
    };
  }

  start() {
    this.discover();
    this.timer = setInterval(() => this.discover(), REFRESH_MS);
    this.timer.unref();
  }

  private target(reference: RemoteTargetReference) {
    const key = canonicalRpc(reference);
    let target = this.targets.get(key);
    if (!target) {
      target = { reference };
      this.targets.set(key, target);
    }
    return target;
  }

  private discover() {
    if (this.discovering || this.lifetime.signal.aborted) return;
    this.discovering = this.options.resolver.directory(this.lifetime.signal).then(({ data, assertCurrent }) => {
      assertCurrent();
      const known = new Set(data.targets.map(({ reference }) => canonicalRpc(reference)));
      for (const [key, target] of this.targets) {
        if (!known.has(key) && !target.pending) {
          clearInterval(target.timer);
          this.targets.delete(key);
        }
      }
      for (const { reference, online } of data.targets) {
        if (!online) continue;
        const target = this.target(reference);
        if (!target.timer && !target.pending) {
          this.schedule(target);
          void this.refreshTarget(target).catch(() => undefined);
        }
      }
    }).catch(() => undefined).finally(() => { this.discovering = undefined; });
  }

  private schedule(target: ScheduledTarget) {
    if (this.lifetime.signal.aborted) return;
    target.timer = setInterval(() => { void this.refreshTarget(target).catch(() => undefined); }, REFRESH_MS);
    target.timer.unref();
  }

  private refreshTarget(target: ScheduledTarget, manual?: RemoteRequestAuthorization) {
    if (manual) {
      clearInterval(target.timer);
      target.timer = undefined;
    }
    if (!target.pending) {
      target.pending = (async () => {
        const authorization = manual ?? await this.options.resolver.authorizeRemoteRequest(target.reference, this.lifetime.signal);
        if (!authorization.target.descriptor.online) throw new TargetResolutionError("target-offline");
        await this.refresh(authorization);
      })().finally(() => {
        target.pending = undefined;
        if (!target.timer) this.schedule(target);
      });
    }
    return target.pending;
  }

  private requester(authorization: RemoteRequestAuthorization, call: SessionCallOptions): WorkspaceRequest {
    const { context } = authorization;
    const assertCurrent = () => { call.signal?.throwIfAborted(); this.lifetime.signal.throwIfAborted(); authorization.assertCurrent(); };
    const requests = new Map<string, Promise<any>>();
    const inFlight = new Set<Promise<unknown>>();
    return (method, params) => {
      const key = canonicalRpc([method, params]);
      const existing = requests.get(key);
      if (existing) return existing;
      const pending = (async () => {
        while (inFlight.size >= 2) await Promise.race(inFlight);
        assertCurrent();
        const rpc = this.options.rpc(context, { id: randomUUID(), method, ...(params ? { params } : {}) }, { ...call, remoteAuthorization: authorization });
        const settled = rpc.then(() => undefined, () => undefined);
        inFlight.add(settled);
        try {
          const response = await rpc;
          assertCurrent();
          if (response.error != null || response.result == null) throw response.error ?? new Error("远程状态不可用");
          return response.result;
        } finally {
          inFlight.delete(settled);
        }
      })();
      requests.set(key, pending);
      return pending;
    };
  }

  private async refresh(authorization: RemoteRequestAuthorization) {
    const signal = this.lifetime.signal;
    const { context, assertCurrent } = authorization;
    const state = this.state(context.authorizationKey);
    const { base, sessions, views } = state;
    const request = this.requester(authorization, { deadline: performance.now() + 60_000, signal, remoteAuthorization: authorization });

    const now = Date.now();
    const active: RemoteWorkspaceSelection[] = [];
    for (const [session, { selection, seenAt }] of sessions) {
      if (now - seenAt < VIEW_TTL_MS) active.push(selection);
      else sessions.delete(session);
    }
    const selected = new Set(active.map(viewKey));
    for (const [key, view] of views) if (!selected.has(key) && !view.pending.size) views.delete(key);

    const projects = this.options.projects(authorization, signal).then(value => {
      assertCurrent();
      base.projectState = value;
    });
    const pins = readDesktopPinnedThreads(request).then(threads => {
      assertCurrent();
      base.pins = { revision: ++this.revision, threads };
    });
    const previouslyRunning = [...(base.summaries ?? []), ...(base.sidechatSummaries ?? [])]
      .filter(thread => isThreadRunning(thread.status)).map(thread => String(thread.id));
    const summaries = request("mobile/sidebar/summaries", {
      threadIds: [...new Set([...previouslyRunning, ...active.flatMap(selection => selection.prioritized)])].sort(),
      includeRunning: true, includeSidechats: true,
    }).then(({ data, sidechats }) => {
      assertCurrent();
      if (Array.isArray(data)) {
        base.summaries = data;
        if (Array.isArray(sidechats)) {
          base.sidechatSummaries = sidechats;
          base.sidechatSummariesRevision = ++this.revision;
        }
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

    const navigation = Promise.allSettled([projects, pins, summaries]);
    const pages = Promise.allSettled([projects, pins]).then(async () => {
      if (!base.projectState || !base.pins) return;
      const projectState = base.projectState;
      const pinned = base.pins.threads.map(thread => String(thread.id));
      const planned = new Map<View, Set<string>>();
      for (const { selection } of [...sessions.values()]) {
        const view = views.get(viewKey(selection));
        if (!view) continue;
        const groups = projectView(selection, projectState);
        const done = planned.get(view) ?? new Set<string>();
        planned.set(view, done);
        for (const cwd of groups.projects) {
          if (done.has(cwd)) continue;
          done.add(cwd);
          await this.loadPage(view, cwd, projectState, groups.projectless, selection.prioritized, pinned, request);
        }
      }
    });
    const [results] = await Promise.all([navigation, Promise.allSettled([pages, models, rateLimits])]);
    signal.throwIfAborted();
    assertCurrent();
    if (sessions.size) this.options.updated(context);
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  private loadPage(
    view: View,
    cwd: string,
    projectState: CodexProjectState,
    projectless: string[],
    prioritized: string[],
    pinned: string[],
    request: WorkspaceRequest,
  ): Promise<void> {
    const pending = view.pending.get(cwd);
    if (pending) return pending;
    const work = (async () => {
      const excluded = [...new Set([...pinned, ...prioritized])];
      let page: ProjectThreadPage;
      if (cwd === PROJECTLESS_GROUP_ID) {
        const { data, nextCursor } = await request("mobile/sidebar/projectless", {
          threadIds: projectless, excludedThreadIds: excluded, fixedExcludedThreadIds: pinned, cursor: null,
        }) as ThreadListResponse;
        page = { threads: data, hasMore: !!nextCursor, nextCursor: nextCursor ?? null };
      } else if (cwd) {
        page = await loadProjectThreadRecords(
          { request, ...projectState }, cwd, null, new Set([...excluded, ...projectless]), new Set([...pinned, ...projectless]),
        );
      } else {
        const { data } = await request("thread/list", { limit: 50, sortKey: "recency_at", useStateDbOnly: true }) as ThreadListResponse;
        page = { threads: data, hasMore: false, nextCursor: null };
      }
      view.pages.set(cwd, page);
      view.failed.delete(cwd);
      view.revision = ++this.revision;
    })().catch(() => {
      view.failed.add(cwd);
    }).finally(() => {
      view.pending.delete(cwd);
    });
    view.pending.set(cwd, work);
    return work;
  }

  async close() {
    this.lifetime.abort();
    clearInterval(this.timer);
    for (const target of this.targets.values()) clearInterval(target.timer);
    await this.discovering;
    await Promise.allSettled([...this.targets.values()].map(target => target.pending));
  }
}
