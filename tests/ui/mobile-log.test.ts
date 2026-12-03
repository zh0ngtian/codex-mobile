import { afterEach, expect, it, vi } from "vitest";
import { recordMobileLog } from "../../src/diagnostics/mobile-log";

afterEach(() => vi.unstubAllGlobals());

it.each(["android", "ios"] as const)("%s 日志桥逐次转发连续的相同事件", (platform) => {
  const postMessage = vi.fn().mockResolvedValue(undefined);
  const scope = {
    location: { protocol: "file:" },
    ...(platform === "android"
      ? { CodexMobileDiagnosticLog: { postMessage } }
      : { webkit: { messageHandlers: { diagnosticLog: { postMessage } } } }),
  };
  vi.stubGlobal("window", Object.assign(scope, { top: scope }));

  const event = "gateway_events_poll_failed";
  recordMobileLog(event);
  recordMobileLog(event);

  const request = { action: "record", event };
  const payload = platform === "android" ? JSON.stringify(request) : request;
  expect(postMessage.mock.calls).toEqual([[payload], [payload]]);
});
