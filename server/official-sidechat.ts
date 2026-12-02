export function supportsOfficialSidechat(userAgent: unknown): boolean {
  if (typeof userAgent !== "string") return false;
  const version = userAgent.match(/^[\w.-]+(?: [\w.-]+)*\/(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+)(?:\.\d+)*)?(?=\s|$)/);
  if (!version) return false;
  const [, major, minor, patch, alpha] = version;
  return Number(major) > 0 || Number(minor) > 166 ||
    (Number(minor) === 166 && (Number(patch) > 0 || alpha === undefined || Number(alpha) >= 1));
}

export function attachedThreadParentId(thread: { id?: unknown; attachedToThreadId?: unknown; ephemeral?: unknown } | null | undefined) {
  const parent = thread?.attachedToThreadId;
  return typeof parent === "string" && parent && parent !== thread?.id && thread?.ephemeral !== true ? parent : null;
}
