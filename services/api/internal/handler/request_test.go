package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"auth-box-api/internal/httpx"
	"auth-box-api/internal/middleware"
)

func decodeThrough(limit int64, body string) *httptest.ResponseRecorder {
	h := middleware.BodySizeLimit(limit)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var dst map[string]any
		if decodeJSON(w, r, &dst) {
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body)))
	return rec
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body httpx.ErrorBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("error body: %v (%q)", err, rec.Body.String())
	}
	return body.Code
}

func TestDecodeJSONAnswers413WhenTheBodyPassesTheLimit(t *testing.T) {
	rec := decodeThrough(16, `{"note":"`+strings.Repeat("x", 64)+`"}`)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", rec.Code)
	}
	if got := errorCode(t, rec); got != httpx.CodePayloadTooLarge {
		t.Fatalf("code = %q, want %q", got, httpx.CodePayloadTooLarge)
	}
}

func TestDecodeJSONStillAnswers400ForMalformedJSON(t *testing.T) {
	rec := decodeThrough(1<<20, `{"note":`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	if got := errorCode(t, rec); got != httpx.CodeBadRequest {
		t.Fatalf("code = %q, want %q", got, httpx.CodeBadRequest)
	}
}

func TestDecodeJSONAcceptsABodyWithinTheLimit(t *testing.T) {
	if rec := decodeThrough(1<<20, `{"note":"ok"}`); rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
}
