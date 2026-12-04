#pragma once
#include <string>
extern "C" {
#include "../c/zefron.h"
}
class ZefronClient { std::string base,key; public: ZefronClient(std::string b,std::string k):base(b),key(k){} int search(const std::string& q,FILE* out){return zefron_get(base.c_str(),key.c_str(),"/api/search","q",q.c_str(),out);} int info(const std::string& u,FILE* out){return zefron_get(base.c_str(),key.c_str(),"/api/v1/info","url",u.c_str(),out);} int download(const std::string& u,FILE* out){return zefron_get(base.c_str(),key.c_str(),"/download","url",u.c_str(),out);} };
