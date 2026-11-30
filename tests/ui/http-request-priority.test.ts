import { afterEach, describe, expect, it, vi } from "vitest";
import { AppServerClient, type AppServerRequestOptions } from "../../src/app-server/client";
import { HttpRpcTransport } from "../../src/backends/http-transport";
import { fetchBackendProjectState } from "../../src/backends/probe";
import { runWorkspaceBootstrap } from "../../src/backends/workspace-bootstrap";

// 保留原有双并发压力场景；生产默认四并发及不同上限另由调度器回归覆盖。
vi.mock("../../src/backends/http-request-scheduler", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/backends/http-request-scheduler")>();
  return { ...actual, httpRequestScheduler: new actual.HttpRequestScheduler(2) };
});

const transports: HttpRpcTransport[] = [];
afterEach(async () => {
  transports.splice(0).forEach((transport) => transport.close());
  await vi.advanceTimersByTimeAsync(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function harness() {
  vi.useFakeTimers();
  const calls: { origin: string; method: string; finish: (error?: boolean) => void }[] = [];
  const fetcher = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(url)).pathname === "/api/operations") return Promise.resolve(new Response("missing", { status: 404 }));
    const message = init?.body ? JSON.parse(String(init.body)).message : { method: "projects" };
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      calls.push({
        origin: new URL(String(url)).origin,
        method: message.method,
        finish: (error = false) => resolve(new Response(JSON.stringify(error
          ? { error: { code: -32000, message: "resume failed" } }
          : message.method === "projects" ? { projects: ["/project"], projectlessThreadIds: [] }
            : { result: { method: message.method } }))),
      });
    });
  }) as typeof fetch;
  const create = (id: string, origin = "http://priority.test", gatewayMode: "local" | "remote" = "local") => {
    const transport = new HttpRpcTransport({
      id, baseUrl: origin, token: "test", gatewayMode,
      ...(gatewayMode === "remote" ? { remoteTarget: {
        mode: "remote", gatewayId: "test", account: { accountId: "a", accountUserId: "u" },
        target: { environmentId: id, installationId: id },
      } } : {}),
    }, { fetch: fetcher });
    transports.push(transport);
    return { transport, client: new AppServerClient(transport) };
  };
  const request = (client: AppServerClient, method: string, options: AppServerRequestOptions = {}) =>
    client.request(method, { threadId: "existing" }, options).catch((error: Error) => error);
  return { calls, create, request, fetcher };
}

describe("HTTP前台会话优先于后台刷新", () => {
  it("远程发送优先派发目标设备已排队的设置，旧设备的前台列表仍可在途", async () => {
    const { calls, create, request } = harness();
    const origin = "http://remote-settings-priority.test";
    const previous = create("previous", origin, "remote");
    const target = create("target", origin, "remote");
    await vi.advanceTimersByTimeAsync(0);
    const list = request(previous.client, "mobile/sidebar/projectless");
    const options = { priority: "background-visible" } as const;
    const otherSettings = request(previous.client, "config/read", options);
    const quota = request(target.client, "account/rateLimits/read", { priority: "background" });
    const methods = ["model/list", "permissionProfile/list", "config/read"];
    const settings = Promise.all(methods.map(method => request(target.client, method, options)));
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.map(call => call.method)).toEqual(["mobile/sidebar/projectless"]);

      target.transport.prioritizeWorkspaceSettings();
      target.transport.prioritizeWorkspaceSettings();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.map(call => call.method)).toEqual(["mobile/sidebar/projectless", ...methods]);
      calls.slice(1).forEach(call => call.finish());
      await expect(settings).resolves.toEqual(methods.map(method => ({ method })));
      expect(calls).toHaveLength(4);
      calls[0].finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.slice(4).map(call => call.method)).toEqual(["config/read", "account/rateLimits/read"]);
      calls.slice(4).forEach(call => call.finish());
      await Promise.all([list, otherSettings, quota]);
    } finally {
      previous.transport.close();
      target.transport.close();
    }
  });

  it("展开项目补页先于普通后台队列，但仍共享两个名额并让出前台", async () => {
    const { calls, create, request } = harness();
    const { client } = create("visible-background", "http://visible-background.test");
    await vi.advanceTimersByTimeAsync(0);
    const first = request(client, "thread/read", { priority: "background" });
    const second = request(client, "thread/read", { priority: "background" });
    const collapsed = request(client, "thread/loaded/list", { priority: "background" });
    const visible = request(client, "thread/list", { priority: "background-visible" });
    expect(calls).toHaveLength(2);
    const foreground = request(client, "thread/resume");
    expect(calls).toHaveLength(3);
    calls[0].finish(); await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);
    calls[2].finish(); await vi.advanceTimersByTimeAsync(0);
    expect(calls[3].method).toBe("thread/list");
    expect(calls).toHaveLength(4);
    calls[3].finish(); await vi.advanceTimersByTimeAsync(0);
    expect(calls[4].method).toBe("thread/loaded/list");
    calls.forEach(call => call.finish());
    await Promise.all([first, second, collapsed, visible, foreground]);
  });

  it("冷启动基础设置独立就绪，额度查询未结束时仍继续后台列表", async () => {
    const { calls, create } = harness();
    const { client } = create("bootstrap-rate-limits", "http://bootstrap-rate-limits.test");
    await vi.advanceTimersByTimeAsync(0);
    let initialized = false;
    let rateLimitsSettled = false;
    const bootstrap = runWorkspaceBootstrap({
      loadThreads: async () => {
        await client.request("thread/list", { cwd: "/first", limit: 5 }, { priority: "background" });
        await client.request("thread/list", { cwd: "/next", limit: 5 }, { priority: "background" });
      },
      loadSettings: (options) => client.request("config/read", { includeLayers: false }, options),
      loadRateLimits: async (options?: AppServerRequestOptions) => {
        await client.request("account/rateLimits/read", undefined, options);
        rateLimitsSettled = true;
      },
    }).then((settings) => { initialized = true; return settings; });
    try {
      calls.find((call) => call.method === "config/read")!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(initialized).toBe(true);
      expect(calls.some((call) => call.method === "account/rateLimits/read")).toBe(true);
      calls.find((call) => call.method === "thread/list")!.finish();
      await vi.advanceTimersByTimeAsync(0);
      const lists = calls.filter((call) => call.method === "thread/list");
      expect(lists).toHaveLength(2);
      lists[1].finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(initialized).toBe(true);
      expect(rateLimitsSettled).toBe(false);
      expect(await bootstrap).toEqual({ method: "config/read" });
    } finally {
      calls.forEach((call) => call.finish());
      await vi.advanceTimersByTimeAsync(0);
      calls.forEach((call) => call.finish());
      await bootstrap;
    }
  });

  it("慢设备读取启动设置时同网关另一设备仍能读取项目目录", async () => {
    const { calls, create, fetcher } = harness();
    vi.stubGlobal("fetch", fetcher);
    const origin = "http://bootstrap-device-isolation.test";
    const a = create("slow", origin), b = create("fast", origin);
    await vi.advanceTimersByTimeAsync(0);
    const bootstrap = runWorkspaceBootstrap({
      loadThreads: async () => undefined,
      loadSettings: (options) => a.client.request("config/read", {}, options),
      loadRateLimits: async () => undefined,
    });
    const projects = fetchBackendProjectState({ id: "fast", name: "Mac", baseUrl: origin, token: "test", enabled: true, order: 0 }, "background", b.client.signal);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.map(call => call.method)).toEqual(["config/read", "projects"]);
      calls[1].finish();
      expect(await projects).toMatchObject({ projects: ["/project"] });
    } finally {
      calls.forEach(call => call.finish());
      await vi.advanceTimersByTimeAsync(0);
      calls.forEach(call => call.finish());
      await Promise.all([bootstrap, projects]);
    }
  });

  it("同网关另一设备的初始化握手不占已连接设备的前台优先级", async () => {
    const { calls, create, fetcher } = harness();
    vi.stubGlobal("fetch", fetcher);
    const origin = "http://handshake-device-isolation.test";
    const a = create("connecting", origin), b = create("connected", origin);
    await vi.advanceTimersByTimeAsync(0);
    const handshake = a.client.initialize();
    void handshake.catch(() => undefined);
    const projects = fetchBackendProjectState({ id: "connected", name: "Mac", baseUrl: origin, token: "test", enabled: true, order: 0 }, "background", b.client.signal);
    void projects.catch(() => undefined);
    try {
      expect(calls.map(call => call.method)).toEqual(["initialize", "projects"]);
      calls[1].finish();
      await expect(projects).resolves.toMatchObject({ projects: ["/project"] });
      calls[0].finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.map(call => call.method)).toEqual(["initialize", "projects", "initialized"]);
      const list = b.client.request("thread/list", {}, { priority: "background" });
      void list.catch(() => undefined);
      expect(calls.at(-1)?.method).toBe("thread/list");
      calls.at(-1)!.finish();
      await expect(list).resolves.toEqual({ method: "thread/list" });
      calls[2].finish();
      await handshake;
    } finally {
      a.transport.close(); b.transport.close();
    }
  });

  it("同网关不同设备共用后台名额，打开会话立即发出且刷新最终全部完成", async () => {
    const { calls, create, request } = harness();
    const a = create("device-a"), b = create("device-b");
    await vi.advanceTimersByTimeAsync(0);
    const refreshing = [a, b, a, b].map(({ client }) => request(client, "thread/read", { priority: "background" }));
    expect(calls).toHaveLength(2);
    const opening = request(a.client, "thread/resume");
    expect(calls.map((call) => call.method)).toEqual(["thread/read", "thread/read", "thread/resume"]);
    calls[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3); // 前台未返回，后台空位也不抢先续发。
    calls[2].finish();
    await opening;
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(4);
    calls[1].finish(); calls[3].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(5);
    calls[4].finish();
    expect(await Promise.all(refreshing)).toEqual(Array(4).fill({ method: "thread/read" }));
  });

  it("只读排队消耗原请求预算，预算耗尽后不再派发", async () => {
    const { calls, create, request } = harness();
    const { client } = create("queue-timeout");
    await vi.advanceTimersByTimeAsync(0);
    request(client, "thread/read", { priority: "background" });
    request(client, "thread/read", { priority: "background" });
    let settled = false;
    const queued = request(client, "thread/read", { priority: "background", timeoutMs: 100 }).then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBe(false);
    expect(calls).toHaveLength(2);
    calls[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(await queued).toBeInstanceOf(Error);
  });

  it("关闭设备取消未派发请求，不能在其他设备释放名额后再发出", async () => {
    const { calls, create, request } = harness();
    const a = create("active-device"), b = create("closing-device");
    await vi.advanceTimersByTimeAsync(0);
    request(a.client, "thread/read", { priority: "background" });
    request(a.client, "thread/read", { priority: "background" });
    const queued = request(b.client, "thread/read", { priority: "background" });
    expect(calls).toHaveLength(2);
    b.transport.close();
    expect(await queued).toBeInstanceOf(Error);
    calls.forEach((call) => call.finish());
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
  });

  it("不同网关独立调度", async () => {
    const { calls, create, request } = harness();
    const a = create("gateway-a"), b = create("gateway-b", "http://other.test");
    await vi.advanceTimersByTimeAsync(0);
    request(a.client, "thread/read", { priority: "background" });
    request(a.client, "thread/read", { priority: "background" });
    request(a.client, "thread/read", { priority: "background" });
    request(b.client, "thread/read", { priority: "background" });
    expect(calls.map((call) => call.origin)).toEqual(["http://priority.test", "http://priority.test", "http://other.test"]);
    const closing = request(b.client, "thread/resume");
    b.transport.close();
    expect(await closing).toBeInstanceOf(Error);
    calls[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((call) => call.origin === "http://priority.test")).toHaveLength(3);
  });

  it("前台恢复失败后后台刷新继续执行", async () => {
    const { calls, create, request } = harness();
    const { client } = create("foreground-error");
    await vi.advanceTimersByTimeAsync(0);
    const refreshing = Array.from({ length: 3 }, () => request(client, "thread/read", { priority: "background" }));
    const opening = request(client, "thread/resume");
    calls[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);
    calls[2].finish(true);
    expect(await opening).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(4);
    calls[1].finish(); calls[3].finish();
    expect(await Promise.all(refreshing)).toEqual(Array(3).fill({ method: "thread/read" }));
  });

  it("项目目录刷新与会话摘要共用后台名额", async () => {
    const { calls, create, request, fetcher } = harness();
    vi.stubGlobal("fetch", fetcher);
    const { client } = create("project-refresh");
    await vi.advanceTimersByTimeAsync(0);
    request(client, "thread/read", { priority: "background" });
    request(client, "thread/read", { priority: "background" });
    const project = fetchBackendProjectState({ id: "project", name: "Mac", baseUrl: "http://priority.test", token: "test", enabled: true, order: 0 }, "background");
    expect(calls).toHaveLength(2);
    calls[0].finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[2].method).toBe("projects");
    calls[2].finish();
    expect(await project).toEqual({ projects: ["/project"], projectlessThreadIds: [] });
  });

  it("关闭连接取消排队的项目目录请求，不能在名额释放后继续派发", async () => {
    const { calls, create, request, fetcher } = harness();
    vi.stubGlobal("fetch", fetcher);
    const origin = "http://cancel-project.test";
    const a = create("active-project", origin), b = create("closing-project", origin);
    await vi.advanceTimersByTimeAsync(0);
    request(a.client, "thread/read", { priority: "background" });
    request(a.client, "thread/read", { priority: "background" });
    let settled = false;
    const project = fetchBackendProjectState({ id: "closing-project", name: "Mac", baseUrl: origin, token: "test", enabled: true, order: 0 }, "background", b.client.signal)
      .catch((error: Error) => error).then((value) => { settled = true; return value; });
    try {
      b.transport.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect(await project).toBeInstanceOf(Error);
      calls.forEach((call) => call.finish());
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.some((call) => call.method === "projects")).toBe(false);
    } finally {
      calls.forEach((call) => call.finish());
      await vi.advanceTimersByTimeAsync(0);
      calls.forEach((call) => call.finish());
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it("关闭连接中止已派发的目录请求并释放后台名额", async () => {
    const { calls, create, request, fetcher } = harness();
    vi.stubGlobal("fetch", fetcher);
    const origin = "http://active-project.test";
    const a = create("active-project", origin), b = create("waiting-project", origin);
    await vi.advanceTimersByTimeAsync(0);
    const project = fetchBackendProjectState({ id: "active-project", name: "Mac", baseUrl: origin, token: "test", enabled: true, order: 0 }, "background", a.client.signal).catch((error: Error) => error);
    request(b.client, "thread/read", { priority: "background" });
    const queued = request(b.client, "thread/read", { priority: "background" });
    try {
      expect(calls).toHaveLength(2);
      a.transport.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(3);
      expect(await project).toBeInstanceOf(Error);
      calls.forEach((call) => call.finish());
      await queued;
    } finally {
      calls.forEach((call) => call.finish());
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it("目录请求的网络超时从派发起计算，超时后释放共享后台名额", async () => {
    const { calls, create, request, fetcher } = harness();
    vi.stubGlobal("fetch", fetcher);
    const origin = "http://timeout-project.test";
    const { client } = create("timeout-project", origin);
    await vi.advanceTimersByTimeAsync(0);
    const project = () => fetchBackendProjectState({ id: "timeout-project", name: "Mac", baseUrl: origin, token: "test", enabled: true, order: 0 }, "background", client.signal).catch((error: Error) => error);
    const first = project(), second = project();
    const queued = request(client, "thread/read", { priority: "background", timeoutMs: 60_000 });
    try {
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(calls).toHaveLength(3);
      expect(await first).toBeInstanceOf(Error);
      expect(await second).toBeInstanceOf(Error);
      calls[2].finish();
      await queued;
    } finally {
      calls.forEach((call) => call.finish());
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it("目录请求排队不消耗网络超时", async () => {
    const { calls, create, request, fetcher } = harness();
    vi.stubGlobal("fetch", fetcher);
    const origin = "http://queued-project-timeout.test";
    const { client } = create("queued-project-timeout", origin);
    await vi.advanceTimersByTimeAsync(0);
    request(client, "thread/read", { priority: "background", timeoutMs: 60_000 });
    request(client, "thread/read", { priority: "background", timeoutMs: 60_000 });
    let settled = false;
    const project = fetchBackendProjectState({ id: "queued-project-timeout", name: "Mac", baseUrl: origin, token: "test", enabled: true, order: 0 }, "background", client.signal)
      .catch((error: Error) => error).then((value) => { settled = true; return value; });
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(settled).toBe(false);
      expect(calls).toHaveLength(2);
      calls[0].finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls[2].method).toBe("projects");
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(settled).toBe(true);
      expect(await project).toBeInstanceOf(Error);
    } finally {
      calls.forEach((call) => call.finish());
      await vi.advanceTimersByTimeAsync(0);
    }
  });

});
