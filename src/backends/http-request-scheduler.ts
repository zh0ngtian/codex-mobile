export type HttpRequestPriority = "foreground" | "background" | "background-visible";

interface QueuedRequest {
  priority: HttpRequestPriority;
  promotionKey?: symbol;
  start(priority?: HttpRequestPriority): void;
}
interface OriginRequests {
  foreground: number;
  background: number;
  queued: QueuedRequest[];
}

/** 同一网关的多个设备配置共享后台名额；前台不排在列表刷新后面。 */
export class HttpRequestScheduler {
  private readonly origins = new Map<string, OriginRequests>();
  constructor(private readonly backgroundLimit = 4) {}

  promote(origin: string, promotionKey: symbol) {
    const state = this.origins.get(origin);
    if (!state) return;
    for (const request of state.queued.filter(request => request.promotionKey === promotionKey)) {
      const index = state.queued.indexOf(request);
      if (index < 0) continue;
      state.queued.splice(index, 1);
      request.start("foreground");
    }
  }

  run<T>(origin: string, priority: HttpRequestPriority, signal: AbortSignal | undefined, operation: () => Promise<T>, promotionKey?: symbol): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let state = this.origins.get(origin);
    if (!state) {
      state = { foreground: 0, background: 0, queued: [] };
      this.origins.set(origin, state);
    }
    const current = state;
    const idle = () => {
      if (!current.foreground && !current.background && !current.queued.length) this.origins.delete(origin);
    };
    const drain = () => {
      while (!current.foreground && current.background < this.backgroundLimit && current.queued.length) current.queued.shift()!.start();
      idle();
    };
    return new Promise<T>((resolve, reject) => {
      const queued: QueuedRequest = {
        priority,
        promotionKey,
        start: (effectivePriority = priority) => {
          const channel = effectivePriority === "foreground" ? "foreground" : "background";
          signal?.removeEventListener("abort", cancel);
          current[channel]++;
          void (async () => {
            try { resolve(await operation()); }
            catch (error) { reject(error); }
            finally { current[channel]--; drain(); }
          })();
        },
      };
      const cancel = () => {
        const index = current.queued.indexOf(queued);
        if (index < 0) return;
        current.queued.splice(index, 1);
        signal?.removeEventListener("abort", cancel);
        reject(signal?.reason);
        idle();
      };
      if (priority === "foreground") queued.start();
      else {
        const ordinary = priority === "background-visible"
          ? current.queued.findIndex(request => request.priority === "background") : -1;
        if (ordinary < 0) current.queued.push(queued);
        else current.queued.splice(ordinary, 0, queued);
        signal?.addEventListener("abort", cancel, { once: true });
        drain();
      }
    });
  }
}

export const httpRequestScheduler = new HttpRequestScheduler();
export const remoteHttpRequestScheduler = new HttpRequestScheduler(2);
