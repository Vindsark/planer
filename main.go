package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

//go:embed web
var assets embed.FS

const (
	defaultPort    = 47231
	byeGrace       = 4 * time.Second
	maxStateSize   = 64 << 20
	backupInterval = 5 * time.Minute
	backupLimit    = 60
)

var backupName = regexp.MustCompile(`^state-[0-9.-]+\.json$`)

type server struct {
	dir        string
	statePath  string
	imagePath  string
	backupDir  string
	mu         sync.Mutex
	pages      map[string]time.Time
	seen       bool
	explicit   bool
	emptyAt    time.Time
	staleAfter time.Duration
	idleExit   time.Duration
}

type backupInfo struct {
	Name  string `json:"name"`
	Time  string `json:"time"`
	Notes int    `json:"notes"`
}

func dataDir() string {
	dir, err := os.UserConfigDir()
	if err != nil || dir == "" {
		dir = "."
	}
	return filepath.Join(dir, "planer")
}

func newServer() *server {
	dir := dataDir()
	s := &server{
		dir:       dir,
		statePath: filepath.Join(dir, "state.json"),
		imagePath: filepath.Join(dir, "background.txt"),
		backupDir: filepath.Join(dir, "backups"),
		pages:     map[string]time.Time{},
	}
	_ = os.MkdirAll(s.backupDir, 0o755)
	if old, err := os.ReadFile(s.statePath); err == nil {
		s.backup(old, false)
	}
	return s
}

func countNotes(data []byte) int {
	var v struct {
		Notes map[string]json.RawMessage `json:"notes"`
	}
	if json.Unmarshal(data, &v) != nil {
		return 0
	}
	return len(v.Notes)
}

func savedAt(data []byte) float64 {
	var v struct {
		SavedAt float64 `json:"savedAt"`
	}
	if json.Unmarshal(data, &v) != nil {
		return 0
	}
	return v.SavedAt
}

func hasContent(data []byte) bool {
	var v struct {
		Settings map[string]json.RawMessage `json:"settings"`
		Notes    map[string]json.RawMessage `json:"notes"`
	}
	if json.Unmarshal(data, &v) != nil {
		return false
	}
	return len(v.Notes) > 0 || len(v.Settings) > 0
}

func (s *server) backupList() []backupInfo {
	entries, err := os.ReadDir(s.backupDir)
	if err != nil {
		return nil
	}
	list := []backupInfo{}
	for _, e := range entries {
		if e.IsDir() || !backupName.MatchString(e.Name()) {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		data, _ := os.ReadFile(filepath.Join(s.backupDir, e.Name()))
		list = append(list, backupInfo{Name: e.Name(), Time: info.ModTime().Format(time.RFC3339), Notes: countNotes(data)})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name > list[j].Name })
	return list
}

func (s *server) backup(old []byte, force bool) {
	if !hasContent(old) {
		return
	}
	list := s.backupList()
	if len(list) > 0 {
		newest := filepath.Join(s.backupDir, list[0].Name)
		if prev, err := os.ReadFile(newest); err == nil && bytes.Equal(prev, old) {
			return
		}
		if !force {
			if t, err := time.Parse(time.RFC3339, list[0].Time); err == nil && time.Since(t) < backupInterval {
				return
			}
		}
	}
	name := "state-" + time.Now().Format("20060102-150405.000") + ".json"
	if err := os.WriteFile(filepath.Join(s.backupDir, name), old, 0o644); err != nil {
		return
	}
	list = s.backupList()
	for i := backupLimit; i < len(list); i++ {
		_ = os.Remove(filepath.Join(s.backupDir, list[i].Name))
	}
}

func (s *server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "127.0.0.1" && host != "localhost" && host != "[::1]" && host != "::1" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if o := r.Header.Get("Origin"); o != "" && o != "http://"+r.Host {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) handleState(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.mu.Lock()
		data, err := os.ReadFile(s.statePath)
		s.mu.Unlock()
		if err != nil || !json.Valid(data) {
			data = []byte("{}")
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(data)
	case http.MethodPut, http.MethodPost:
		if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			http.Error(w, "bad content type", http.StatusUnsupportedMediaType)
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxStateSize))
		if err != nil || !json.Valid(body) {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		forced := r.URL.Query().Get("force") == "1"
		if old, err := os.ReadFile(s.statePath); err == nil {
			if base := r.URL.Query().Get("base"); base != "" && !forced {
				var b float64
				if _, err := fmt.Sscanf(base, "%g", &b); err == nil && savedAt(old) > b {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write(old)
					return
				}
			}
			s.backup(old, forced || countNotes(body) < countNotes(old))
		}
		if err := writeFile(s.statePath, body); err != nil {
			http.Error(w, "write failed", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func writeFile(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *server) handleImage(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.mu.Lock()
		data, _ := os.ReadFile(s.imagePath)
		s.mu.Unlock()
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(data)
	case http.MethodPut:
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxStateSize))
		if err != nil || !bytes.HasPrefix(body, []byte("data:image/")) {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if err := writeFile(s.imagePath, body); err != nil {
			http.Error(w, "write failed", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case http.MethodDelete:
		s.mu.Lock()
		_ = os.Remove(s.imagePath)
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (s *server) handleBackups(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mu.Lock()
	list := s.backupList()
	s.mu.Unlock()
	if list == nil {
		list = []backupInfo{}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(list)
}

func (s *server) handleBackup(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if r.Method != http.MethodGet || !backupName.MatchString(name) {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	data, err := os.ReadFile(filepath.Join(s.backupDir, name))
	s.mu.Unlock()
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

func (s *server) handleHello(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]string{"app": "planer", "dir": s.dir})
}

func (s *server) handlePing(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	s.mu.Lock()
	if id != "" {
		s.pages[id] = time.Now()
	}
	s.seen = true
	s.explicit = false
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) handleBye(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	s.mu.Lock()
	delete(s.pages, id)
	s.explicit = true
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) watch() {
	for range time.Tick(time.Second) {
		s.mu.Lock()
		if !s.seen {
			s.mu.Unlock()
			continue
		}
		now := time.Now()
		alive := 0
		for _, t := range s.pages {
			if now.Sub(t) <= s.staleAfter {
				alive++
			}
		}
		quit := false
		if alive > 0 {
			s.emptyAt = time.Time{}
		} else {
			if s.emptyAt.IsZero() {
				s.emptyAt = now
			}
			limit := s.idleExit
			if s.explicit {
				limit = byeGrace
			}
			quit = now.Sub(s.emptyAt) > limit
		}
		s.mu.Unlock()
		if quit {
			shutdown()
		}
	}
}

func shutdown() {
	fmt.Println("Planer stopped")
	os.Exit(0)
}

func openBrowser(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	return cmd.Start()
}

func running(port int) bool {
	client := http.Client{Timeout: 800 * time.Millisecond}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/hello", port))
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	var v map[string]string
	return json.NewDecoder(resp.Body).Decode(&v) == nil && v["app"] == "planer"
}

func listen(port int) (net.Listener, error) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err == nil {
		return ln, nil
	}
	return net.Listen("tcp", "127.0.0.1:0")
}

func main() {
	port := flag.Int("port", defaultPort, "preferred port")
	noBrowser := flag.Bool("no-browser", false, "do not open the browser")
	stale := flag.Duration("stale", 2*time.Minute, "time without a heartbeat after which a page counts as gone")
	idle := flag.Duration("idle-exit", 3*time.Minute, "how long to wait with no pages before quitting")
	flag.Parse()

	if running(*port) {
		url := fmt.Sprintf("http://127.0.0.1:%d", *port)
		fmt.Println("Planer is already running at " + url)
		if !*noBrowser {
			_ = openBrowser(url)
		}
		return
	}

	sub, err := fs.Sub(assets, "web")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	s := newServer()
	s.staleAfter = *stale
	s.idleExit = *idle
	mux := http.NewServeMux()
	mux.HandleFunc("/api/state", s.handleState)
	mux.HandleFunc("/api/image", s.handleImage)
	mux.HandleFunc("/api/backups", s.handleBackups)
	mux.HandleFunc("/api/backup", s.handleBackup)
	mux.HandleFunc("/api/hello", s.handleHello)
	mux.HandleFunc("/api/ping", s.handlePing)
	mux.HandleFunc("/api/bye", s.handleBye)
	files := http.FileServer(http.FS(sub))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		files.ServeHTTP(w, r)
	})

	ln, err := listen(*port)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	url := "http://" + ln.Addr().String()

	fmt.Println("Planer is running at " + url)
	fmt.Println("Data folder: " + s.dir)
	fmt.Println("Close the browser tab or press Ctrl+C to quit")

	if !*noBrowser {
		if err := openBrowser(url); err != nil {
			fmt.Println("Could not open the browser, open the address above manually")
		}
	}

	go s.watch()
	go func() {
		c := make(chan os.Signal, 1)
		signal.Notify(c, os.Interrupt)
		<-c
		shutdown()
	}()

	if err := http.Serve(ln, s.guard(mux)); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
