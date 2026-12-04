import { parsePlatform } from "../src/routes/platform.ts";
Deno.test("platform allowlist",()=>{
  for(const [url,expected] of [["https://open.spotify.com/track/abc","spotify"],["https://music.apple.com/us/album/a/123","apple_music"],["https://www.instagram.com/reel/abc/","instagram"],["https://soundcloud.com/a/b","soundcloud"]]) if(parsePlatform(url)?.platform!==expected) throw Error(url);
  for(const url of ["http://soundcloud.com/a/b","https://soundcloud.com.evil.test/a","https://user@soundcloud.com/a","https://127.0.0.1/"]) if(parsePlatform(url)) throw Error(url);
});
