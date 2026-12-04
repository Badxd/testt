/** Local media resolver. No public downloader APIs or cookie configuration. */
export type MediaType = "audio" | "video";
const enabled = () => Deno.env.get("ZEFRON_ENABLE_YOUTUBE_MEDIA") === "1";
let active = 0, cooldown = 0, failures = 0;
const limit = () => Math.max(1, Math.min(16, Number(Deno.env.get("MEDIA_PROVIDER_CONCURRENCY")) || 3));
export async function openInnertubeResponse(id: string, type: MediaType, signal: AbortSignal): Promise<{response: Response; title: string} | null> {
  if (!enabled() || !/^[\w-]{11}$/.test(id) || active >= limit() || Date.now() < cooldown || signal.aborted) return null;
  active++;
  try {
    const cmd = new Deno.Command(Deno.env.get("YTDLP_PATH") || "yt-dlp", {
      args: ["--ignore-config", "--js-runtimes", "deno", "--no-playlist", "--socket-timeout", "12", "--retries", "0", "-f", type === "audio" ? "bestaudio" : "best", "--dump-single-json", `https://www.youtube.com/watch?v=${id}`],
      stdout: "piped", stderr: "piped", signal,
    });
    const result = await cmd.output();
    if (result.code !== 0) {
      console.warn(`[yt-dlp] resolver exited with code ${result.code}: ${new TextDecoder().decode(result.stderr).replace(/https?:\/\/\S+/g, "[url]").slice(-1500)}`);
      throw new Error("resolver failed");
    }
    const data = JSON.parse(new TextDecoder().decode(result.stdout));
    const url = new URL(data.url);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".googlevideo.com") || url.username || url.password || url.port) throw new Error("unexpected media host");
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    signal.addEventListener("abort", abort, {once:true});
    if (signal.aborted) ctl.abort();
    let res: Response;
    try { res = await fetch(url, {redirect:"error", signal:ctl.signal}); }
    finally { signal.removeEventListener("abort", abort); }
    if (!res.ok || !res.body || !(res.headers.get("content-type") || "").startsWith(type + "/")) {
      if (res.status === 429 || res.status === 403) {
        const raw = res.headers.get("retry-after");
        const delay = raw ? (/^\d+$/.test(raw) ? Number(raw)*1000 : Date.parse(raw)-Date.now()) : 60000;
        cooldown = Date.now() + Math.max(60000, Number.isFinite(delay) ? delay : 60000);
      }
      console.warn(`[yt-dlp] media response status=${res.status}, content-type=${res.headers.get("content-type") || "missing"}`);
      await res.body?.cancel(); throw new Error("media unavailable");
    }
    failures = 0;
    return {response:res, title:String(data.title || "")};
  } catch (err) {
    if (!signal.aborted) console.warn(`[yt-dlp] ${err instanceof Error ? err.name : "unknown error"}`);
    if (!signal.aborted && ++failures >= 3) { cooldown = Math.max(cooldown, Date.now()+60000); failures = 0; }
    return null;
  } finally { active--; }
}
export function getInnertubeStatus() { return { enabled:enabled(), active, concurrency:limit(), cooldown_until:cooldown || null, provider:"local-ytdlp" }; }
