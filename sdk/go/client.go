package zefron

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Client struct{ BaseURL, APIKey string }

func (c Client) Request(path string, params url.Values) (*http.Response, error) {
	u := strings.TrimRight(c.BaseURL, "/") + path + "?" + params.Encode()
	req, e := http.NewRequest("GET", u, nil)
	if e != nil {
		return nil, e
	}
	req.Header.Set("X-API-Key", c.APIKey)
	h := http.Client{Timeout: 60 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r, e := h.Do(req)
	if e != nil {
		return nil, e
	}
	if r.StatusCode < 200 || r.StatusCode >= 300 {
		r.Body.Close()
		return nil, fmt.Errorf("HTTP %d", r.StatusCode)
	}
	return r, nil
}
func (c Client) Search(q string) (*http.Response, error) {
	return c.Request("/api/search", url.Values{"q": {q}})
}
func (c Client) Info(u string) (*http.Response, error) {
	return c.Request("/api/v1/info", url.Values{"url": {u}})
}
func (c Client) Download(u, t string) (*http.Response, error) {
	return c.Request("/download", url.Values{"url": {u}, "type": {t}})
}
