#ifndef ZEFRON_H
#define ZEFRON_H
#include <stdio.h>
/* Returns 0 on success. Caller initializes libcurl and owns output stream. */
int zefron_get(const char *base,const char *key,const char *path,const char *param,const char *value,FILE *out);
#endif
