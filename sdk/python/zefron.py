import json
from urllib.request import Request, build_opener, HTTPRedirectHandler
from urllib.parse import urlencode
from pathlib import Path
class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None
class ZefronClient:
    def __init__(self,base_url,api_key="",timeout=60):
        self.base=base_url.rstrip('/'); self.key=api_key; self.timeout=timeout; self.opener=build_opener(NoRedirect())
    def _open(self,path,**params):
        return self.opener.open(Request(self.base+path+'?'+urlencode(params),headers={'X-API-Key':self.key}),timeout=self.timeout)
    def request(self,path,**params):
        with self._open(path,**params) as r: return json.load(r)
    def search(self,q): return self.request('/api/search',q=q)
    def info(self,url): return self.request('/api/v1/info',url=url)
    def health(self): return self.request('/health')
    def platforms(self): return self.request('/api/v1/platforms')
    def usage(self): return self.request('/usage')
    def lyrics(self,title,artist): return self.request('/api/lyrics',title=title,artist=artist)
    def download(self,url,output,type='audio'):
        target=Path(output); tmp=target.with_name(target.name+'.part')
        try:
            with self._open('/download',url=url,type=type) as r, tmp.open('xb') as f:
                expected=r.headers.get('Content-Length'); count=0
                while chunk:=r.read(65536): f.write(chunk); count+=len(chunk)
                if expected is not None and count!=int(expected): raise IOError('Incomplete download')
            tmp.replace(target)
        except Exception:
            # Keep partial file for inspection; never replace target on failure.
            raise
        return target
