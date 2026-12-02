/**
 * Owner helpers (kept in their own file so guard.ts and api-keys.ts can both use them
 * without importing each other).
 */

export function ownerIdList(): string[] {
  const raw = [Deno.env.get("OWNER_ID"), Deno.env.get("TELEGRAM_ADMIN_CHAT_ID")]
    .filter(Boolean).join(",");
  return [...new Set(raw.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean))];
}

export function isOwner(userId: string): boolean {
  return ownerIdList().includes(userId);
}
