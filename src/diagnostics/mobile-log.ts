type LogEvent =
  | "app_started" | "web_runtime_error"
  | "gateway_connected" | "gateway_disconnected" | "gateway_connection_failed"
  | "gateway_initialize_failed" | "remote_authorization_required" | "remote_upstream_unavailable";

type LogRequest = { action: "state" } | { action: "enable"; enabled: boolean }
  | { action: "export"; day: string } | { action: "record"; event: LogEvent };

export interface LogState {
  enabled: boolean;
  days: string[];
}

interface AndroidLogPort {
  postMessage(message: string): void;
  onmessage: ((message: MessageEvent<string>) => void) | null;
}

function bridges() {
  if (typeof window === "undefined" || window.location.protocol !== "file:" || window !== window.top) return {};
  const scope = window as Window & {
    CodexMobileDiagnosticLog?: AndroidLogPort;
    webkit?: { messageHandlers?: { diagnosticLog?: { postMessage(request: LogRequest): Promise<unknown> } } };
  };
  return { android: scope.CodexMobileDiagnosticLog, ios: scope.webkit?.messageHandlers?.diagnosticLog };
}

export function mobileLogAvailable() {
  const { android, ios } = bridges();
  return Boolean(android || ios);
}

let nextId = 0;
const pending = new Map<number, (reply: { error?: boolean; state?: LogState }) => void>();

export async function requestMobileLog(request: Exclude<LogRequest, { action: "record" }>): Promise<LogState | undefined> {
  const { android, ios } = bridges();
  if (ios) return await ios.postMessage(request) as LogState | undefined;
  if (!android) throw new Error("Diagnostic log unavailable");

  android.onmessage ??= ({ data }) => {
    const reply = JSON.parse(data);
    pending.get(reply.id)?.(reply);
  };
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Diagnostic log timed out"));
    }, 5000);
    pending.set(id, reply => {
      pending.delete(id);
      clearTimeout(timeout);
      if (reply.error) reject(new Error("Diagnostic log request failed"));
      else resolve(reply.state);
    });
    try {
      android.postMessage(JSON.stringify({ ...request, id }));
    } catch (reason) {
      pending.delete(id);
      clearTimeout(timeout);
      reject(reason);
    }
  });
}

const lastRecorded = new Map<LogEvent, number>();

export function recordMobileLog(event: LogEvent) {
  const { android, ios } = bridges();
  if (!android && !ios) return;
  const now = performance.now();
  if (now - (lastRecorded.get(event) ?? -Infinity) < 30_000) return;
  lastRecorded.set(event, now);
  const request = { action: "record", event } as const;
  try {
    if (android) android.postMessage(JSON.stringify(request));
    else void ios?.postMessage(request).catch(() => undefined);
  } catch {
    // Diagnostic recording must never interrupt the app.
  }
}
