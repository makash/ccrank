package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeAgyTranscript(t *testing.T, root, convID string, lines []string) string {
	t.Helper()
	path := filepath.Join(root, convID, ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	content := strings.Join(lines, "\n") + "\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLoadAgyUsageEntriesAggregatesExactTokensAcrossRoots(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)

	cliBrain := filepath.Join(home, ".gemini", "antigravity-cli", "brain")
	desktopBrain := filepath.Join(home, ".gemini", "antigravity", "brain")

	// Session 1 in antigravity-cli/brain: PLANNER_RESPONSE DONE + ERROR,
	// SYSTEM CHECKPOINT compaction, missing model -> agy-unknown,
	// duplicate step_index, RUNNING, negative tokens, tokenless step,
	// malformed JSON, and >64KB line.
	longThinking := strings.Repeat("t", 80*1024)
	longLine, err := json.Marshal(map[string]any{
		"step_index":        5,
		"source":            "MODEL",
		"type":              "PLANNER_RESPONSE",
		"status":            "DONE",
		"created_at":        "2026-12-01T08:00:00Z",
		"model":             "gemini-4-neon-high",
		"input_tokens":      100,
		"cache_read_tokens": 900,
		"output_tokens":     50,
		"thinking":          longThinking,
	})
	if err != nil {
		t.Fatal(err)
	}

	writeAgyTranscript(t, cliBrain, "conv-cli-1", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-30T10:00:00Z","content":"hello"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-30T10:00:05Z","model":"gemini-4-hydrogen-high","input_tokens":1000,"cache_read_tokens":5000,"output_tokens":200,"cache_creation_tokens":50}`,
		// Duplicate step_index 1 must be ignored.
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-30T10:00:05Z","model":"gemini-4-hydrogen-high","input_tokens":9999,"cache_read_tokens":9999,"output_tokens":9999}`,
		// ERROR step that still carries billed token counters counts.
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"ERROR","created_at":"2026-11-30T10:05:00Z","model":"gemini-flash-worker-agy","input_tokens":300,"cache_read_tokens":700,"output_tokens":25}`,
		// RUNNING must be skipped.
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"RUNNING","created_at":"2026-11-30T10:06:00Z","model":"gemini-4-neon-high","input_tokens":500,"output_tokens":50}`,
		// Negative token count must be skipped.
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-30T10:07:00Z","model":"gemini-4-neon-high","input_tokens":-10,"output_tokens":50}`,
		// Malformed JSON line tolerated.
		`{"step_index":99,"input_tokens":broken`,
		string(longLine),
	})

	// Session 2 in desktop antigravity/brain: CHECKPOINT without model -> agy-unknown.
	writeAgyTranscript(t, desktopBrain, "conv-desk-1", []string{
		`{"step_index":164,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","created_at":"2026-12-01T09:00:00Z","input_tokens":400,"cache_read_tokens":1600,"output_tokens":100}`,
	})

	entries, err := loadAgyUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 daily entries, got %d: %#v", len(entries), entries)
	}

	nov30 := entries[0]
	if nov30["date"] != "2026-11-30" {
		t.Fatalf("entry 0 date = %v, want 2026-11-30", nov30["date"])
	}
	if got := numberValue(nov30["inputTokens"]); got != 1300 {
		t.Fatalf("2026-11-30 inputTokens = %v, want 1300", got)
	}
	if got := numberValue(nov30["outputTokens"]); got != 225 {
		t.Fatalf("2026-11-30 outputTokens = %v, want 225", got)
	}
	if got := numberValue(nov30["cacheReadTokens"]); got != 5700 {
		t.Fatalf("2026-11-30 cacheReadTokens = %v, want 5700", got)
	}
	if got := numberValue(nov30["cacheCreationTokens"]); got != 50 {
		t.Fatalf("2026-11-30 cacheCreationTokens = %v, want 50", got)
	}
	if got := numberValue(nov30["totalTokens"]); got != 7275 {
		t.Fatalf("2026-11-30 totalTokens = %v, want 7275", got)
	}
	if got := usageCostValue(nov30); got != 0 {
		t.Fatalf("2026-11-30 cost = %v, want 0", got)
	}
	assertServerConsistentTotal(t, nov30)

	dec01 := entries[1]
	if dec01["date"] != "2026-12-01" {
		t.Fatalf("entry 1 date = %v, want 2026-12-01", dec01["date"])
	}
	if got := numberValue(dec01["inputTokens"]); got != 500 {
		t.Fatalf("2026-12-01 inputTokens = %v, want 500", got)
	}
	if got := numberValue(dec01["outputTokens"]); got != 150 {
		t.Fatalf("2026-12-01 outputTokens = %v, want 150", got)
	}
	if got := numberValue(dec01["cacheReadTokens"]); got != 2500 {
		t.Fatalf("2026-12-01 cacheReadTokens = %v, want 2500", got)
	}
	if got := numberValue(dec01["totalTokens"]); got != 3150 {
		t.Fatalf("2026-12-01 totalTokens = %v, want 3150", got)
	}
	models, ok := dec01["modelsUsed"].([]string)
	if !ok || len(models) != 2 || models[0] != "agy-unknown" || models[1] != "gemini-4-neon-high" {
		t.Fatalf("2026-12-01 modelsUsed = %#v", dec01["modelsUsed"])
	}
	assertServerConsistentTotal(t, dec01)
}

func TestAgyCutoffSkipsUsageBefore20261130(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)

	cliBrain := filepath.Join(home, ".gemini", "antigravity-cli", "brain")

	// Only pre-cutoff session exists -> runAgyUsage returns "no Antigravity usage found".
	writeAgyTranscript(t, cliBrain, "conv-old", []string{
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-29T23:59:59Z","model":"gemini-4-hydrogen-high","input_tokens":5000,"cache_read_tokens":20000,"output_tokens":500}`,
	})

	entries, err := loadAgyUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("pre-cutoff entries = %#v, want empty", entries)
	}
	if _, _, err := runAgyUsage(); err == nil || !strings.Contains(err.Error(), "no Antigravity usage found") {
		t.Fatalf("runAgyUsage() err = %v, want no Antigravity usage found", err)
	}

	// Add 2026-11-30 and 2026-12-01 sessions; 2026-11-29 must remain excluded.
	writeAgyTranscript(t, cliBrain, "conv-new", []string{
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-30T00:00:00Z","model":"gemini-4-neon-high","input_tokens":100,"cache_read_tokens":200,"output_tokens":50}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T00:00:00Z","model":"gemini-4-neon-high","input_tokens":200,"cache_read_tokens":300,"output_tokens":100}`,
	})

	entries, err = loadAgyUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries (2026-11-30 and 2026-12-01), got %d: %#v", len(entries), entries)
	}
	if entries[0]["date"] != "2026-11-30" || entries[1]["date"] != "2026-12-01" {
		t.Fatalf("unexpected dates: %v, %v", entries[0]["date"], entries[1]["date"])
	}
}

func TestAgySkipsTokenlessLegacyTranscripts(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)

	cliBrain := filepath.Join(home, ".gemini", "antigravity-cli", "brain")
	writeAgyTranscript(t, cliBrain, "conv-tokenless", []string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-01T08:00:00Z","content":"hello world"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T08:00:05Z","content":"response without token counters","thinking":"thinking"}`,
	})

	entries, err := loadAgyUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("tokenless transcript must produce 0 entries, got %#v", entries)
	}
}

func TestAgyDeduplicatesSymlinkedTranscriptsAndToleratesUnreadable(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)

	cliBrain := filepath.Join(home, ".gemini", "antigravity-cli", "brain")
	desktopBrain := filepath.Join(home, ".gemini", "antigravity", "brain")

	realFile := writeAgyTranscript(t, cliBrain, "conv-shared", []string{
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T10:00:00Z","model":"gemini-4-neon-high","input_tokens":100,"cache_read_tokens":200,"output_tokens":50}`,
	})
	symlinkPath := filepath.Join(desktopBrain, "conv-link", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(symlinkPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realFile, symlinkPath); err != nil {
		t.Fatal(err)
	}

	if os.Geteuid() != 0 {
		locked := writeAgyTranscript(t, cliBrain, "conv-locked", []string{
			`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-01T10:00:00Z","input_tokens":999}`,
		})
		if err := os.Chmod(locked, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(locked, 0o644) })
	}

	entries, err := loadAgyUsageEntries()
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || numberValue(entries[0]["totalTokens"]) != 350 {
		t.Fatalf("entries = %#v, want single counted total 350", entries)
	}
}

func TestRunAgyUsageProducesServerConsistentWirePayloadAndMaximaCache(t *testing.T) {
	oldLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = oldLocal })

	home := t.TempDir()
	t.Setenv("HOME", home)

	cliBrain := filepath.Join(home, ".gemini", "antigravity-cli", "brain")
	writeAgyTranscript(t, cliBrain, "conv-1", []string{
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-11-30T10:00:00Z","model":"gemini-4-neon-high","input_tokens":1200,"cache_read_tokens":3400,"output_tokens":400}`,
	})

	pending, _, err := runAgyUsage()
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		Daily []map[string]any `json:"daily"`
	}
	if err := json.Unmarshal([]byte(pending.Report), &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire.Daily) != 1 {
		t.Fatalf("wire rows = %#v", wire.Daily)
	}
	assertServerConsistentTotal(t, wire.Daily[0])

	if err := pending.Commit(); err != nil {
		t.Fatal(err)
	}
	cachePath, err := usageMaximaPath(platformAgy)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatal(err)
	}
	var cache map[string]any
	if err := json.Unmarshal(data, &cache); err != nil {
		t.Fatal(err)
	}
	if got := int(numberValue(cache["version"])); got != usageMaximaVersion {
		t.Fatalf("cache version = %d, want %d", got, usageMaximaVersion)
	}
}
