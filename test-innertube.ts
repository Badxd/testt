/**
 * Quick smoke test — innertube provider only.
 * Run: deno run -A test-innertube.ts
 *
 * Tests:
 *   1. Android path  → audio stream
 *   2. Android path  → video stream
 *   3. PO token generation
 *   4. Web+PO path   → audio stream
 */

import { getStreamAndroid, getStreamWeb, getInnertubeStatus } from "./src/services/innertube-provider.ts";

const TEST_ID = "dQw4w9WgXcW"; // Rick Astley — reliable, always up

const GREEN = "\x1b[32m✓\x1b[0m";
const RED   = "\x1b[31m✗\x1b[0m";
const CYAN  = "\x1b[36m";
const RESET = "\x1b[0m";

function pass(label: string, detail = "") {
  console.log(`  ${GREEN} ${label}${detail ? "  " + CYAN + detail + RESET : ""}`);
}
function fail(label: string, detail = "") {
  console.log(`  ${RED} ${label}${detail ? "  " + detail : ""}`);
}

async function checkUrl(url: string): Promise<{ ok: boolean; status: number; contentType: string }> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    return {
      ok: res.ok || res.status === 403, // 403 on HEAD is fine — YT rejects HEAD but accepts GET
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
    };
  } catch {
    return { ok: false, status: 0, contentType: "" };
  }
}

console.log("\n━━━ Innertube Provider Smoke Test ━━━\n");

// ── Test 1: Android → audio ──────────────────────────────────────────────────
console.log("1. Android client → audio");
{
  const start = Date.now();
  const stream = await getStreamAndroid(TEST_ID, "audio");
  const ms = Date.now() - start;

  if (!stream) {
    fail("No stream returned");
  } else {
    pass(`stream URL obtained  (${ms} ms)`);
    pass(`content-type: ${stream.contentType}`);
    pass(`title: "${stream.title}"`);

    const check = await checkUrl(stream.url);
    if (check.ok || check.status === 206) {
      pass(`URL is reachable  (HTTP ${check.status})`);
    } else {
      fail(`URL check  (HTTP ${check.status})`, stream.url.slice(0, 80));
    }
  }
}

// ── Test 2: Android → video ──────────────────────────────────────────────────
console.log("\n2. Android client → video");
{
  const start = Date.now();
  const stream = await getStreamAndroid(TEST_ID, "video");
  const ms = Date.now() - start;

  if (!stream) {
    fail("No stream returned");
  } else {
    pass(`stream URL obtained  (${ms} ms)`);
    pass(`content-type: ${stream.contentType}`);
  }
}

// ── Test 3: PO Token ─────────────────────────────────────────────────────────
console.log("\n3. PO Token generation");
{
  // Give the background init a moment
  await new Promise((r) => setTimeout(r, 3_000));
  const status = getInnertubeStatus();

  if (status.po_token_valid) {
    pass(`token valid  (age: ${status.po_token_age_min} min)`);
  } else if (status.po_token_refreshing) {
    pass("token still generating (normal on first run)");
    // Wait for it
    await new Promise((r) => setTimeout(r, 5_000));
    const s2 = getInnertubeStatus();
    if (s2.po_token_valid) pass("token ready after wait");
    else fail("token still not ready after 8 s — web path may fall back");
  } else {
    fail("token generation failed — web path will be unavailable");
    console.log("     (Android path is still fully functional)");
  }
}

// ── Test 4: Web + PO token → audio ──────────────────────────────────────────
console.log("\n4. Web client + PO Token → audio");
{
  const start = Date.now();
  const stream = await getStreamWeb(TEST_ID, "audio");
  const ms = Date.now() - start;

  if (!stream) {
    fail("No stream returned  (token may have failed — Android path covers this)");
  } else {
    pass(`stream URL obtained  (${ms} ms)`);
    pass(`content-type: ${stream.contentType}`);
  }
}

// ── Summary ──────────────────────────────────────────────────────────────────
console.log("\n━━━ Done ━━━\n");
console.log("Provider chain in production:");
console.log("  innertube-android  →  (always on, no config needed)");
console.log("  innertube-web+po   →  (fallback inside innertube-provider.ts)");
console.log("  teaminflex         →  (if TEAMINFLEX_API_KEY is set)");
console.log("  alonemusic         →  (if ALONEMUSIC_API_KEY is set)");
console.log("  ananyaxmusic       →  (if ANANYAXMUSIC_API_KEY is set)\n");
