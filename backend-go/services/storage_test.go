package services

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/concord/backend-go/config"
)

// A minimal in-memory S3: PUT stores the body under the request path, GET
// returns it. Enough to prove path-style addressing against a custom
// endpoint (how MinIO is reached) round-trips.
func fakeS3(t *testing.T) *httptest.Server {
	var mu sync.Mutex
	objects := map[string][]byte{}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			objects[r.URL.Path] = body
			w.Header().Set("ETag", `"x"`)
		case http.MethodGet:
			body, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				io.WriteString(w, `<Error><Code>NoSuchKey</Code></Error>`)
				return
			}
			w.Write(body)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	}))
}

func TestStorageRoundTripPathStyle(t *testing.T) {
	srv := fakeS3(t)
	defer srv.Close()

	st, err := NewStorage(&config.Config{
		S3Bucket: "contracts", S3Region: "us-east-1", S3Endpoint: srv.URL,
		S3AccessKeyID: "minio", S3SecretAccessKey: "minio-secret",
	})
	if err != nil {
		t.Fatal(err)
	}

	key := "contracts/c1/agreement.docx"
	if err := st.Put([]byte("hello"), key); err != nil {
		t.Fatal(err)
	}
	r, err := st.Get(key)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	got, _ := io.ReadAll(r)
	// The SDK may wrap the payload in aws-chunked framing; it must be in there.
	if !strings.Contains(string(got), "hello") {
		t.Fatalf("got %q, want payload containing hello", got)
	}

	if _, err := st.Get("contracts/missing"); err == nil {
		t.Fatal("expected error for missing key")
	}
}
