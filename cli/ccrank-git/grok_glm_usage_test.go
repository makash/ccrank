package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeJSONL(t *testing.T, path string, records []map[string]any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	var data []byte
	for _, record := range records {
		encoded, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		data = append(data, encoded...)
		data = append(data, '\n')
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func grokTurn(eventID string, tsSeconds int64, model string, in, out, cachedRead, ticks float64) map[string]any {
	return map[string]any{
		"timestamp": tsSeconds,
		"method":    "_x.ai/session/update",
		"params": map[string]any{
			"sessionId": "session-1",
			"update": map[string]any{
				"sessionUpdate": "turn_completed",
				"prompt_id":     eventID,
				"usage": map[string]any{
					"inputTokens":      in,
					"outputTokens":     out,
					"totalTokens":      in + out,
					"cachedReadTokens": cachedRead,
					"costUsdTicks":     ticks,
					"modelUsage": map[string]any{
						model: map[string]any{
							"inputTokens":      in,
							"outputTokens":     out,
							"totalTokens":      in + out,
							"cachedReadTokens": cachedRead,
							"costUsdTicks":     ticks,
						},
					},
				},
			},
			"_meta": map[string]any{"eventId": eventID},
		},
	}
}

func TestGrokUsageSplitsCachedReadsOutOfInputAndReportsZeroCost(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)
	// 2026-08-12T12:00:00Z
	const ts = 1786536000
	writeJSONL(t, filepath.Join(home, ".grok", "sessions", "%2Ftmp%2Frepo", "sess-1", "updates.jsonl"), []map[string]any{
		{"timestamp": ts, "params": map[string]any{"update": map[string]any{"sessionUpdate": "agent_message"}}},
		grokTurn("event-1", ts, "grok-4.6-build", 1000, 200, 700, 1e10),
	})

	entries, err := loadGrokUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %#v", entries)
	}
	entry := entries[0]
	// Grok folds cached reads into inputTokens, so fresh input is 1000-700.
	if got := numberValue(entry["inputTokens"]); got != 300 {
		t.Fatalf("inputTokens = %v, want 300", got)
	}
	if got := numberValue(entry["cacheReadTokens"]); got != 700 {
		t.Fatalf("cacheReadTokens = %v, want 700", got)
	}
	// The four buckets must still add up to Grok's own reported total.
	if got := numberValue(entry["totalTokens"]); got != 1200 {
		t.Fatalf("totalTokens = %v, want 1200", got)
	}
	// Grok bills through a weekly credit plan (onDemandUsed: 0), so the
	// tick-derived list price is phantom spend and must report as zero.
	if got := usageCostValue(entry); got != 0 {
		t.Fatalf("cost = %v, want 0 for credit-plan billing", got)
	}
	if got := usageDate(entry); got != "2026-08-12" {
		t.Fatalf("date = %q", got)
	}
}

func TestGrokUsageCountsAReplayedTurnOnce(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)
	const ts = 1786536000
	// Rewinding a session replays completed turns into updates.jsonl.
	writeJSONL(t, filepath.Join(home, ".grok", "sessions", "%2Ftmp%2Frepo", "sess-1", "updates.jsonl"), []map[string]any{
		grokTurn("event-1", ts, "grok-4.6-build", 1000, 200, 700, 1e10),
		grokTurn("event-1", ts, "grok-4.6-build", 1000, 200, 700, 1e10),
		grokTurn("event-2", ts, "grok-4.6-build", 500, 100, 0, 5e9),
	})

	entries, err := loadGrokUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %#v", entries)
	}
	if got := numberValue(entries[0]["totalTokens"]); got != 1800 {
		t.Fatalf("totalTokens = %v, want 1200+600 with the replay dropped", got)
	}
	if got := usageCostValue(entries[0]); got != 0 {
		t.Fatalf("cost = %v, want 0 for credit-plan billing", got)
	}
	if got := numberValue(entries[0]["messages"]); got != 2 {
		t.Fatalf("turns = %v, want 2", got)
	}
}

func TestGrokUsageCountsIdenticalEventlessTurnsAtDifferentOffsets(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)
	const ts = 1786536000

	// Two distinct turns whose legacy lines carry no _meta.eventId and are
	// otherwise byte-for-byte identical. The fallback fingerprint must pin the
	// physical line so both count instead of collapsing into one (this used to
	// halve a real day's tokens from 2400 to 1200).
	line := fmt.Sprintf(`{"timestamp":%d,"method":"_x.ai/session/update","params":{"sessionId":"session-1","update":{"sessionUpdate":"turn_completed","prompt_id":"prompt-1","usage":{"inputTokens":1000,"outputTokens":200,"totalTokens":1200,"cachedReadTokens":700,"costUsdTicks":10000000000}}}}`, ts)
	path := filepath.Join(home, ".grok", "sessions", "%2Ftmp%2Frepo", "sess-1", "updates.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(line+"\n"+line+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	entries, err := loadGrokUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %#v", entries)
	}
	if got := numberValue(entries[0]["totalTokens"]); got != 2400 {
		t.Fatalf("totalTokens = %v, want 2400 with both eventless turns counted", got)
	}
	if got := numberValue(entries[0]["messages"]); got != 2 {
		t.Fatalf("turns = %v, want 2", got)
	}

	// The eventId path stays primary: a replayed eventless turn in a second
	// file must also survive, while identical eventIds still dedupe across
	// files (session copies).
	writeJSONL(t, filepath.Join(home, ".grok", "sessions", "%2Ftmp%2Frepo", "sess-2", "updates.jsonl"), []map[string]any{
		grokTurn("event-9", ts, "grok-4.6-build", 100, 10, 0, 1e9),
	})
	writeJSONL(t, filepath.Join(home, ".grok", "sessions", "%2Ftmp%2Frepo", "sess-3", "updates.jsonl"), []map[string]any{
		grokTurn("event-9", ts, "grok-4.6-build", 100, 10, 0, 1e9),
	})
	entries, err = loadGrokUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || numberValue(entries[0]["totalTokens"]) != 2510 {
		t.Fatalf("entries = %#v, want 2400+110 with the copied eventId counted once", entries)
	}
}

func TestGrokUsageIsEmptyWithoutASessionsDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	entries, err := loadGrokUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("entries = %#v", entries)
	}
}

func TestGrokUsageSymlinkedDuplicateFileReadsOnce(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)

	// Eventless legacy lines pin the path in their fallback fingerprint, so a
	// symlinked copy of the same file used to count every turn twice. The
	// same-physical-file guard must read it once.
	line := `{"timestamp":1786536000,"method":"_x.ai/session/update","params":{"sessionId":"session-1","update":{"sessionUpdate":"turn_completed","prompt_id":"prompt-1","usage":{"inputTokens":1000,"outputTokens":200,"totalTokens":1200,"cachedReadTokens":700,"costUsdTicks":10000000000}}}}`
	real := filepath.Join(home, ".grok", "sessions", "%2Ftmp%2Frepo", "sess-1", "updates.jsonl")
	if err := os.MkdirAll(filepath.Dir(real), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(real, []byte(line+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	linkDir := filepath.Join(home, ".grok", "sessions", "%2Ftmp%2Frepo", "sess-2")
	if err := os.MkdirAll(linkDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, filepath.Join(linkDir, "updates.jsonl")); err != nil {
		t.Fatal(err)
	}

	entries, err := loadGrokUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %#v", entries)
	}
	if got := numberValue(entries[0]["totalTokens"]); got != 1200 {
		t.Fatalf("totalTokens = %v, want 1200 (symlinked file read once)", got)
	}
	if got := numberValue(entries[0]["messages"]); got != 1 {
		t.Fatalf("turns = %v, want 1", got)
	}
	if got := numberValue(entries[0]["sessionFiles"]); got != 1 {
		t.Fatalf("sessionFiles = %v, want 1", got)
	}
}

func TestGLMUsageSymlinkedDuplicateFileReadsOnce(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)
	real := filepath.Join(home, ".zcode", "cli", "rollout", "model-io-sess_abc.jsonl")
	writeJSONL(t, real, []map[string]any{
		glmCall("req-1", "2026-08-14T13:47:14.836Z", "GLM-5.3", 251, 17, 192, 0),
	})
	linkDir := filepath.Join(home, ".zcode", "cli", "rollout", "archive")
	if err := os.MkdirAll(linkDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, filepath.Join(linkDir, "model-io-sess_abc.jsonl")); err != nil {
		t.Fatal(err)
	}

	entries, err := loadGLMUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %#v", entries)
	}
	if got := numberValue(entries[0]["totalTokens"]); got != 268 {
		t.Fatalf("totalTokens = %v, want 268 (symlinked file read once)", got)
	}
	if got := numberValue(entries[0]["sessionFiles"]); got != 1 {
		t.Fatalf("sessionFiles = %v, want 1", got)
	}
}

func TestGLMUsageCountsMigratedRequestAcrossRootsOnce(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)
	// The same rollout file migrated from the legacy root to the current one;
	// the shared requestId must fold both copies into one record.
	call := glmCall("req-1", "2026-08-14T13:47:14.836Z", "GLM-5.3", 251, 17, 192, 0)
	writeJSONL(t, filepath.Join(home, ".zcode", "cli", "rollout", "model-io-sess_abc.jsonl"), []map[string]any{call})
	writeJSONL(t, filepath.Join(home, ".zcode", "rollout", "model-io-sess_abc.jsonl"), []map[string]any{call})

	entries, err := loadGLMUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %#v", entries)
	}
	if got := numberValue(entries[0]["totalTokens"]); got != 268 {
		t.Fatalf("totalTokens = %v, want 268 (migrated request counted once)", got)
	}
}

func glmCall(requestID, completedAt, model string, in, out, cacheRead, cacheWrite float64) map[string]any {
	return map[string]any{
		"completedAt": completedAt,
		"requestId":   requestID,
		"sessionId":   "sess-1",
		"model":       map[string]any{"modelId": model, "providerId": "builtin:zai-coding-plan"},
		"response": map[string]any{
			"modelId": model,
			"usage": map[string]any{
				"inputTokens":      in,
				"outputTokens":     out,
				"totalTokens":      in + out,
				"cacheReadTokens":  cacheRead,
				"cacheWriteTokens": cacheWrite,
			},
		},
	}
}

func TestGLMUsageSplitsCachedReadsAndStaysTokenOnly(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)
	writeJSONL(t, filepath.Join(home, ".zcode", "cli", "rollout", "model-io-sess_abc.jsonl"), []map[string]any{
		glmCall("req-1", "2026-08-14T13:47:14.836Z", "GLM-5.3", 251, 17, 192, 0),
		glmCall("req-2", "2026-08-14T13:48:00.000Z", "GLM-5.3", 100, 10, 0, 40),
	})
	// A file that is not a model-io rollout must be ignored.
	writeJSONL(t, filepath.Join(home, ".zcode", "cli", "log", "zcode-2026-08-14.jsonl"), []map[string]any{
		glmCall("req-9", "2026-08-14T13:49:00.000Z", "GLM-5.3", 999, 999, 0, 0),
	})

	entries, err := loadGLMUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("entries = %#v", entries)
	}
	entry := entries[0]
	// req-1 contributes 59 fresh input, req-2 contributes 60 (100-40 cache write).
	if got := numberValue(entry["inputTokens"]); got != 119 {
		t.Fatalf("inputTokens = %v, want 119", got)
	}
	if got := numberValue(entry["cacheReadTokens"]); got != 192 {
		t.Fatalf("cacheReadTokens = %v, want 192", got)
	}
	if got := numberValue(entry["cacheCreationTokens"]); got != 40 {
		t.Fatalf("cacheCreationTokens = %v, want 40", got)
	}
	if got := numberValue(entry["totalTokens"]); got != 378 {
		t.Fatalf("totalTokens = %v, want 268+110", got)
	}
	if got := usageCostValue(entry); got != 0 {
		t.Fatalf("cost = %v, want 0 because Z Code logs carry no pricing", got)
	}
}

func TestGLMUsageCountsARetriedRequestOnce(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)
	writeJSONL(t, filepath.Join(home, ".zcode", "cli", "rollout", "model-io-sess_abc.jsonl"), []map[string]any{
		glmCall("req-1", "2026-08-14T13:47:14.836Z", "GLM-5.3", 251, 17, 192, 0),
		glmCall("req-1", "2026-08-14T13:47:20.000Z", "GLM-5.3", 251, 17, 192, 0),
	})

	entries, err := loadGLMUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || numberValue(entries[0]["totalTokens"]) != 268 {
		t.Fatalf("entries = %#v", entries)
	}
}

func TestPiPlatformForModelRoutesEachVendor(t *testing.T) {
	for model, want := range map[string]string{
		"pi-hetzner-glm-5-2-nvfp4":                platformGLM,
		"pi-moonshot-kimi-k2":                     platformKimi,
		"pi-xai-grok-4-6":                         platformGrok,
		"pi-commandcode-claude-sonnet-5":          platformPi,
		"pi-hetzner-deepseek-v4-flash-0731":       platformPi,
		"pi-commandcode-deepseek-deepseek-v4-pro": platformPi,
	} {
		if got := piPlatformForModel(model); got != want {
			t.Errorf("piPlatformForModel(%q) = %q, want %q", model, got, want)
		}
	}
}

func TestLoadSupportedPlatformsReadsTheProbe(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/platforms" {
			t.Errorf("path = %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"platforms":["claude","codex","kimi","grok","glm","pi"]}`))
	}))
	t.Cleanup(server.Close)

	supported, err := loadSupportedPlatforms(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	for _, platform := range []string{platformCombined, platformCodex, platformKimi, platformGrok, platformGLM, platformPi} {
		if !supported[platform] {
			t.Errorf("%q should be supported", platform)
		}
	}
}

func TestLoadSupportedPlatformsTreatsAMissingProbeAsALegacyServer(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)

	supported, err := loadSupportedPlatforms(server.URL, "test-token")
	if err != nil {
		t.Fatal(err)
	}
	if supported != nil {
		t.Fatalf("supported = %#v, want nil for a server without the probe", supported)
	}
}

func TestLegacyServersNeverReceiveANewPlatform(t *testing.T) {
	// A deployment that predates a platform drops the explicit platform and
	// re-detects the rows as `claude`. The server max-merges, so sending one
	// would pollute the combined row up to the Grok-only figure (bounded,
	// never a sum) and misattribute usage.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/platforms" {
			http.NotFound(w, r)
			return
		}
		t.Errorf("legacy server must not receive %s", r.URL.Path)
	}))
	t.Cleanup(server.Close)

	supported := resolveSupportedPlatforms(server.URL, "test-token")
	for _, platform := range []string{platformGrok, platformGLM, platformPi, platformCursor, platformMuse, platformAgy} {
		if supported[platform] {
			t.Errorf("%q must be held back from a legacy server", platform)
		}
	}
	// The long-standing platforms must keep uploading, or the probe would
	// regress Kimi and Codex tracking on every server that has not updated yet.
	for _, platform := range []string{platformCombined, platformCodex, platformKimi} {
		if !supported[platform] {
			t.Errorf("%q must still upload to a legacy server", platform)
		}
	}

	for _, platform := range []string{platformGrok, platformGLM, platformPi, platformCursor, platformMuse, platformAgy} {
		today := uploadDedicatedPlatform(dedicatedPlatformUpload{
			BaseURL: server.URL, Token: "test-token", Machine: "rig",
			Platform: platform, Label: platform, Supported: supported,
			Run: func() (*pendingUsageUpload, *UsageSnapshot, error) {
				t.Errorf("%q importer must not run against a legacy server", platform)
				return nil, nil, nil
			},
		})
		if today != nil {
			t.Errorf("%q must report no snapshot when held back", platform)
		}
	}
}

func TestUnreadableLocalSessionsDoNotFailTheCombinedUpload(t *testing.T) {
	// An unreadable transcript or Pi session must be skipped with a warning,
	// not fail the run — one unreadable file would otherwise take out every
	// platform's upload. (This used to matter for the replace=false downgrade
	// path; since the always-max-merge invariant it matters for availability.)
	if os.Geteuid() == 0 {
		t.Skip("root can read mode 0000 files")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)

	brain := filepath.Join(home, ".gemini", "antigravity-cli", "brain", "sess-1", "logs")
	if err := os.MkdirAll(brain, 0o755); err != nil {
		t.Fatal(err)
	}
	transcript := filepath.Join(brain, "transcript.jsonl")
	if err := os.WriteFile(transcript, []byte("{}\n"), 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(transcript, 0o644) })

	if _, err := loadAgyUsageEntries(); err != nil {
		t.Fatalf("unreadable transcript must be skipped, got %v", err)
	}

	piDir := filepath.Join(home, ".pi", "agent", "sessions")
	if err := os.MkdirAll(piDir, 0o755); err != nil {
		t.Fatal(err)
	}
	locked := filepath.Join(piDir, "locked.jsonl")
	if err := os.WriteFile(locked, []byte("{}\n"), 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o644) })

	// One unreadable Pi file would otherwise take out four platforms at once.
	for _, platform := range []string{platformPi, platformKimi, platformGrok, platformGLM} {
		if _, err := loadPiUsageEntriesFor(platform); err != nil {
			t.Errorf("%s: unreadable Pi session must be skipped, got %v", platform, err)
		}
	}
}
