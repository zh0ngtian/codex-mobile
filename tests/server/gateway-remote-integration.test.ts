// @vitest-environment node
import { randomUUID, createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OperationQueue } from '../../server/operation-queue.js';
import { OperationScheduler } from '../../server/operation-scheduler.js';
import { DESKTOP_PINNED_SECTION_ID } from '../../server/desktop-thread-pins.js';
import { GatewayRemoteServices } from '../../server/gateway-remote-services.js';
import { SidebarSummaryIndex } from '../../server/sidebar-summary-index.js';
import { HOSTED_SESSION_ID, HttpSessions } from '../../server/http-session.js';
import { TurnChangeHistory } from '../../server/turn-change-history.js';
import { rpcSignatureInput } from '../../server/rpc-replay.js';
import { canonical } from '../../server/follow-ups.js';
import { until } from './remote-session-fixture.js';
import WebSocket from 'ws';
import { expect, it, vi } from 'vitest';
import { createGateway } from '../../server/gateway.js';
import * as projectReader from '../../server/codex-projects.js';
import { gatewayRemote } from './fixtures/gateway-remote.js';

it.each([true, false])('Remote 按目标版本放行官方 Sidechat，目标支持=%s', async supported => {
  const parentId = randomUUID();
  const branch = { id: randomUUID(), ephemeral: false, attachedToThreadId: parentId };
  const f = await gatewayRemote(message => {
    if (message.method === 'thread/fork' || message.method === 'thread/resume') return { thread: branch };
    if (message.method === 'thread/list') return { data: [branch] };
  }, supported ? 'Codex Desktop/0.171.0-alpha.13.2 (test)' : 'codex-cli/0.163.0-alpha.11 (test)');
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver });
  const url = new URL(`http://127.0.0.1:${gateway.port}/api/rpc`);
  url.search = new URLSearchParams({ mode: 'remote', target: JSON.stringify(f.reference), sessionId: randomUUID() }).toString();
  const rpc = async (method: string, params: unknown, id: string | null = randomUUID()) => {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message: { id, method, params } }) });
    expect(response.status).toBe(200);
    return await response.json();
  };
  try {
    await rpc('initialize', { clientInfo: { name: 'mobile-official-sidechat-test', version: '1' }, capabilities: { experimentalApi: true } });
    await rpc('initialized', {}, null);
    const fork = { threadId: parentId, lastTurnId: randomUUID(), attachToSource: true, excludeTurns: true };
    const created = await rpc('thread/fork', fork);
    const upstreamForks = f.frames.filter(frame => frame.method === 'thread/fork');
    if (!supported) {
      expect(created).toMatchObject({ error: { code: -32602, message: expect.stringContaining('不支持官方 Sidechat') } });
      expect(upstreamForks).toEqual([]);
      return;
    }
    expect(created).toMatchObject({ result: { thread: branch } });
    expect(upstreamForks).toEqual([expect.objectContaining({ params: fork })]);
    const attached = { attachedToThreadId: parentId, useStateDbOnly: true };
    expect(await rpc('thread/list', attached)).toMatchObject({ result: { data: [branch] } });
    expect(f.frames).toContainEqual(expect.objectContaining({ method: 'thread/list', params: attached }));
    expect(await rpc('thread/resume', { threadId: branch.id, excludeTurns: true })).toMatchObject({ result: { thread: branch } });
  } finally { await gateway.close(); }
});

it('远程网页冷启动的每个握手和项目目录请求各完整核验一次', async () => {
  const f = await gatewayRemote();
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver });
  const url = new URL(`http://127.0.0.1:${gateway.port}/api/rpc`);
  url.search = new URLSearchParams({ mode: 'remote', target: JSON.stringify(f.reference), sessionId: randomUUID() }).toString();
  const rpc = (message: unknown) => fetch(url, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message }) });
  const initialize = (name: string) => rpc({ id: 1, method: 'initialize', params: { clientInfo: { name, version: '1' } } });
  try {
    // 网关及目标已有管理会话，重新打开网页时使用全新的公开会话。
    expect((await initialize('existing-browser')).status).toBe(200);
    expect((await rpc({ method: 'initialized' })).status).toBe(200);
    url.searchParams.set('sessionId', randomUUID());
    await writeFile(join(f.targetHome, '.codex-global-state.json'),
      JSON.stringify({ 'local-projects': { p: { id: 'p', rootPaths: [f.targetHome] } } }));
    const bundle = (f.runtime as any).bundle;
    const proof = vi.spyOn(bundle.provider, 'verifyBinding');
    const identity = vi.spyOn(bundle.loader, 'verifyIdentity');
    const expectOneProof = () => {
      expect(proof).toHaveBeenCalledTimes(1);
      expect(identity).toHaveBeenCalledTimes(1);
      proof.mockClear();
      identity.mockClear();
    };
    try {
      const start = await initialize('new-browser');
      expect(start.status).toBe(200);
      expect(await start.json()).toMatchObject({ result: { codexHome: f.targetHome, gateway: { directRequests: true } } });
      expectOneProof();
      const ready = await rpc({ method: 'initialized' });
      expect(ready.status).toBe(200);
      expectOneProof();
      expect(f.frames.filter(frame => frame.method === 'initialize' && frame.params.clientInfo.name === 'new-browser')).toHaveLength(1);

      const projects = new URL('/api/projects', url.origin);
      projects.search = url.search;
      for (let index = 0; index < 2; index++) {
        const response = await fetch(projects);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ projects: [f.targetHome] });
        expectOneProof();
      }
    } finally { identity.mockRestore(); proof.mockRestore(); }
  } finally { await gateway.close(); }
}, 15000);

it('已连接远程会话的设置读取和创建对话各只获取一次完整授权证明', async () => {
  const threadId = randomUUID();
  const f = await gatewayRemote(message => message.method === 'thread/start'
    ? { thread: { id: threadId } } : { method: message.method });
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver, accessToken: 'test-token' });
  const url = new URL(`http://127.0.0.1:${gateway.port}/api/rpc`);
  url.search = new URLSearchParams({ token: 'test-token', mode: 'remote', target: JSON.stringify(f.reference), sessionId: randomUUID() }).toString();
  const rpc = (message: unknown) => fetch(url, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message }) });
  try {
    const initialize = await rpc({ id: 1, method: 'initialize', params: { clientInfo: { name: 'settings-test', version: '1' } } });
    expect(initialize.status).toBe(200);
    expect((await rpc({ method: 'initialized' })).status).toBe(200);
    const proof = vi.spyOn((f.runtime as any).bundle.provider, 'verifyBinding');
    try {
      const methods = ['model/list', 'permissionProfile/list', 'config/read'];
      const responses = await Promise.all(methods.map((method, index) => rpc({ id: index + 2, method })));
      expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
      expect(await Promise.all(responses.map(response => response.json()))).toEqual(
        methods.map((method, index) => ({ id: index + 2, result: { method } })),
      );
      expect(f.frames.filter(frame => methods.includes(frame.method) && frame.params === undefined)
        .map(frame => frame.method).sort()).toEqual([...methods].sort());
      expect(proof).toHaveBeenCalledTimes(methods.length);
      proof.mockClear();
      const created = await rpc({ id: 5, method: 'thread/start', params: { cwd: null } });
      expect(created.status).toBe(200);
      expect(await created.json()).toMatchObject({ result: { thread: { id: threadId } } });
      expect(proof).toHaveBeenCalledTimes(1);
    } finally { proof.mockRestore(); }
  } finally { await gateway.close(); }
});

it('远程工作区冷启动只补缺失的展开项目，手动刷新完成后重新计时 30 秒', async () => {
  let round = 1;
  let projects: string[] = [];
  const f = await gatewayRemote(message => {
    switch (message.method) {
      case 'threadSection/list': return { data: [{ id: DESKTOP_PINNED_SECTION_ID }], nextCursor: null };
      case 'thread/list': {
        const cwd = message.params.cwd;
        const index = projects.indexOf(cwd);
        return { data: index < 0 ? [] : [{ id: String(index), name: `第 ${round} 轮会话`, cwd }], nextCursor: null };
      }
      case 'thread/loaded/list': return { data: round === 1 ? ['sidebar-branch'] : [], nextCursor: null };
      case 'thread/read': return { thread: { id: 'sidebar-branch', attachedToThreadId: '0',
        status: { type: round === 1 ? 'active' : 'idle' }, turns: ['private'] } };
      case 'model/list': return { data: [{ model: `model-${round}` }] };
      case 'account/rateLimits/read': return { rateLimits: { usedPercent: round } };
    }
  });
  projects = ['已有缓存', '待加载', '保持折叠'].map(name => join(f.targetHome, name));
  const [ours, missing] = projects;
  await Promise.all(projects.map(cwd => mkdir(cwd)));
  await writeFile(join(f.targetHome, '.codex-global-state.json'),
    JSON.stringify({ 'local-projects': Object.fromEntries(projects.map((cwd, id) => [id, { id: String(id), rootPaths: [cwd] }])) }));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver });
  const connect = async (name: string) => {
    const url = new URL(`http://127.0.0.1:${gateway.port}/api/rpc`);
    url.search = new URLSearchParams({ mode: 'remote', target: JSON.stringify(f.reference), sessionId: randomUUID() }).toString();
    const rpc = (message: unknown) => fetch(url, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message }) });
    const response = await rpc({ id: 1, method: 'initialize', params: { clientInfo: { name, version: '1' } } });
    expect(await response.json()).toMatchObject({ result: { gateway: { workspaceSnapshot: true } } });
    expect((await rpc({ method: 'initialized' })).status).toBe(200);
    return async (expanded: string[], refresh = false) => {
      const response = await rpc({ id: 2, method: 'mobile/workspace/read', params: {
        projects: { defaultCollapsed: true, exceptions: expanded }, prioritized: [], projectless: [], refresh,
      } });
      expect(response.status).toBe(200);
      return (await response.json() as any).result;
    };
  };
  const tracked = () => f.frames.filter(frame => [
    'command/exec', 'thread/list', 'threadSection/list', 'thread/loaded/list', 'model/list', 'account/rateLimits/read',
  ].includes(frame.method));
  const page = (cwd: string, version: number) => [cwd, { threads: [{ cwd, name: `第 ${version} 轮会话` }] }];
  const modelReads = () => f.frames.filter(frame => frame.method === 'model/list').length;
  try {
    await until(() => f.frames.some(frame => frame.method === 'account/rateLimits/read'));
    const first = await connect('first-browser');
    await vi.waitFor(async () => expect(await first([])).toMatchObject({
      projectState: { projects: expect.arrayContaining(projects) }, pins: { threads: [] }, summaries: [],
      sidechatSummaries: [{ id: 'sidebar-branch', attachedToThreadId: '0', status: { type: 'active' } }],
      sidechatSummariesRevision: expect.any(Number),
      models: [{ model: 'model-1' }], rateLimits: { rateLimits: { usedPercent: 1 } }, view: { pages: [] },
    }));
    expect(f.frames.filter(frame => frame.method === 'thread/list' && frame.params.cwd)).toHaveLength(0);

    const initiallyTracked = tracked().length;
    expect(await first([ours])).toMatchObject({ view: { pages: [page(ours, 1)] } });
    expect(tracked().slice(initiallyTracked)).toMatchObject([{ method: 'thread/list', params: { cwd: ours } }]);
    const second = await connect('second-browser');
    const beforeMissing = tracked().length;
    const snapshots = await Promise.all([first([ours, missing]), second([ours, missing])]);
    for (const snapshot of snapshots) {
      expect(snapshot.view.pages).toHaveLength(2);
      for (const cwd of [ours, missing]) {
        expect(snapshot.view.pages.find(([project]: [string]) => project === cwd)).toMatchObject(page(cwd, 1));
      }
    }
    expect(tracked().slice(beforeMissing)).toMatchObject([{ method: 'thread/list', params: { cwd: missing } }]);
    const cold = await connect('cold-browser');
    const beforeCold = tracked().length;
    expect(await cold([ours, missing])).toEqual(snapshots[0]);
    expect(tracked()).toHaveLength(beforeCold);

    await vi.advanceTimersByTimeAsync(20_000);
    round = 2;
    const summaryEvents = vi.spyOn(SidebarSummaryIndex.prototype, 'observe');
    try {
      const completed = { method: 'thread/status/changed', params: { threadId: 'sidebar-branch', status: { type: 'idle' } } };
      f.prompts.get('codex-mobile-follow-ups')!(completed);
      await until(() => summaryEvents.mock.calls.some(([message]) => message.params?.threadId === 'sidebar-branch'));
    } finally { summaryEvents.mockRestore(); }
    const beforeManual = modelReads();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const projectState = GatewayRemoteServices.prototype.projectState;
    const holdManual = vi.spyOn(GatewayRemoteServices.prototype, 'projectState')
      .mockImplementationOnce(async function (this: GatewayRemoteServices, ...args) {
        await held;
        return projectState.apply(this, args);
      });
    const manual = second([ours, missing], true);
    void manual.catch(() => undefined);
    try {
      await until(() => holdManual.mock.calls.length === 1 && modelReads() === beforeManual + 1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(modelReads()).toBe(beforeManual + 1);
    } finally {
      holdManual.mockRestore();
      release();
    }
    const refreshed = await manual;
    expect(refreshed).toMatchObject({
      models: [{ model: 'model-2' }], summaries: [],
      sidechatSummaries: [{ id: 'sidebar-branch', attachedToThreadId: '0', status: { type: 'idle' } }],
    });
    expect(refreshed.sidechatSummariesRevision).toBeGreaterThan(snapshots[0].sidechatSummariesRevision);
    round = 3;
    await vi.advanceTimersByTimeAsync(29_999);
    expect((await cold([ours, missing])).models).toEqual([{ model: 'model-2' }]);
    expect(modelReads()).toBe(beforeManual + 1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(async () => expect(await cold([ours, missing])).toMatchObject({
      models: [{ model: 'model-3' }], rateLimits: { rateLimits: { usedPercent: 3 } },
    }));
    expect(modelReads()).toBe(beforeManual + 2);
    expect(f.frames.some(frame => frame.method === 'thread/list' && frame.params.cwd === projects[2])).toBe(false);
  } finally {
    await gateway.close();
    vi.useRealTimers();
  }
}, 15000);

it('无项目创建和官方分叉经回执确认使用 daemon 默认目录后沿用实时差异统计', async () => {
  const projectlessId = randomUUID();
  const explicitId = randomUUID();
  const defaultBranchId = randomUUID();
  const explicitBranchId = randomUUID();
  const projectBranchId = randomUUID();
  const unmatchedBranchId = randomUUID();
  let directory = '';
  const f = await gatewayRemote(message => {
    const { method, params } = message;
    if (method === 'thread/start') return {
      cwd: directory, thread: { id: params.cwd === null ? projectlessId : explicitId, cwd: directory, gitInfo: null },
    };
    if (method === 'thread/fork') {
      const cwd = params.threadId === explicitId ? join(directory, 'project') : directory;
      const id = params.threadId === explicitId ? projectBranchId : params.cwd ? explicitBranchId
        : params.threadId === projectlessId ? defaultBranchId : unmatchedBranchId;
      return { cwd, thread: { id, attachedToThreadId: id === unmatchedBranchId ? projectlessId : params.threadId, ephemeral: false, cwd, gitInfo: null } };
    }
  }, 'Codex Desktop/0.171.0-alpha.13.2 (test)');
  directory = join(f.targetHome, 'app-server-daemon');
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver });
  const url = new URL(`http://127.0.0.1:${gateway.port}/api/rpc`);
  url.search = new URLSearchParams({ mode: 'remote', target: JSON.stringify(f.reference), sessionId: randomUUID() }).toString();
  const rpc = (message: unknown) => fetch(url, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message }) });
  const observe = vi.spyOn(TurnChangeHistory.prototype, 'observe');
  try {
    expect((await rpc({ id: 1, method: 'initialize', params: { clientInfo: { name: 'daemon-default-test', version: '1' } } })).status).toBe(200);
    expect((await rpc({ method: 'initialized' })).status).toBe(200);
    for (const [cwd, id] of [[null, projectlessId], [directory, explicitId]]) {
      const create = await rpc({ id: 2, method: 'thread/start', params: { cwd } });
      expect(await create.json()).toMatchObject({ result: { thread: { id } } });
    }
    for (const [threadId, id, cwd] of [
      [projectlessId, defaultBranchId], [projectlessId, explicitBranchId, directory], [explicitId, projectBranchId],
      [randomUUID(), unmatchedBranchId],
    ]) {
      const fork = await rpc({ id: 3, method: 'thread/fork', params: { threadId, lastTurnId: randomUUID(), attachToSource: true, excludeTurns: true, ...(cwd ? { cwd } : {}) } });
      expect(await fork.json()).toMatchObject({ result: { thread: { id } } });
    }
    expect(observe.mock.calls.filter(call => call[1]?.defaultWorkspace).map(call => call[0].params?.thread.id)).toEqual([projectlessId, defaultBranchId]);
  } finally { observe.mockRestore(); await gateway.close(); }
});

it('远程网页在一次授权等待中收齐已就绪的连续事件', async () => {
  const f = await gatewayRemote();
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver, accessToken: 'test-token' });
  const url = new URL(`http://127.0.0.1:${gateway.port}/api/rpc`);
  url.search = new URLSearchParams({ token: 'test-token', mode: 'remote', target: JSON.stringify(f.reference), sessionId: randomUUID() }).toString();
  const rpc = (message: unknown) => fetch(url, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message }) });
  const controller = new AbortController();
  try {
    const initialize = await rpc({ id: 1, method: 'initialize', params: { clientInfo: { name: 'events-test', version: '1' } } });
    expect(await initialize.json()).toMatchObject({ result: { gateway: { eventLongPolling: true } } });
    expect((await rpc({ method: 'initialized' })).status).toBe(200);
    const endpoint = new URL(url);
    endpoint.pathname = '/api/events';
    const first = await (await fetch(endpoint)).json() as any;
    endpoint.searchParams.set('after', String(first.cursor));
    endpoint.searchParams.set('epoch', first.epoch);
    endpoint.searchParams.set('wait', '1');
    const proof = vi.spyOn((f.runtime as any).bundle.provider, 'verifyBinding');
    let waiting: { eventReaders: Set<unknown> } | undefined;
    const readEvents = HttpSessions.prototype.readEvents;
    const read = vi.spyOn(HttpSessions.prototype, 'readEvents').mockImplementation(function (this: HttpSessions, ...args) {
      if (args[4]) waiting = (this as any).sessions.get(args[0]);
      return readEvents.apply(this, args);
    });
    try {
      const poll = fetch(endpoint, { signal: controller.signal });
      void poll.catch(() => {});
      await until(() => Boolean(waiting?.eventReaders.size));
      const notifications = Array.from({ length: 8 }, (_, index) => ({ method: 'item/completed', params: {
        threadId: 'thread', turnId: 'turn', item: { id: `answer-${index}`, type: 'agentMessage', text: '新回复' },
      } }));
      const publish = f.prompts.get('events-test')!;
      for (const notification of notifications) publish(notification);
      const response = await poll;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ epoch: first.epoch, cursor: first.cursor + notifications.length, messages: notifications });
      // 当前同会话的等待请求已授权，收到的事件和这次 HTTP 交付共用其绑定证明。
      expect(proof).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); proof.mockRestore(); }
  } finally { controller.abort(); await gateway.close(); }
});

it('本机授权测量记录真实 Relay 收发和首个完整回复标记', async () => {
  const threadId = randomUUID();
  const marker = 'CDXTIMING-REMOTE-REPLY';
  const f = await gatewayRemote(message => message.method === 'turn/start'
    ? { turn: { id: 'turn', status: 'inProgress' } } : undefined);
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver, accessToken: 'test-token' });
  const url = new URL(`http://127.0.0.1:${gateway.port}/api/rpc`);
  url.search = new URLSearchParams({ token: 'test-token', mode: 'remote', target: JSON.stringify(f.reference), sessionId: randomUUID() }).toString();
  const headers = { 'x-codex-timing-marker': marker };
  const rpc = (message: unknown, trace = false) => fetch(url, { method: 'POST', headers: trace ? headers : undefined,
    body: JSON.stringify({ requestId: randomUUID(), message }) });
  const timing = (response: Response) => JSON.parse(response.headers.get('x-codex-remote-timing') ?? 'null');
  try {
    expect((await rpc({ id: 1, method: 'initialize', params: { clientInfo: { name: 'timing-test', version: '1' } } })).status).toBe(200);
    expect((await rpc({ method: 'initialized' })).status).toBe(200);
    expect(timing(await rpc({ id: 2, method: 'model/list' }))).toBeNull();
    const read = timing(await rpc({ id: 3, method: 'model/list' }, true));
    expect(read).toEqual({ receivedAt: expect.any(Number), sentAt: expect.any(Number), returnedAt: expect.any(Number) });
    expect(read.sentAt).toBeGreaterThanOrEqual(read.receivedAt);
    expect(read.returnedAt).toBeGreaterThanOrEqual(read.sentAt);
    const start = timing(await rpc({ id: 4, method: 'turn/start', params: { threadId, input: [] } }, true));
    expect(start.sentAt).toBeGreaterThanOrEqual(start.receivedAt);
    expect(start.returnedAt).toBeGreaterThanOrEqual(start.sentAt);
    const endpoint = new URL(url); endpoint.pathname = '/api/events';
    const first = await (await fetch(endpoint)).json() as { epoch: string; cursor: number };
    endpoint.searchParams.set('epoch', first.epoch); endpoint.searchParams.set('after', String(first.cursor)); endpoint.searchParams.set('wait', '1');
    const publish = f.prompts.get('timing-test')!;
    const delta = (delta: string) => ({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'turn', itemId: 'answer', delta } });
    publish(delta('CDXTIMING-'));
    const partial = await fetch(endpoint, { headers });
    expect(timing(partial)).toBeNull();
    const page = await partial.json() as { cursor: number };
    endpoint.searchParams.set('after', String(page.cursor));
    publish(delta('REMOTE-REPLY'));
    const response = await fetch(endpoint, { headers });
    expect(await response.json()).toMatchObject({ messages: [{ method: 'item/started', params: {
      threadId, turnId: 'turn', item: { id: 'answer', type: 'agentMessage', text: marker },
    } }] });
    expect(timing(response)).toEqual({ receivedAt: expect.any(Number), replyArrivedAt: expect.any(Number), replyPublishedAt: expect.any(Number) });
    expect(timing(response).replyArrivedAt).toBeGreaterThanOrEqual(start.returnedAt);
    expect(timing(response).replyPublishedAt).toBeGreaterThanOrEqual(timing(response).replyArrivedAt);
    endpoint.searchParams.delete('wait');
    expect(timing(await fetch(endpoint))).toBeNull();
    const unauthorized = new URL(endpoint); unauthorized.searchParams.delete('token');
    const denied = await fetch(unauthorized, { headers });
    expect(denied.status).toBe(401);
    expect(timing(denied)).toBeNull();
  } finally { await gateway.close(); }
}, 15000);

it('另一台设备正在握手时，公开项目目录和会话初始化都返回成功', async () => {
  const f = await gatewayRemote();
  const other = { environmentId: 'remote-env', installationId: 'remote-install' };
  await f.runtime.acceptTarget(other);
  const reference = (await f.resolver.directory()).data.targets.find(target => !target.isGatewayHost)!.reference;
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver });
  const endpoint = new URL(`http://127.0.0.1:${gateway.port}/api/projects`);
  endpoint.searchParams.set('mode', 'remote');
  endpoint.searchParams.set('target', JSON.stringify(f.reference));
  await writeFile(join(f.targetHome, '.codex-global-state.json'), JSON.stringify({ 'local-projects': { p: { id: 'p', rootPaths: [f.targetHome] } } }));
  let releaseProjects!: () => void; let releaseHandshake!: () => void;
  const projectsGate = new Promise<void>(resolve => { releaseProjects = resolve; });
  const handshakeGate = new Promise<void>(resolve => { releaseHandshake = resolve; });
  let reading = false; let opening = false;
  const reader = projectReader.readCodexProjectState;
  vi.spyOn(projectReader, 'readCodexProjectState').mockImplementation(async (...args) => {
    const state = await reader(...args);
    reading = true;
    await projectsGate;
    return state;
  });
  const controller = (f.runtime as any).bundle.controller;
  const original = controller.createManagementSession.bind(controller);
  vi.spyOn(controller, 'createManagementSession').mockImplementation(async (...args: any[]) => {
    if (args[0].environmentId === other.environmentId) { opening = true; await handshakeGate; }
    return original(...args);
  });
  let session: ReturnType<typeof f.runtime.createManagementSession> | undefined;
  const response = fetch(endpoint);
  void response.catch(() => undefined);
  try {
    await until(() => reading);
    const target = await f.resolver.resolve(reference);
    session = target.createManagementSession();
    void session.catch(() => undefined);
    await until(() => opening);
    const rpc = new URL(endpoint);
    rpc.pathname = '/api/rpc';
    rpc.searchParams.set('sessionId', randomUUID());
    const initialized = fetch(rpc, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(),
      message: { id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '1' } } } }) });
    releaseProjects();
    const [returned, connected] = await Promise.all([response, initialized]);
    expect([returned.status, connected.status]).toEqual([200, 200]);
    expect(await returned.json()).toMatchObject({ projects: [f.targetHome] });
    expect(await connected.json()).toMatchObject({ result: { codexHome: f.targetHome } });
  } finally {
    releaseProjects(); releaseHandshake();
    await (await session?.catch(() => undefined))?.settled();
    await gateway.close();
  }
}, 15000);

it('公开网关目录、HTTP、WS 与附件均沿唯一 Runtime，网关本机在 Remote 模式也不使用 Local', async () => {
  const f = await gatewayRemote();
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver, accessToken: 'test-token' });
  const origin = `http://127.0.0.1:${gateway.port}`;
  const url = (path: string) => {
    const url = new URL(path, origin); url.searchParams.set('token', 'test-token'); url.searchParams.set('mode', 'remote'); url.searchParams.set('target', JSON.stringify(f.reference)); return url;
  };
  let socket: WebSocket | undefined;
  try {
    const host = await (await fetch(url('/api/host'))).json() as any;
    expect(host.remote).toMatchObject({ version: 1, supported: true, authorized: true, paired: true });
    expect(host.remote.targets[0].reference.mode).toBe('remote');
    const session = randomUUID();
    const rpc = async (message: unknown) => {
      const input = url('/api/rpc'); input.searchParams.set('sessionId', session);
      const response = await fetch(input, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message }) });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await rpc({ id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '1' } } })).body.result.codexHome).toBe(f.targetHome);
    await rpc({ method: 'initialized' });
    expect((await rpc({ id: 2, method: 'thread/read', params: { threadId: 'thread' } })).body).toMatchObject({ result: { ok: true } });
    const proof = vi.spyOn((f.runtime as any).bundle.provider, 'verifyBinding');
    try {
      const snapshotUrl = url('/api/read-snapshot'); snapshotUrl.searchParams.set('sessionId', session);
      const snapshot = await fetch(snapshotUrl, { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message: { id: 5, method: 'thread/read', params: { threadId: 'thread' } } }) });
      expect(snapshot.status).toBe(200);
      expect(await snapshot.json()).toMatchObject({ message: { result: { ok: true } } });
      expect(proof).toHaveBeenCalledTimes(4);
    } finally { proof.mockRestore(); }
    const wsUrl = url('/ws'); wsUrl.protocol = 'ws:'; socket = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => { socket!.once('open', resolve); socket!.once('error', reject); });
    const request = (message: unknown) => new Promise<any>((resolve, reject) => {
      socket!.once('message', data => resolve(JSON.parse(data.toString()))); socket!.once('error', reject); socket!.send(JSON.stringify(message));
    });
    expect((await request({ id: 3, method: 'initialize', params: { clientInfo: { name: 'stream-test', version: '1' } } })).result.codexHome).toBe(f.targetHome);
    socket.send(JSON.stringify({ method: 'initialized' }));
    expect(await request({ id: 4, method: 'thread/read', params: { threadId: 'thread' } })).toMatchObject({ id: 4, result: { ok: true } });
    const uploadId = randomUUID(); const response = await fetch(url('/api/uploads/file'), { method: 'POST',
      headers: { 'x-codex-upload-id': uploadId, 'x-codex-file-name': 'sample.txt', 'content-type': 'text/plain' }, body: 'gateway upload bytes' });
    expect([201, 202]).toContain(response.status);
    let upload = await response.json() as any;
    const untilUpload = Date.now() + 15000;
    while (upload.accepted === true && Date.now() < untilUpload) {
      // 耐久 ACK 可先于物理上传完成；仅查询原 UUID，绝不重新 POST。
      const query = url('/api/uploads/operations'); query.searchParams.set('requestId', uploadId);
      const completed = await fetch(query); expect([201, 202]).toContain(completed.status);
      upload = await completed.json();
      if (upload.accepted === true) await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(upload.path).toContain(f.targetHome);
    const download = url('/api/files/download/sample.txt'); download.searchParams.set('path', upload.path);
    expect(await (await fetch(download)).text()).toBe('gateway upload bytes');
    expect(f.connections).toHaveLength(1);
    expect(f.frames.filter(message => message.method === 'thread/read')).toHaveLength(2);
    f.setManaged({ accountUserId: 'different-user' });
    expect((await fetch(download)).status).toBe(503);
  } finally { socket?.terminate(); await gateway.close(); }
}, 30000);

it('Remote 图片缩略图与文件下载只使用能自然结束的文件读取命令', async () => {
  const f = await gatewayRemote();
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver });
  const path = join(f.targetHome, '中文 图片.svg');
  const bytes = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16"></svg>';
  const endpoint = (route: string) => {
    const url = new URL(route, `http://127.0.0.1:${gateway.port}`);
    url.search = new URLSearchParams({ mode: 'remote', target: JSON.stringify(f.reference), path, thumbnail: '1' }).toString();
    return url;
  };
  try {
    await writeFile(path, bytes);
    const preview = await fetch(endpoint('/api/images/preview'));
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-type')).toBe('image/jpeg');
    expect((await preview.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const download = await fetch(endpoint('/api/files/download/image.svg'));
    expect(download.status).toBe(200);
    expect(await download.text()).toBe(bytes);
    const fileCalls = f.frames.filter(frame => frame.params?.processId?.startsWith('codex-mobile-file:'));
    expect(fileCalls.length).toBeGreaterThan(0);
    expect(fileCalls.every(frame => frame.method === 'command/exec'
      && frame.params.streamStdin === false && frame.params.streamStdoutStderr === false)).toBe(true);
  } finally { await gateway.close(); }
}, 15000);

it('官方 Relay 断开时保留客户端连接，恢复后旧审批不能提交给新代际', async () => {
  const f = await gatewayRemote();
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1',
    staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver, accessToken: 'token' });
  const sessionId = randomUUID();
  const url = (path: string) => {
    const result = new URL(path, `http://127.0.0.1:${gateway.port}`);
    result.searchParams.set('token', 'token'); result.searchParams.set('mode', 'remote');
    result.searchParams.set('target', JSON.stringify(f.reference)); result.searchParams.set('sessionId', sessionId);
    return result;
  };
  const httpRequest = (message: unknown) => fetch(url('/api/rpc'), { method: 'POST', body: JSON.stringify({ requestId: randomUUID(), message }) });
  const wsUrl = url('/ws'); wsUrl.protocol = 'ws:';
  let socket: WebSocket | undefined;
  const initialize = { id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '1' } } };
  try {
    expect((await httpRequest(initialize)).status).toBe(200);
    expect((await httpRequest({ method: 'initialized' })).status).toBe(200);
    const events = await fetch(url('/api/events'));
    expect(events.status).toBe(200);
    const { epoch: originalEpoch, cursor } = await events.json() as { epoch: string; cursor: number };
    socket = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => { socket!.once('open', resolve); socket!.once('error', reject); });
    const wsMessages: any[] = [];
    socket.on('message', data => wsMessages.push(JSON.parse(data.toString())));
    const wsRequest = async (message: { id: number | string; method?: string; params?: unknown; result?: unknown }) => {
      const offset = wsMessages.length;
      socket!.send(JSON.stringify(message));
      const reply = () => wsMessages.slice(offset).find(value => value.id === message.id && value.method == null);
      await until(() => reply() !== undefined || socket!.readyState !== WebSocket.OPEN);
      return reply();
    };
    expect(await wsRequest({ ...initialize, params: { clientInfo: { name: 'stream', version: '1' } } })).toMatchObject({ id: 1, result: { codexHome: f.targetHome } });
    socket.send(JSON.stringify({ method: 'initialized' }));
    const prompt = { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread', turnId: 'turn' } };
    f.prompts.get('stream')!(prompt);
    await until(() => wsMessages.some(message => message.method === prompt.method));
    const originalApproval = wsMessages.find(message => message.method === prompt.method).id;
    const pendingPage = url('/api/events');
    pendingPage.searchParams.set('epoch', originalEpoch);
    pendingPage.searchParams.set('after', String(cursor));
    pendingPage.searchParams.set('wait', '1');
    const readEvents = vi.spyOn(HttpSessions.prototype, 'readEvents');
    const pending = fetch(pendingPage, { signal: AbortSignal.timeout(4000) });
    void pending.catch(() => {});
    try { await until(() => readEvents.mock.calls.some(call => call[0] === sessionId && call[4] === true)); }
    finally { readEvents.mockRestore(); }
    const target = { env_id: 'local-env', installation_id: 'local-install', kind: 'single', online: false, busy: false };
    f.setTargets([target]); await f.runtime.refreshTargets();
    f.connections[0]!.terminate();
    await until(() => f.runtime.status().state === 'offline');
    expect((await pending).status).toBe(204);
    const paused = await fetch(url('/api/events'));
    expect(paused.status).toBe(204);
    expect(await paused.text()).toBe('');
    const reading = { id: 2, method: 'thread/read', params: { threadId: 'thread' } };
    const failed = await httpRequest(reading);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ error: { code: 'remote-upstream-unavailable' } });
    await expect(wsRequest(reading)).resolves.toMatchObject({ id: 2, error: { data: { code: 'remote-upstream-unavailable' } } });
    expect(socket.readyState).toBe(WebSocket.OPEN);
    await until(() => f.connections.length > 1 && f.runtime.status().state === 'online');
    f.setTargets([{ ...target, online: true }]); await f.runtime.refreshTargets();
    const previousPage = url('/api/events');
    previousPage.searchParams.set('epoch', originalEpoch);
    previousPage.searchParams.set('after', String(Number.MAX_SAFE_INTEGER));
    const resumed = await fetch(previousPage);
    expect(resumed.status).toBe(200);
    const resumedEvents = await resumed.json() as { epoch: string; reset: boolean };
    expect(resumedEvents).toMatchObject({ reset: true });
    expect(resumedEvents.epoch).not.toBe(originalEpoch);
    await until(() => wsMessages.some(message => message.method === 'mobile/reset'));
    f.prompts.get('stream')!(prompt);
    await until(() => wsMessages.filter(message => message.method === prompt.method).length === 2);
    const newApproval = wsMessages.filter(message => message.method === prompt.method).at(-1).id;
    expect(newApproval).not.toBe(originalApproval);
    expect(wsMessages).toContainEqual({ method: 'serverRequest/resolved', params: { requestId: originalApproval, threadId: 'thread' } });
    await expect(wsRequest({ id: originalApproval, result: { decision: 'accept' } })).resolves.toMatchObject({ error: { message: '原审批请求已失效' } });
    expect(f.frames.some(message => message.id === prompt.id && message.result?.decision === 'accept')).toBe(false);
    await expect(wsRequest({ id: newApproval, result: { decision: 'accept' } })).resolves.toMatchObject({ id: newApproval });
    expect(f.frames.some(message => message.id === prompt.id && message.result?.decision === 'accept')).toBe(true);
    await expect(wsRequest({ ...reading, id: 3 })).resolves.toMatchObject({ id: 3, result: { ok: true } });
    f.setManaged({ accountUserId: 'different-user' });
    const revoked = await fetch(url('/api/events'));
    expect(revoked.status).toBe(503);
    expect(await revoked.json()).toMatchObject({ error: { code: 'identity-changed' } });
  } finally { socket?.terminate(); await gateway.close(); }
}, 15000);

it('普通操作离线直接失败，只有排队消息跨手机共享、CAS编辑并在重启恢复后发送', async () => {
  const f = await gatewayRemote(message => message.method === 'turn/start' ? { turn: { id: 'turn', status: 'inProgress' } } : undefined);
  const targets = [{ env_id: 'local-env', installation_id: 'local-install', kind: 'single', online: false, busy: false }];
  f.setTargets(targets); await f.runtime.refreshTargets();
  const options = { host: '127.0.0.1', port: 0, mode: 'external' as const, upstreamUrl: 'ws://127.0.0.1:1', staticDir: null,
    codexHome: f.gatewayHome, targetResolver: f.resolver, accessToken: 'token' };
  let gateway = await createGateway(options); let origin = `http://127.0.0.1:${gateway.port}`;
  const url = (path: string, remote = true) => { const endpoint = new URL(path, origin); endpoint.searchParams.set('token', 'token'); if (remote) { endpoint.searchParams.set('mode', 'remote'); endpoint.searchParams.set('target', JSON.stringify(f.reference)); } return endpoint; };
  const sessionId = randomUUID();
  const post = async (path: string, body: unknown) => { const endpoint = url(path); endpoint.searchParams.set('sessionId', sessionId); const response = await fetch(endpoint, { method: 'POST', body: JSON.stringify(body) }); return { status: response.status, body: await response.json() as any }; };
  const input = { action: 'enqueue', id: randomUUID(), threadId: 'thread', inputText: 'original', text: 'original', attachmentCount: 0, extraInput: [], settings: {} };
  try {
    expect((await post('/api/rpc', { requestId: randomUUID(), message: { id: 1, method: 'initialize', params: {} } })).status).toBe(503);
    for (const method of ['turn/start', 'thread/start']) expect((await post('/api/rpc', { requestId: randomUUID(), message: { id: 2, method, params: { threadId: 'thread', input: [] } } })).status).toBe(503);
    expect((await (await fetch(url('/api/queue'))).json() as any).items).toEqual([]);
    expect((await post('/api/follow-ups', input)).status).toBe(200);
    const local = await (await fetch(url('/api/follow-ups', false))).json() as any;
    expect(local.items).toMatchObject([{ id: input.id, state: 'queued', text: 'original' }]);
    expect(JSON.stringify(local)).not.toMatch(/codexHome|authorizationKey|generation/);
    expect((await post('/api/follow-ups', { action: 'edit', id: input.id, revision: 1, inputText: 'edited by another phone', text: 'edited by another phone', mentions: [] })).status).toBe(200);
    expect((await post('/api/follow-ups', { action: 'cancel', id: input.id, revision: 1 })).status).toBe(409);
    const query = url('/api/follow-ups'); query.searchParams.set('requestId', input.id);
    expect(await (await fetch(query)).json()).toMatchObject({ accepted: true, operation: { id: input.id } });
    await gateway.close(); f.setTargets(targets.map(value => ({ ...value, online: true }))); await f.runtime.refreshTargets();
    gateway = await createGateway(options); origin = `http://127.0.0.1:${gateway.port}`;
    await until(() => f.frames.some(message => message.method === 'turn/start'), 15000);
    const sent = f.frames.filter(message => message.method === 'turn/start'); expect(sent).toHaveLength(1);
    expect(sent[0].params).toMatchObject({ clientUserMessageId: input.id, input: [{ text: 'edited by another phone' }] });
    expect(f.frames.filter(message => message.method === 'thread/start')).toHaveLength(0); expect(f.connections).toHaveLength(1);
    await gateway.close(); gateway = await createGateway(options); origin = `http://127.0.0.1:${gateway.port}`;
    expect((await post('/api/follow-ups', input)).status).toBe(200); // 原接收指纹在编辑和终态后仍幂等。
    expect(f.frames.filter(message => message.method === 'turn/start')).toHaveLength(1);
  } finally { await gateway.close(); }
}, 30000);

it('Remote离线标题和附件不进入普通队列，也不保留待上传文件', async () => {
  const f = await gatewayRemote(); f.setTargets([{ env_id: 'local-env', installation_id: 'local-install', kind: 'single', online: false, busy: false }]); await f.runtime.refreshTargets();
  const gateway = await createGateway({ host: '127.0.0.1', port: 0, mode: 'external', upstreamUrl: 'ws://127.0.0.1:1', staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver });
  const url = (path: string) => { const endpoint = new URL(path, `http://127.0.0.1:${gateway.port}`); endpoint.searchParams.set('mode', 'remote'); endpoint.searchParams.set('target', JSON.stringify(f.reference)); return endpoint; };
  try {
    const id = randomUUID(); expect((await fetch(url('/api/threads/title-summary'), { method: 'POST', headers: { 'x-codex-operation-id': id }, body: JSON.stringify({ threadId: 'thread' }) })).status).toBe(503);
    const uploaded = await fetch(url('/api/uploads/file'), { method: 'POST', headers: { 'x-codex-upload-id': randomUUID(), 'x-codex-file-name': 'file.txt' }, body: 'offline bytes' }); expect(uploaded.status).toBe(503);
    await expect(readFile(join(f.gatewayHome, 'codex-mobile-operations', 'operations.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.frames.filter(message => message.method === 'thread/start')).toHaveLength(0);
  } finally { await gateway.close(); }
}, 15000);

it('一次迁移保留追问终态和原UUID，缺WAL的已领取项不重发，旧普通操作保持冻结', async () => {
  const f = await gatewayRemote(); const context = await f.resolver.operationContext(f.reference);
  const directory = join(f.gatewayHome, 'codex-mobile-operations');
  const queue = new OperationQueue({ directory, gatewayId: context.gatewayId, authorize: (value, action) => f.resolver.authorizeOperation(value, action) });
  const record = (threadId: string) => {
    const payload = { threadId, inputText: 'saved body', text: 'saved body', attachmentCount: 0, extraInput: [], settings: {} };
    return { ...payload, id: randomUUID(), operationId: randomUUID(), fingerprint: createHash('sha256').update(canonical(payload)).digest('hex'), revision: 1, state: 'queued' as const };
  };
  const unknown = record('unknown'); const sent = record('sent');
  await queue.enqueueFollowUp(context, unknown); const claimed = await queue.claimNext(context.businessKey); expect(claimed!.id).toBe(unknown.id);
  await queue.enqueueFollowUp(context, sent); await queue.changeFollowUp(sent.id, 1, 'transition', item => { item.state = 'succeeded'; });
  const ordinary = randomUUID(); const ordinaryMessage = { id: 17, method: 'turn/start', params: { threadId: 'ordinary', input: [{ type: 'text', text: 'must stay paused' }] } };
  await queue.submit({ id: ordinary, context, conversationId: 'ordinary',
    body: { kind: 'rpc-v1', sessionId: HOSTED_SESSION_ID, requestId: ordinary, message: ordinaryMessage }, settings: { source: 'public-rpc-v1' }, attachmentRefs: [],
    rpcReceipt: { sessionId: HOSTED_SESSION_ID, requestId: ordinary, method: 'turn/start', signature: createHash('sha256').update(rpcSignatureInput(ordinaryMessage)).digest('hex') } });
  const original = await readFile(join(directory, 'operations.json'), 'utf8');
  await mkdir(join(f.gatewayHome, 'codex-mobile-follow-ups'));
  await writeFile(join(f.gatewayHome, 'codex-mobile-follow-ups', 'queue.json'), JSON.stringify({ version: 1, records: [sent] }));
  const options = { host: '127.0.0.1', port: 0, mode: 'external' as const, upstreamUrl: 'ws://127.0.0.1:1', staticDir: null, codexHome: f.gatewayHome, targetResolver: f.resolver };
  let gateway = await createGateway(options);
  const url = () => { const endpoint = new URL(`http://127.0.0.1:${gateway.port}/api/follow-ups`); endpoint.searchParams.set('mode', 'remote'); endpoint.searchParams.set('target', JSON.stringify(f.reference)); return endpoint; };
  try {
    let state: any;
    for (let i = 0; i < 100; i++) { state = await (await fetch(url())).json(); if (state.items?.[0]?.state === 'uncertain') break; await new Promise(resolve => setTimeout(resolve, 20)); }
    expect(state.items).toMatchObject([{ id: unknown.id, state: 'uncertain' }]);
    const historyUrl = url(); historyUrl.pathname = '/api/queue';
    expect((await (await fetch(historyUrl)).json() as any).items).toMatchObject([{ id: ordinary, legacyPaused: true, state: 'queued' }]);
    expect(f.frames.filter(message => message.method === 'turn/start')).toHaveLength(0);
    expect(await readFile(join(directory, 'operations.json'), 'utf8')).toBe(original);
    await gateway.close(); gateway = await createGateway(options);
    expect((await (await fetch(url())).json() as any).items).toHaveLength(1);
    const duplicate = await fetch(url(), { method: 'POST', body: JSON.stringify({ ...sent, action: 'enqueue' }) }); expect(duplicate.status).toBe(200);
    expect(f.frames.filter(message => message.method === 'turn/start')).toHaveLength(0);
    expect(await readFile(join(directory, 'operations.json'), 'utf8')).toBe(original);
  } finally { await gateway.close(); }
}, 15000);

it.each([
  { method: 'thread/resume', params: { threadId: 'test', excludeTurns: true, initialTurnsPage: { limit: 5, itemsView: 'summary' } } },
  { method: 'thread/start', params: { cwd: null } },
])('Remote $method 不等待观察登记，关闭仍等待后台登记收尾', async ({ method, params }) => {
  const f = await gatewayRemote();
  const context = await f.resolver.operationContext(f.reference);
  const services = await GatewayRemoteServices.create(await f.resolver.resolve(f.reference), f.gatewayHome);
  let done!: () => void;
  const observation = new Promise<void>(resolve => { done = resolve; });
  const onResponse = vi.fn(() => observation);
  const scheduler = new OperationScheduler({
    directRequests: true, directory: join(f.gatewayHome, 'ledger'), gatewayId: 'gateway',
    gatewayCodexHome: f.gatewayHome, resolver: f.resolver, upstreamUrl: 'ws://127.0.0.1:1',
    remoteConsumers: async () => ({ projections: services.projections, sidechatReplay: services.sidechatReplay }),
    onResponse,
  });
  const sessionId = randomUUID();
  const call = () => ({ deadline: performance.now() + 10000 });
  let navigation: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await scheduler.protocol({ context, sessionId, requestId: randomUUID(), message: { id: 1, method: 'initialize', params: {} } }, call());
    navigation = scheduler.directRpc(context, sessionId, {
      requestId: randomUUID(),
      message: { id: 2, method, params },
    }, call());
    await until(() => onResponse.mock.calls.length === 1);
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('观察登记阻塞导航'), 300); });
    await expect(Promise.race([navigation, timeout])).resolves.toMatchObject({ id: 2 });
    let closed = false;
    const closing = scheduler.close().then(() => { closed = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    done();
    await closing;
  } finally {
    clearTimeout(timer);
    done();
    await navigation?.catch(() => undefined);
    await scheduler.close();
    await services.close();
  }
}, 15000);
