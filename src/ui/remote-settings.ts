import {
  permissionModesFromProfiles,
  type ModelCatalogEntry,
  type PermissionModeId,
} from "./settings";

export const REMOTE_BACKGROUND_REFRESH_MS = 60_000;

export const remotePermissionProfiles = [
  { id: ":workspace", allowed: true },
  { id: ":read-only", allowed: true },
  { id: ":danger-full-access", allowed: true },
];

export function readRemotePermissionMode(storage: Storage, namespace: string) {
  let saved: string | null = null;
  try {
    saved = storage.getItem(`codex-mobile:remote-new-chat-permission:v1:${namespace}`);
  } catch {
    // 本机存储不可用时使用新会话默认权限。
  }
  const modes = permissionModesFromProfiles(remotePermissionProfiles);
  return modes.find(mode => mode.id === saved) ?? modes.find(mode => mode.id === "full-access")!;
}

export function writeRemotePermissionMode(storage: Storage, namespace: string, mode: PermissionModeId) {
  try {
    storage.setItem(`codex-mobile:remote-new-chat-permission:v1:${namespace}`, mode);
  } catch {
    // 本机存储不可用时仍保留本页的权限选择。
  }
}

export function readRemoteModelCatalog(storage: Storage, namespace: string): ModelCatalogEntry[] {
  try {
    const models: unknown = JSON.parse(storage.getItem(`codex-mobile:remote-model-catalog:v1:${namespace}`) ?? "null");
    if (Array.isArray(models) && models.every(model =>
      model && typeof model.model === "string" &&
      (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts)) &&
      (model.serviceTiers == null || Array.isArray(model.serviceTiers))
    )) return models;
  } catch {
    // 模型目录将在后台刷新。
  }
  return [];
}

export function writeRemoteModelCatalog(storage: Storage, namespace: string, models: ModelCatalogEntry[]) {
  try {
    storage.setItem(`codex-mobile:remote-model-catalog:v1:${namespace}`, JSON.stringify(models));
  } catch {
    // 模型目录仍可在当前页面使用。
  }
}
