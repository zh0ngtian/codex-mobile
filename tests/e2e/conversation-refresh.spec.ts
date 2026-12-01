import { expect, test, type WebSocketRoute } from "@playwright/test";
import { DESKTOP_PINNED_SECTION_ID } from "../../server/desktop-thread-pins";

test("远程切换设备后首发不等模型，目录和权限按设备缓存在本地", async ({ page }) => {
  const hostId = "settings-gateway";
  const targets = ["个人", "公司"].map((name, index) => ({
    name,
    online: true,
    busy: false,
    isGatewayHost: index === 0,
    reference: {
      mode: "remote",
      gatewayId: hostId,
      account: { accountId: "account", accountUserId: "user" },
      target: { environmentId: name, installationId: name },
    },
  }));
  const requests: { method: string; device: string; params: Record<string, unknown> }[] = [];
  const companyReads = () => requests.filter(request => request.device === "公司" && request.method === "model/list").length;
  const writes = () => requests.filter(request => request.method === "thread/start" || request.method === "turn/start");
  let releaseFirstCatalog!: () => void;
  const firstCatalog = new Promise<void>(resolve => { releaseFirstCatalog = resolve; });
  let releaseReloadedCatalog!: () => void;
  const reloadedCatalog = new Promise<void>(resolve => { releaseReloadedCatalog = resolve; });
  let holdReloadedCatalog = false;
  await page.clock.install();
  await page.addInitScript(({ hostId, targets }) => {
    localStorage.setItem("codex-mobile:language", "zh-CN");
    const key = "codex-mobile.backend-registry.v1";
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
      version: 1,
      selectedBackendId: "all",
      backends: [{ id: "settings", hostId, name: "个人", token: "test-token", baseUrl: location.origin,
        enabled: true, order: 0, gatewayMode: "remote", gatewayQueue: true, remoteTargets: targets }],
    }));
  }, { hostId, targets });
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/host") return route.fulfill({ json: {
      hostId, appServerReady: true, httpPolling: true, followUpQueue: true,
      remote: { version: 1, supported: true, configured: true, authorized: true, paired: true,
        temporarilyOffline: false, state: "online", targets },
    } });
    if (url.pathname === "/api/projects") return route.fulfill({ json: { projects: [], projectlessThreadIds: [] } });
    if (url.pathname === "/api/events") return route.fulfill({ json: {
      epoch: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", cursor: 0, messages: [], requests: [], active: false, updatedAt: Date.now(),
    } });
    if (url.pathname !== "/api/rpc") return route.fulfill({ json: { items: [] } });
    expect(url.searchParams.get("mode")).toBe("remote");
    const device = JSON.parse(url.searchParams.get("target")!).target.environmentId as string;
    const { message } = route.request().postDataJSON();
    requests.push({ method: message.method, device, params: message.params });
    const thread = { id: "started-thread", name: "设置验收", cwd: null, turns: [], status: { type: "idle" } };
    const results: Record<string, unknown> = {
      initialize: { gateway: { directRequests: true, eventLongPolling: true } },
      "thread/start": { thread, model: "company-model", approvalPolicy: "never", approvalsReviewer: "user",
        activePermissionProfile: { id: ":danger-full-access" } },
      "turn/start": { turn: { id: "started-turn", status: "completed", items: [
        { id: "reply", type: "agentMessage", phase: "final_answer", text: "模型目录挂起时收到回复" },
      ] } },
      "thread/list": { data: [], nextCursor: null },
      "threadSection/list": { data: [], nextCursor: null },
    };
    if (message.method === "model/list") {
      const count = companyReads();
      if (device === "公司" && count === 1) await firstCatalog;
      if (device === "公司" && holdReloadedCatalog) await reloadedCatalog;
      const model = device === "公司" ? "company-model" : "personal-model";
      results["model/list"] = { data: [{ model, displayName: device === "公司"
        ? (count === 1 ? "公司模型" : "刷新后的公司模型") : "个人模型",
        isDefault: true, supportedReasoningEfforts: [], serviceTiers: [] }] };
    }
    return route.fulfill({ json: { id: message.id, result: results[message.method] ?? {} } });
  });

  const machine = page.getByLabel("选择机器").filter({ visible: true });
  const openNew = () => page.getByRole("button", { name: "聊天", exact: true }).click();
  const permission = page.getByRole("button", { name: "选择审批与权限模式" });
  const model = page.getByRole("button", { name: "选择模型" });
  try {
    await page.goto("/");
    await expect.poll(companyReads).toBe(1);
    await openNew();
    await machine.selectOption({ label: "个人 · 公司" });
    await expect(machine.locator("option:checked")).toHaveText("个人 · 公司");
    await expect(permission).toHaveText("完全访问权限");
    await page.getByRole("textbox", { name: "向 Codex 提问" }).fill("首次发送无需等待设置");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("模型目录挂起时收到回复")).toBeVisible();
    expect(writes().map(({ method, device }) => ({ method, device }))).toEqual([
      { method: "thread/start", device: "公司" }, { method: "turn/start", device: "公司" },
    ]);
    for (const { params } of writes()) {
      expect(params).toMatchObject({ permissions: ":danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" });
      expect(params).not.toHaveProperty("model");
    }

    releaseFirstCatalog();
    await expect(model).toHaveText("公司模型");
    await page.clock.fastForward(60_000);
    await expect.poll(companyReads).toBe(2);
    await expect(model).toHaveText("刷新后的公司模型");
    await page.getByRole("button", { name: "打开会话列表" }).click();
    await openNew();
    await permission.click();
    await page.locator(".permission-options").getByRole("button", { name: /只读/ }).click();
    await expect(permission).toHaveText("只读");

    holdReloadedCatalog = true;
    await page.reload();
    await expect.poll(companyReads).toBe(3);
    await openNew();
    await expect(machine.locator("option:checked")).toHaveText("个人 · 公司");
    await expect(model).toHaveText("刷新后的公司模型");
    await expect(permission).toHaveText("只读");
    await machine.selectOption({ label: "个人" });
    await expect(model).toHaveText("个人模型");
    await expect(permission).toHaveText("完全访问权限");
    expect(requests.filter(request => request.method === "permissionProfile/list" || request.method === "config/read")).toEqual([]);
  } finally {
    releaseFirstCatalog();
    releaseReloadedCatalog();
  }
});

for (const scenario of ["reconnect", "overlapping-refresh"] as const) {
  test(`会话最新内容不被旧快照覆盖：${scenario}`, async ({ page }) => {
    const oldTurn = { id: "turn-1", status: "completed", startedAt: 100, items: [
      { id: "u1", type: "userMessage", text: "上一轮问题" },
      { id: "a1", type: "agentMessage", phase: "final_answer", text: "上一轮回复" },
    ] };
    const latestTurn = { id: "turn-2", status: "completed", startedAt: 200, items: [
      { id: "u2", type: "userMessage", text: "最新问题" },
      { id: "a2", type: "agentMessage", phase: "final_answer", text: "完整的最新回复" },
    ] };
    const thread = { id: "refresh-thread", name: "刷新回退验证", cwd: "/tmp/project", status: { type: "idle" }, turns: [] };
    const sockets: WebSocketRoute[] = [];
    const pendingReads: Array<{ socket: WebSocketRoute; id: number }> = [];
    let resumeCount = 0;
    await page.addInitScript(() => {
      localStorage.setItem("codex-mobile:language", "zh-CN");
      localStorage.setItem("codex-mobile:transport-mode", "stream");
    });
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/host") return route.fulfill({ json: { hostId: "refresh-host", displayName: "Test", appServerReady: true, httpPolling: true } });
      if (path === "/api/projects") return route.fulfill({ json: { projects: [thread.cwd], projectlessThreadIds: [] } });
      if (path === "/api/follow-ups") return route.fulfill({ json: { items: [] } });
      return route.continue();
    });
    await page.routeWebSocket("**/ws**", (socket) => {
      sockets.push(socket);
      socket.onMessage((raw) => {
        const message = JSON.parse(String(raw));
        if (message.id == null || !message.method) return;
        const responses: Record<string, unknown> = {
          initialize: {},
          "model/list": { data: [{ id: "gpt-test", model: "gpt-test", isDefault: true, supportedReasoningEfforts: [], serviceTiers: [] }] },
          "permissionProfile/list": { data: [{ id: ":workspace", allowed: true }] },
          "config/read": { config: { model: "gpt-test", sandbox_mode: "workspace-write" } },
          "thread/list": { data: message.params?.sectionId ? [{ ...thread, section: { id: DESKTOP_PINNED_SECTION_ID } }] : [thread], nextCursor: null },
          "threadSection/list": { data: [{ id: DESKTOP_PINNED_SECTION_ID }], nextCursor: null },
          "mobile/sidebar/summaries": { data: [], nextCursor: null },
          "mobile/turns/details": { data: [] },
        };
        if (message.method === "thread/resume") {
          resumeCount++;
          responses[message.method] = { thread, initialTurnsPage: { data: resumeCount === 1 ? [latestTurn, oldTurn] : [oldTurn], nextCursor: null }, model: "gpt-test" };
        }
        if (message.method === "thread/turns/list" && message.params?.itemsView === "summary") {
          pendingReads.push({ socket, id: message.id });
          return;
        }
        socket.send(JSON.stringify({ id: message.id, result: responses[message.method] ?? {} }));
      });
    });
    await page.goto("/");
    await page.getByRole("button", { name: /刷新回退验证/ }).first().click();
    await expect(page.getByText("完整的最新回复", { exact: true })).toBeVisible();
    if (scenario === "reconnect") {
      await sockets[0].close({ code: 1011, reason: "test reconnect" });
      await expect.poll(() => resumeCount).toBe(2);
      await page.waitForTimeout(100);
      await expect(page.getByText("完整的最新回复", { exact: true })).toBeVisible();
      await expect(page.getByText("最新问题", { exact: true })).toBeVisible();
    } else {
      const reset = () => sockets.at(-1)!.send(JSON.stringify({ method: "mobile/reset", params: {} }));
      reset();
      await expect.poll(() => pendingReads.length).toBe(1);
      reset();
      await expect.poll(() => pendingReads.length).toBe(2);
      const reply = (index: number, text: string) => {
        const request = pendingReads[index];
        request.socket.send(JSON.stringify({ id: request.id, result: { data: [{ ...latestTurn, items: [latestTurn.items[0], { ...latestTurn.items[1], text }] }, oldTurn] } }));
      };
      reply(1, "更新后的回复");
      await expect(page.getByText("更新后的回复", { exact: true })).toBeVisible();
      reply(0, "过期回复");
      await page.waitForTimeout(100);
      await expect(page.getByText("更新后的回复", { exact: true })).toBeVisible();
      await expect(page.getByText("过期回复", { exact: true })).toHaveCount(0);
    }
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  });
}

for (const newEpoch of [true, false]) {
  test(`远程恢复事件后自动重新打开加载失败的会话（${newEpoch ? "新代际" : "原代际"}）`, async ({ page }) => {
    const thread = { id: "remote-recovery-thread", name: "恢复中的远程会话", cwd: "/tmp/recovery", status: { type: "idle" }, turns: [] };
    const turn = { id: "remote-recovery-turn", status: "completed", items: [
      { id: "question", type: "userMessage", text: "恢复前的问题" },
      { id: "answer", type: "agentMessage", phase: "final_answer", text: "自动恢复后的会话正文" },
    ] };
    const initialEpoch = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const restoredEpoch = newEpoch ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" : initialEpoch;
    const hostId = "recovery-gateway";
    const remoteTarget = {
      name: "个人",
      online: true,
      busy: false,
      isGatewayHost: true,
      reference: { mode: "remote", gatewayId: hostId, account: { accountId: "account", accountUserId: "user" },
        target: { environmentId: "environment", installationId: "installation" } },
    };
    const resumes: string[] = [];
    const writes: string[] = [];
    const settingsReads: string[] = [];
    let releaseOutage!: () => void;
    const outage = new Promise<void>(resolve => { releaseOutage = resolve; });
    let releaseRecovery!: () => void;
    const recovery = new Promise<void>(resolve => { releaseRecovery = resolve; });
    let reportedOutage = false;
    let recovered = false;
    await page.addInitScript(({ hostId, remoteTarget }) => {
      localStorage.setItem("codex-mobile:language", "zh-CN");
      localStorage.setItem("codex-mobile:collapsed-projects", "[]");
      localStorage.setItem("codex-mobile.backend-registry.v1", JSON.stringify({
        version: 1, selectedBackendId: "all", backends: [{
          id: "remote", hostId, name: "网关", baseUrl: location.origin, token: "", enabled: true, order: 0,
          gatewayMode: "remote", gatewayQueue: true, remoteTargets: [remoteTarget],
        }],
      }));
    }, { hostId, remoteTarget });
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/host") return route.fulfill({ json: {
        hostId, appServerReady: true, httpPolling: true, followUpQueue: true,
        remote: { version: 1, supported: true, configured: true, authorized: true, paired: true,
          temporarilyOffline: false, state: "online", targets: [remoteTarget] },
      } });
      if (url.pathname === "/api/projects") return route.fulfill({ json: { projects: [thread.cwd], projectlessThreadIds: [] } });
      if (url.pathname === "/api/events") {
        if (url.searchParams.get("epoch") === initialEpoch) {
          if (!reportedOutage) {
            await outage;
            reportedOutage = true;
            return route.fulfill({ status: 503, json: { error: { code: "rpc-unavailable" } } });
          }
          await recovery;
        }
        return route.fulfill({ json: { epoch: recovered ? restoredEpoch : initialEpoch, cursor: 0,
          messages: [], requests: [], active: !recovered, updatedAt: Date.now(), reset: false } });
      }
      if (url.pathname !== "/api/rpc") return route.fulfill({ json: { items: [] } });
      const { message } = route.request().postDataJSON();
      if (message.method === "permissionProfile/list" || message.method === "config/read") settingsReads.push(message.method);
      if (message.method === "thread/resume") {
        expect(url.searchParams.get("mode")).toBe("remote");
        resumes.push(message.params.threadId);
        if (!recovered) return route.fulfill({ status: 503, json: { error: { code: "remote-upstream-unavailable" } } });
      }
      if (message.method === "thread/start" || message.method === "turn/start") writes.push(message.method);
      const emptyPage = { data: [], nextCursor: null };
      const results: Record<string, unknown> = {
        initialize: { gateway: { directRequests: true, eventLongPolling: true } },
        "thread/list": message.params?.sectionId ? emptyPage : { data: [thread], nextCursor: null },
        "threadSection/list": { data: [{ id: DESKTOP_PINNED_SECTION_ID }], nextCursor: null },
        "mobile/sidebar/summaries": emptyPage,
        "thread/resume": { thread, initialTurnsPage: { data: [turn], nextCursor: null }, model: "gpt-test" },
        "thread/turns/list": { data: [turn], nextCursor: null },
        "mobile/turns/details": { data: [turn], nextCursor: null },
      };
      return route.fulfill({ json: { id: message.id, result: results[message.method] ?? {} } });
    });

    await page.goto("/");
    const row = page.getByRole("button", { name: /恢复中的远程会话/ }).first();
    await expect(row).toBeVisible();
    const unavailable = page.waitForResponse(response => new URL(response.url()).pathname === "/api/events" && response.status() === 503);
    releaseOutage();
    await unavailable;
    await row.click();
    await expect(page.getByText("无法加载会话", { exact: true })).toBeVisible();
    expect(resumes).toEqual([thread.id]);

    const restored = page.waitForResponse(response => new URL(response.url()).pathname === "/api/events" && response.ok());
    recovered = true;
    releaseRecovery();
    await restored;
    await expect(page.getByText("自动恢复后的会话正文", { exact: true })).toBeVisible();
    await expect(page.getByText("无法加载会话", { exact: true })).toHaveCount(0);
    expect(resumes).toEqual([thread.id, thread.id]);
    expect(writes).toEqual([]);
    expect(settingsReads).toEqual([]);
  });
}
