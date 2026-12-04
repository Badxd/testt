"use strict";
class ZefronClient {
  constructor(baseUrl, apiKey = "") { this.baseUrl = baseUrl.replace(/\/+$/, ""); this.apiKey = apiKey; }
  async request(path, params = {}, binary = false) {
    const url = new URL(this.baseUrl + path); for (const [k,v] of Object.entries(params)) url.searchParams.set(k,v);
    const res = await fetch(url,{headers:{"X-API-Key":this.apiKey},redirect:"error",signal:AbortSignal.timeout(60000)});
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`),{status:res.status});
    return binary ? res : res.json();
  }
  health(){return this.request("/health");}
  search(q){return this.request("/api/search",{q});}
  info(url){return this.request("/api/v1/info",{url});}
  platforms(){return this.request("/api/v1/platforms");}
  usage(){return this.request("/usage");}
  lyrics(title,artist){return this.request("/api/lyrics",{title,artist});}
  download(url,type="audio"){return this.request("/download",{url,type},true);}
}
module.exports={ZefronClient};
