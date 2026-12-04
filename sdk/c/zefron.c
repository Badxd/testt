#include "zefron.h"
#include <curl/curl.h>
#include <stdlib.h>
#include <string.h>
int zefron_get(const char *base,const char *key,const char *path,const char *param,const char *value,FILE *out){
 if(!base||!key||!path||!param||!value||!out||strpbrk(key,"\r\n"))return -1;
 CURL *c=curl_easy_init(); if(!c)return -1; char *v=curl_easy_escape(c,value,0); if(!v){curl_easy_cleanup(c);return -1;}
 size_t n=strlen(base)+strlen(path)+strlen(param)+strlen(v)+4; char *u=malloc(n),*h=malloc(strlen(key)+12); if(!u||!h){free(u);free(h);curl_free(v);curl_easy_cleanup(c);return -1;}
 snprintf(u,n,"%s%s?%s=%s",base,path,param,v); sprintf(h,"X-API-Key: %s",key); struct curl_slist *headers=curl_slist_append(NULL,h);
 curl_easy_setopt(c,CURLOPT_URL,u);curl_easy_setopt(c,CURLOPT_HTTPHEADER,headers);curl_easy_setopt(c,CURLOPT_WRITEDATA,out);curl_easy_setopt(c,CURLOPT_TIMEOUT,60L);curl_easy_setopt(c,CURLOPT_FAILONERROR,1L);curl_easy_setopt(c,CURLOPT_FOLLOWLOCATION,0L);
 CURLcode r=curl_easy_perform(c);long status=0;curl_easy_getinfo(c,CURLINFO_RESPONSE_CODE,&status);curl_slist_free_all(headers);free(u);free(h);curl_free(v);curl_easy_cleanup(c);return r==CURLE_OK&&status>=200&&status<300?0:-1;
}
