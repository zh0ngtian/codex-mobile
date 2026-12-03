import { recordMobileLog } from "../diagnostics/mobile-log";
import { RemoteGatewayError } from "./http-transport";
import { isClientForeground } from "../native-ui/foreground";
import {
  AppServerConnectionUnavailableError,
  type AppServerClient,
} from "../app-server/client";

interface VisibilityTarget extends EventTarget {
  visibilityState: DocumentVisibilityState;
}

interface ConnectionRecoveryOptions {
  documentTarget?: VisibilityTarget;
  windowTarget?: EventTarget;
  shouldRecover?: () => boolean;
  cooldownMs?: number;
  reconnect: () => void | Promise<void>;
}

interface ForegroundRefreshOptions {
  documentTarget?: VisibilityTarget;
  refresh: (isCurrent: () => boolean) => void | Promise<void>;
  intervalMs?: number;
}

export function bindForegroundRefresh({
  documentTarget = document,
  refresh,
  intervalMs = 3_000,
}: ForegroundRefreshOptions) {
  let disposed = false;
  let refreshInFlight = false;
  const requestRefresh = () => {
    if (
      disposed ||
      refreshInFlight ||
      !isClientForeground(documentTarget)
    ) return;
    refreshInFlight = true;
    const result = refresh(
      () => !disposed && isClientForeground(documentTarget),
    );
    if (result && typeof result.then === "function") {
      void result
        .catch(() => {
          if (!disposed) recordMobileLog("gateway_background_refresh_failed");
        })
        .finally(() => {
          refreshInFlight = false;
        });
    } else {
      refreshInFlight = false;
    }
  };
  const onVisibilityChange = () => requestRefresh();
  const timer = globalThis.setInterval(requestRefresh, intervalMs);

  documentTarget.addEventListener("visibilitychange", onVisibilityChange);
  requestRefresh();

  return () => {
    disposed = true;
    globalThis.clearInterval(timer);
    documentTarget.removeEventListener(
      "visibilitychange",
      onVisibilityChange,
    );
  };
}

export async function reconnectAndWaitUntilReady(
  reconnect: () => void,
  isReady: () => boolean,
  wait: () => Promise<void> = () =>
    new Promise((resolve) => globalThis.setTimeout(resolve, 100)),
  maxChecks = 100,
) {
  reconnect();
  for (let check = 0; check < maxChecks && !isReady(); check += 1) {
    await wait();
  }
}

interface UnsentReconnectOptions<Client, Result> {
  client: Client;
  request: (client: Client) => Promise<Result>;
  reconnect: () => void | Promise<void>;
  readyClient: () => Client | null;
  wait?: () => Promise<void>;
  maxChecks?: number;
}

export async function requestWithUnsentReconnect<Client, Result>({
  client,
  request,
  reconnect,
  readyClient,
  wait = () => new Promise((resolve) => globalThis.setTimeout(resolve, 100)),
  maxChecks = 150,
}: UnsentReconnectOptions<Client, Result>): Promise<{
  client: Client;
  result: Result;
}> {
  try {
    return { client, result: await request(client) };
  } catch (reason) {
    if (!(reason instanceof AppServerConnectionUnavailableError)) {
      throw reason;
    }

    let replacement = readyClient();
    if (!replacement || replacement === client) {
      await reconnect();
      for (let check = 0; check < maxChecks; check += 1) {
        replacement = readyClient();
        if (replacement && replacement !== client) break;
        await wait();
      }
    }
    if (!replacement || replacement === client) throw reason;

    return {
      client: replacement,
      result: await request(replacement),
    };
  }
}

export async function recoverBackendConnection(
  client: AppServerClient | null,
  reconnect: () => void | Promise<void>,
  reconcile: (client: AppServerClient) => void | Promise<void> = () =>
    undefined,
) {
  if (!client) {
    await reconnect();
    return;
  }
  try {
    await client.request(
      "thread/loaded/list",
      { limit: 1 },
      { timeoutMs: 2_500 },
    );
  } catch (error) {
    if (!(error instanceof RemoteGatewayError)) await reconnect();
    return;
  }
  try {
    await reconcile(client);
  } catch {
    // A snapshot failure does not prove that the transport is unhealthy.
    // Keep the live connection and let the next foreground/manual refresh retry.
  }
}

export async function reconcileBackendWorkspace(
  client: AppServerClient,
  refreshActive: (client: AppServerClient) => void | Promise<void>,
) {
  await refreshActive(client);
}

export function bindConnectionRecovery({
  documentTarget = document,
  windowTarget = window,
  shouldRecover = () => true,
  cooldownMs = 3_000,
  reconnect,
}: ConnectionRecoveryOptions) {
  let wasHidden = !isClientForeground(documentTarget);
  let recoveryPromise: Promise<void> | null = null;
  let lastRecoveryAt = Number.NEGATIVE_INFINITY;

  const requestRecovery = () => {
    const now = Date.now();
    if (
      !shouldRecover() ||
      recoveryPromise ||
      now - lastRecoveryAt < cooldownMs
    ) return;
    lastRecoveryAt = now;
    recoveryPromise = Promise.resolve(reconnect()).finally(() => {
      recoveryPromise = null;
    });
  };
  const onVisibilityChange = () => {
    if (!isClientForeground(documentTarget)) {
      wasHidden = true;
      return;
    }
    if (!wasHidden) return;
    wasHidden = false;
    requestRecovery();
  };
  const onPageShow = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted) return;
    requestRecovery();
  };
  const onOnline = () => requestRecovery();

  documentTarget.addEventListener("visibilitychange", onVisibilityChange);
  windowTarget.addEventListener("pageshow", onPageShow);
  windowTarget.addEventListener("online", onOnline);

  return () => {
    documentTarget.removeEventListener(
      "visibilitychange",
      onVisibilityChange,
    );
    windowTarget.removeEventListener("pageshow", onPageShow);
    windowTarget.removeEventListener("online", onOnline);
  };
}
