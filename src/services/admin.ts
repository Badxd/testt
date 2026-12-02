/**
 * Owner panel (Telegram commands). Pure text builders: telegram-bot.ts sends the result.
 *
 *   /admin                    command list
 *   /users [page]             who made how many requests (top first, 10 per page)
 *   /user <id|@name>          full details of one user
 *   /block <id|@name|ip> [reason]
 *   /unblock <id|@name|ip>
 *   /blocklist                everything that is blocked right now
 */
import { getKeyStatus, getQuota } from "./api-keys.ts";
import { blockIp, blockUser, getUserBlock, isUserBlocked, listBlocked, unblockIp, unblockUser } from "./guard.ts";
import { isOwner } from "./owner.ts";
import { findUserByUsername, getUserRow, listUsers, type UserRow } from "./stats.ts";

export type Keyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
export type Reply = { text: string; keyboard?: Keyboard; notify?: { userId: string; text: string } };

const PAGE_SIZE = 10;
const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmt = (n: number) => n.toLocaleString("en-US");
const ist = (d?: Date | number | null) =>
  d
    ? new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(d) + " IST"
    : "—";

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-fA-F:]+$/;

type Target = { kind: "user"; id: string } | { kind: "ip"; ip: string } | { kind: "error"; text: string };

async function resolveTarget(raw: string | undefined): Promise<Target> {
  const v = (raw || "").trim();
  if (!v) return { kind: "error", text: "Give a user id, @username or IP address." };
  if (/^\d{5,}$/.test(v)) return { kind: "user", id: v };
  if (IPV4.test(v) || (v.includes(":") && IPV6.test(v))) return { kind: "ip", ip: v };
  if (v.startsWith("@")) {
    const row = await findUserByUsername(v);
    return row ? { kind: "user", id: row.id } : { kind: "error", text: `No user found with username ${esc(v)}.` };
  }
  return { kind: "error", text: "Not a valid user id, @username or IP address." };
}

const displayName = (r: UserRow) =>
  `${esc(r.name || "Unknown")}${r.username ? ` (@${esc(r.username)})` : ""}`;

// ─── Screens ────────────────────────────────────────────────

function helpText(): string {
  return (
    `<b>🛠 Owner Panel</b>\n\n` +
    `<code>/users [page]</code> — who made how many requests\n` +
    `<code>/user &lt;id|@name&gt;</code> — one user in detail\n` +
    `<code>/block &lt;id|@name|ip&gt; [reason]</code> — block a user's API or an IP\n` +
    `<code>/unblock &lt;id|@name|ip&gt;</code> — unblock\n` +
    `<code>/blocklist</code> — everything blocked right now\n\n` +
    `You are never rate limited. Abusers are blocked automatically and you get an alert here.`
  );
}

async function usersScreen(page: number): Promise<Reply> {
  const first = await listUsers(page, PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(first.total / PAGE_SIZE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const { rows, total } = p === page ? first : await listUsers(p, PAGE_SIZE);

  const lines = rows.map((r, i) =>
    `<b>${p * PAGE_SIZE + i + 1}.</b> <code>${r.id}</code> ${displayName(r)}${isUserBlocked(r.id) ? " 🚫" : ""}\n` +
    `    🎵 ${fmt(r.audio)}  🎬 ${fmt(r.video)}  ⚡ <b>${fmt(r.requests)}</b> requests\n` +
    `    last seen: ${ist(r.lastSeen)}`
  );
  const nav: Array<{ text: string; callback_data: string }> = [];
  if (p > 0) nav.push({ text: "◀ Prev", callback_data: `adm_users:${p - 1}` });
  nav.push({ text: `${p + 1}/${pages}`, callback_data: `adm_users:${p}` });
  if (p < pages - 1) nav.push({ text: "Next ▶", callback_data: `adm_users:${p + 1}` });

  return {
    text: `<b>👥 Users — ${fmt(total)} total</b> (most requests first)\n\n${lines.join("\n\n") || "No users yet."}\n\nDetails: <code>/user &lt;id&gt;</code>`,
    keyboard: { inline_keyboard: [nav, [{ text: "🚫 Block list", callback_data: "adm_list" }]] },
  };
}

async function userScreen(id: string): Promise<Reply> {
  const [row, quota, key] = await Promise.all([getUserRow(id), getQuota(id), getKeyStatus(id).catch(() => null)]);
  const block = getUserBlock(id);
  const lines = [
    `<b>👤 User ${row ? displayName(row) : ""}</b>`,
    `<b>ID:</b> <code>${esc(id)}</code>`,
    `<b>Status:</b> ${block ? `🚫 Blocked (${esc(block.reason || "no reason")}) — ${ist(block.at)}` : "🟢 Active"}`,
    ``,
    `<b>🎵 Audio streams:</b> ${fmt(row?.audio ?? 0)}`,
    `<b>🎬 Video streams:</b> ${fmt(row?.video ?? 0)}`,
    `<b>⚡ Total requests:</b> ${fmt(row?.requests ?? 0)}`,
    `<b>📅 Used today:</b> ${quota.used}${quota.limit === null ? " (owner)" : ` / ${quota.limit}`}`,
    ``,
    `<b>First seen:</b> ${ist(row?.firstSeen)}`,
    `<b>Last seen:</b> ${ist(row?.lastSeen)}`,
    `<b>Last IP:</b> ${row?.lastIp ? `<code>${esc(row.lastIp)}</code>` : "—"}`,
    `<b>API key:</b> ${key ? (key.expired ? "expired" : `active till ${ist(key.expiresAt)}`) : "none"}`,
  ];
  const buttons = [[
    block
      ? { text: "✅ Unblock", callback_data: `adm_unblock:${id}` }
      : { text: "🚫 Block", callback_data: `adm_block:${id}` },
  ]];
  if (row?.lastIp) buttons.push([{ text: "🚫 Block last IP", callback_data: `adm_blockip:${id}` }]);
  return { text: lines.join("\n"), keyboard: { inline_keyboard: buttons } };
}

function blocklistScreen(): Reply {
  const { users, ips } = listBlocked();
  const u = users.map((e) =>
    `• <code>${esc(e.value)}</code> — ${esc(e.reason || "no reason")} (${e.by === "auto" ? "auto" : "manual"}, ${ist(e.at)})`
  );
  const i = ips.map((e) =>
    `• <code>${esc(e.value)}</code> — ${esc(e.reason || "no reason")} (${e.by === "auto" ? "auto" : "manual"}, ${e.until ? `until ${ist(e.until)}` : "permanent"})`
  );
  return {
    text:
      `<b>🚫 Block list</b>\n\n<b>Users (${users.length})</b>\n${u.join("\n") || "none"}\n\n` +
      `<b>IPs (${ips.length})</b>\n${i.join("\n") || "none"}\n\nUnblock: <code>/unblock &lt;id|ip&gt;</code>`,
  };
}

// ─── Actions ────────────────────────────────────────────────

async function doBlock(target: Target, reason: string): Promise<Reply> {
  if (target.kind === "error") return { text: target.text };
  if (target.kind === "ip") {
    const ok = await blockIp(target.ip, reason, "owner");
    return { text: ok ? `🚫 IP <code>${esc(target.ip)}</code> blocked.` : "That IP cannot be blocked (trusted or invalid)." };
  }
  if (isOwner(target.id)) return { text: "You cannot block an owner." };
  await blockUser(target.id, reason, "owner");
  return {
    text: `🚫 User <code>${esc(target.id)}</code> blocked. Their API key and the bot now refuse them.\nUnblock: <code>/unblock ${esc(target.id)}</code>`,
    notify: { userId: target.id, text: "🚫 Your access to this bot and API has been blocked by the owner." },
  };
}

async function doUnblock(target: Target): Promise<Reply> {
  if (target.kind === "error") return { text: target.text };
  if (target.kind === "ip") {
    const had = await unblockIp(target.ip);
    return { text: had ? `✅ IP <code>${esc(target.ip)}</code> unblocked.` : "That IP was not blocked." };
  }
  const had = await unblockUser(target.id);
  return {
    text: had ? `✅ User <code>${esc(target.id)}</code> unblocked.` : "That user was not blocked.",
    ...(had ? { notify: { userId: target.id, text: "✅ Your access has been restored. Please avoid sending too many requests." } } : {}),
  };
}

// ─── Entry points ───────────────────────────────────────────

/** Text commands. Returns null when the command is not an owner command. */
export async function ownerCommand(command: string, args: string[]): Promise<Reply | null> {
  switch (command) {
    case "/admin":
    case "/ownerhelp":
      return { text: helpText() };
    case "/users":
    case "/topusers": {
      const page = Math.max(1, Number(args[0]) || 1) - 1;
      return await usersScreen(page);
    }
    case "/user":
    case "/userinfo": {
      const t = await resolveTarget(args[0]);
      if (t.kind === "error") return { text: t.text };
      if (t.kind === "ip") return { text: "Give a user id or @username." };
      return await userScreen(t.id);
    }
    case "/block":
      return await doBlock(await resolveTarget(args[0]), args.slice(1).join(" ").trim() || "blocked by owner");
    case "/unblock":
      return await doUnblock(await resolveTarget(args[0]));
    case "/blocklist":
      return blocklistScreen();
    default:
      return null;
  }
}

/** Inline-button callbacks (data starts with "adm_"). */
export async function ownerCallback(data: string): Promise<Reply | null> {
  const [action, arg = ""] = data.split(":");
  switch (action) {
    case "adm_users":
      return await usersScreen(Math.max(0, Number(arg) || 0));
    case "adm_list":
      return blocklistScreen();
    case "adm_block":
      await doBlock({ kind: "user", id: arg }, "blocked by owner");
      return await userScreen(arg);
    case "adm_unblock":
      await doUnblock({ kind: "user", id: arg });
      return await userScreen(arg);
    case "adm_blockip": {
      const row = await getUserRow(arg);
      if (row?.lastIp) await blockIp(row.lastIp, `last IP of user ${arg}`, "owner");
      return await userScreen(arg);
    }
    default:
      return null;
  }
}
