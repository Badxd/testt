import { json } from "../helpers/response.ts";
import { checkUser } from "../services/guard.ts";
import { authenticate } from "../services/api-keys.ts";
const env = (k:string) => Deno.env.get(k) || "";
class UpstreamError extends Error { constructor(public status:number, public retry:string|null = null) { super("Platform request failed"); } }
const cooldown = new Map<string,number>();
let active = 0;
async function get(url:URL, init:RequestInit = {}) {
  if ((cooldown.get(url.hostname) || 0) > Date.now()) throw new UpstreamError(429,"60");
  const res = await fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(12000)});
  if (!res.ok) {
    const retry = res.headers.get("retry-after");
    if (res.status === 429) { const delay = retry && /^\d+$/.test(retry) ? Number(retry)*1000 : retry ? Date.parse(retry)-Date.now() : 60000; cooldown.set(url.hostname,Date.now()+Math.max(1000,Number.isFinite(delay)?delay:60000)); }
    await res.body?.cancel(); throw new UpstreamError(res.status,retry);
  }
  return await res.json();
}
let spotifyToken = "", spotifyExpiry = 0;
async function spotifyAuth() {
  if (spotifyExpiry > Date.now()) return spotifyToken;
  if (!env("SPOTIFY_CLIENT_ID") || !env("SPOTIFY_CLIENT_SECRET")) throw new UpstreamError(503);
  const d = await get(new URL("https://accounts.spotify.com/api/token"),{method:"POST",headers:{"Authorization":"Basic "+btoa(env("SPOTIFY_CLIENT_ID")+":"+env("SPOTIFY_CLIENT_SECRET")),"Content-Type":"application/x-www-form-urlencoded"},body:"grant_type=client_credentials"});
  spotifyToken=d.access_token; spotifyExpiry=Date.now()+Math.max(0,d.expires_in-60)*1000; return spotifyToken;
}
export function parsePlatform(raw:string): {platform:string; url:URL} | null {
  try { const url=new URL(raw); if(url.protocol!=="https:"||url.username||url.password||url.port) return null;
    const hosts:Record<string,string>={"open.spotify.com":"spotify","music.apple.com":"apple_music","itunes.apple.com":"apple_music","www.instagram.com":"instagram","instagram.com":"instagram","soundcloud.com":"soundcloud","www.soundcloud.com":"soundcloud"};
    const platform=hosts[url.hostname]; return platform?{platform,url}:null;
  } catch { return null; }
}
export async function handlePlatform(req:Request,path:string,params:URLSearchParams,ip:string):Promise<Response|null> {
  if(path!=="/api/v1/platforms"&&path!=="/api/v1/info") return null;
  if(req.method!=="GET") return json({error:"Method not allowed"},405);
  if(path.endsWith("platforms")) return json({youtube:{metadata:true,media:env("ZEFRON_ENABLE_YOUTUBE_MEDIA")==="1"},spotify:{metadata:true,preview:"when returned",configured:!!env("SPOTIFY_CLIENT_ID")&&!!env("SPOTIFY_CLIENT_SECRET")},apple_music:{metadata:true,preview:"when returned",configured:!!env("APPLE_MUSIC_TOKEN")},instagram:{oembed:true,configured:!!env("INSTAGRAM_ACCESS_TOKEN")},soundcloud:{oembed:true,metadata:!!env("SOUNDCLOUD_ACCESS_TOKEN")}});
  const auth=await authenticate(req.headers.get("x-api-key")||params.get("api_key"),ip);
  if(!auth.ok) return json({error:auth.error,code:auth.code},auth.status);
  const gate=checkUser(auth.userId,ip); if(!gate.ok) return json({error:gate.error,code:gate.code},gate.status);
  const parsed=parsePlatform(params.get("url")||""); if(!parsed) return json({error:"Unsupported platform URL"},400);
  if(active>=8) return json({error:"Platform service busy"},503); active++;
  try {
    const {platform,url}=parsed; let data; let preview=null;
    if(platform==="spotify") {
      const m=url.pathname.match(/^\/(?:intl-[a-z]+\/)?(track|album|artist|playlist)\/([A-Za-z0-9]+)\/?$/); if(!m) return json({error:"Invalid Spotify URL"},400);
      data=await get(new URL(`https://api.spotify.com/v1/${m[1]}s/${m[2]}`),{headers:{Authorization:`Bearer ${await spotifyAuth()}`}}); preview=data.preview_url||null;
    } else if(platform==="apple_music") {
      const token=env("APPLE_MUSIC_TOKEN"); if(!token) throw new UpstreamError(503);
      const m=url.pathname.match(/^\/([a-z]{2})\/(album|artist|playlist|song)\/(?:[^/]+\/)?([\w.-]+)\/?$/); if(!m) return json({error:"Invalid Apple Music URL"},400);
      const song=url.searchParams.get("i"); if(song&&!/^\d+$/.test(song)) return json({error:"Invalid song ID"},400);
      data=await get(new URL(`https://api.music.apple.com/v1/catalog/${m[1]}/${song?"songs":m[2]+"s"}/${song||m[3]}`),{headers:{Authorization:`Bearer ${token}`}}); preview=data.data?.[0]?.attributes?.previews?.[0]?.url||null;
    } else if(platform==="instagram") {
      const token=env("INSTAGRAM_ACCESS_TOKEN"); if(!token) throw new UpstreamError(503);
      if(!/^\/(p|reel|tv)\/[\w-]+\/?$/.test(url.pathname)) return json({error:"Invalid Instagram media URL"},400);
      const target=new URL("https://graph.facebook.com/v23.0/instagram_oembed"); target.searchParams.set("url",url.origin+url.pathname); target.searchParams.set("access_token",token); data=await get(target);
    } else {
      const token=env("SOUNDCLOUD_ACCESS_TOKEN"); const target=new URL(token?"https://api.soundcloud.com/resolve":"https://soundcloud.com/oembed"); target.searchParams.set("url",url.origin+url.pathname); if(!token) target.searchParams.set("format","json");
      data=await get(target,token?{headers:{Authorization:`OAuth ${token}`}}:{});
    }
    return json({platform,url:url.origin+url.pathname,preview_url:preview,download_supported:false,metadata:data});
  } catch(e) { if(e instanceof UpstreamError) { if(parsed.platform==="spotify"&&e.status===401) spotifyExpiry=0; const r=json({error:"Platform unavailable or credentials missing",upstream_status:e.status},[400,404,429,503].includes(e.status)?e.status:502); if(e.retry) r.headers.set("Retry-After",e.retry); return r; } return json({error:"Platform request failed"},502); } finally {active--;}
}
