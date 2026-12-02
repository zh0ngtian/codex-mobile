import { attachedThreadParentId } from "../../server/official-sidechat";
import type { AppServerClient } from "../app-server/client";
import { t } from "../i18n";
import { forkSidechatFromHistory, SIDECHAT_INSTRUCTIONS } from "./sessions";

type Thread = Record<string, any>;

export async function listOfficialSidechats(client: AppServerClient, parentId: string, isCurrent: () => boolean, interactive = false) {
  const branches = new Map<string, Thread>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    if (!isCurrent()) return null;
    const page: { data: Thread[]; nextCursor?: string | null } = await client.request("thread/list", {
      attachedToThreadId: parentId, useStateDbOnly: true, limit: 100, ...(cursor ? { cursor } : {}),
    }, { priority: interactive ? "foreground" : "background-visible" });
    for (const thread of page.data) {
      if (typeof thread?.id === "string" && thread.id && attachedThreadParentId(thread) === parentId &&
          thread.ephemeral === false && thread.archived !== true) {
        branches.set(thread.id, thread);
      }
    }
    cursor = page.nextCursor ?? null;
    if (cursor && cursors.has(cursor)) throw new Error(t("Sidechat 列表返回无效"));
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return isCurrent() ? [...branches.values()] : null;
}

export function officialSidechatFromResult(result: unknown, parentId: string): Thread {
  const thread = (result as { thread?: Thread } | undefined)?.thread;
  if (!thread || typeof thread.id !== "string" || !thread.id || attachedThreadParentId(thread) !== parentId || thread.ephemeral !== false) {
    throw new Error(t("Codex 未返回已关联的官方 Sidechat"));
  }
  return { ...thread, turns: [] };
}

export async function createOfficialSidechat(client: AppServerClient, parentId: string, assertCurrent: () => void) {
  if (!client.officialSidechatSupported) throw new Error(t("目标 Codex 版本不支持官方 Sidechat，请更新目标电脑的 Codex"));
  const { thread } = await client.request<{ thread?: Thread }>("thread/read", { threadId: parentId, includeTurns: false });
  assertCurrent();
  if (thread?.id !== parentId || thread.historyMode !== "paginated" || thread.ephemeral || attachedThreadParentId(thread)) {
    throw new Error(t("当前主聊天不支持官方 Sidechat，需要新版历史格式的主聊天"));
  }
  const { result } = await forkSidechatFromHistory(client, parentId, lastTurnId => {
    assertCurrent();
    return client.request("thread/fork", {
      threadId: parentId, lastTurnId, attachToSource: true, excludeTurns: true, threadSource: "user",
      developerInstructions: SIDECHAT_INSTRUCTIONS, config: { "features.multi_agent": false },
    });
  }, assertCurrent);
  return officialSidechatFromResult(result, parentId);
}
