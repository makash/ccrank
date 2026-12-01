package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Antigravity (agy) records one JSON step per line in
// ~/.gemini/antigravity-cli/brain/<conv>/.system_generated/logs/transcript.jsonl
// (and ~/.gemini/antigravity/brain/...). Steps with exact token counters carry
// disjoint input_tokens, cache_read_tokens, and output_tokens (plus optional
// cache_creation_tokens) on PLANNER_RESPONSE and SYSTEM CHECKPOINT compaction
// rows. Older pre-Oct-5 transcripts without token counters are skipped.
type agyTranscriptLine struct {
	StepIndex           *int     `json:"step_index"`
	Source              string   `json:"source"`
	Type                string   `json:"type"`
	Status              string   `json:"status"`
	CreatedAt           string   `json:"created_at"`
	Model               string   `json:"model"`
	InputTokens         *float64 `json:"input_tokens"`
	OutputTokens        *float64 `json:"output_tokens"`
	CacheReadTokens     *float64 `json:"cache_read_tokens"`
	CacheCreationTokens *float64 `json:"cache_creation_tokens"`
}

type agyDailyUsage struct {
	Input         float64
	Output        float64
	CacheRead     float64
	CacheCreation float64
	TotalTokens   float64
	Messages      int
	SessionFiles  map[string]bool
	Models        map[string]*agyModelUsage
}

type agyModelUsage struct {
	Input         float64
	Output        float64
	CacheRead     float64
	CacheCreation float64
	TotalTokens   float64
}

// Antigravity usage prior to 2026-11-30 was already counted in the legacy
// combined `claude` bucket (which cannot be lowered under the never-lower
// invariant), so dedicated `agy` tracking starts from 2026-11-30 inclusive.
const agyMinDate = "2026-11-30"

var (
	agyTokenMarker         = []byte("_tokens")
	agyUnicodeEscapeMarker = []byte(`\u`)
)

func agyLineMayCount(raw []byte) bool {
	return bytes.Contains(raw, agyTokenMarker) || bytes.Contains(raw, agyUnicodeEscapeMarker)
}

func runAgyUsage() (*pendingUsageUpload, *UsageSnapshot, error) {
	entries, err := loadAgyUsageEntries()
	if err != nil {
		return nil, nil, err
	}
	if len(entries) == 0 {
		return nil, nil, errors.New("no Antigravity usage found")
	}
	localToday := usageSnapshotForDate(entries, todayDate())
	report := map[string]any{"type": "daily", "daily": entries}
	pending, err := prepareUsageUpload(report, entries, platformAgy, "no higher Antigravity usage rows found")
	return pending, localToday, err
}

func loadAgyUsageEntries() ([]map[string]any, error) {
	roots, err := agyBrainRoots()
	if err != nil {
		return nil, err
	}

	byDate := map[string]*agyDailyUsage{}
	var seenFiles []os.FileInfo
	for _, root := range roots {
		if _, err := os.Stat(root); err != nil {
			if os.IsNotExist(err) {
				continue
			}
			if os.IsPermission(err) {
				continue
			}
			return nil, err
		}
		err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				if os.IsPermission(err) {
					return nil
				}
				return err
			}
			if d.IsDir() || filepath.Base(path) != "transcript.jsonl" {
				return nil
			}
			if filepath.Base(filepath.Dir(path)) != "logs" {
				return nil
			}
			info, statErr := os.Stat(path)
			if statErr != nil {
				if os.IsPermission(statErr) || os.IsNotExist(statErr) {
					return nil
				}
				return statErr
			}
			for _, seen := range seenFiles {
				if os.SameFile(seen, info) {
					return nil
				}
			}
			seenFiles = append(seenFiles, info)
			return readAgyTranscript(path, byDate)
		})
		if err != nil {
			return nil, err
		}
	}

	dates := make([]string, 0, len(byDate))
	for date := range byDate {
		dates = append(dates, date)
	}
	sort.Strings(dates)

	entries := make([]map[string]any, 0, len(dates))
	for _, date := range dates {
		usage := byDate[date]
		if usage.TotalTokens == 0 {
			continue
		}

		modelNames := make([]string, 0, len(usage.Models))
		for modelName := range usage.Models {
			modelNames = append(modelNames, modelName)
		}
		sort.Strings(modelNames)

		modelBreakdowns := make([]map[string]any, 0, len(modelNames))
		for _, modelName := range modelNames {
			modelUsage := usage.Models[modelName]
			modelBreakdowns = append(modelBreakdowns, map[string]any{
				"modelName":           modelName,
				"inputTokens":         modelUsage.Input,
				"outputTokens":        modelUsage.Output,
				"cacheCreationTokens": modelUsage.CacheCreation,
				"cacheReadTokens":     modelUsage.CacheRead,
				"totalTokens":         modelUsage.TotalTokens,
				"cost":                0.0,
				"source":              "agy-transcript-jsonl",
			})
		}

		entries = append(entries, map[string]any{
			"date":                     date,
			"inputTokens":              usage.Input,
			"outputTokens":             usage.Output,
			"cacheCreationTokens":      usage.CacheCreation,
			"cacheReadTokens":          usage.CacheRead,
			"totalInputTokens":         usage.Input,
			"totalOutputTokens":        usage.Output,
			"totalCacheCreationTokens": usage.CacheCreation,
			"totalCacheReadTokens":     usage.CacheRead,
			"totalTokens":              usage.TotalTokens,
			"totalCost":                0.0,
			"totalCostUSD":             0.0,
			"costUSD":                  0.0,
			"modelsUsed":               modelNames,
			"modelBreakdowns":          modelBreakdowns,
			"messages":                 usage.Messages,
			"sessionFiles":             len(usage.SessionFiles),
			"source":                   "agy-transcript-jsonl",
		})
	}
	return entries, nil
}

func readAgyTranscript(path string, byDate map[string]*agyDailyUsage) error {
	file, err := os.Open(path)
	if err != nil {
		if os.IsPermission(err) {
			return nil
		}
		return err
	}
	defer file.Close()

	seenSteps := map[int]bool{}
	reader := bufio.NewReaderSize(file, 1024*1024)
	for {
		raw, readErr := reader.ReadBytes('\n')
		if agyLineMayCount(raw) {
			if line := bytes.TrimSpace(raw); len(line) != 0 {
				var entry agyTranscriptLine
				if err := json.Unmarshal(line, &entry); err == nil {
					accumulateAgyStep(path, entry, byDate, seenSteps)
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}

func agyValidTokenPtr(ptr *float64) (float64, bool) {
	if ptr == nil {
		return 0, true
	}
	v := *ptr
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0, false
	}
	return v, true
}

func accumulateAgyStep(path string, entry agyTranscriptLine, byDate map[string]*agyDailyUsage, seenSteps map[int]bool) {
	if entry.InputTokens == nil && entry.OutputTokens == nil && entry.CacheReadTokens == nil && entry.CacheCreationTokens == nil {
		return
	}
	if strings.EqualFold(strings.TrimSpace(entry.Status), "RUNNING") {
		return
	}

	input, okIn := agyValidTokenPtr(entry.InputTokens)
	output, okOut := agyValidTokenPtr(entry.OutputTokens)
	cacheRead, okCR := agyValidTokenPtr(entry.CacheReadTokens)
	cacheCreation, okCC := agyValidTokenPtr(entry.CacheCreationTokens)
	if !okIn || !okOut || !okCR || !okCC {
		return
	}

	total := input + output + cacheRead + cacheCreation
	if total <= 0 {
		return
	}

	date := agyUsageDate(entry.CreatedAt)
	if date == "" || date < agyMinDate {
		return
	}

	if entry.StepIndex != nil {
		if seenSteps[*entry.StepIndex] {
			return
		}
		seenSteps[*entry.StepIndex] = true
	}

	modelName := strings.TrimSpace(entry.Model)
	if modelName == "" {
		modelName = "agy-unknown"
	}

	day := byDate[date]
	if day == nil {
		day = &agyDailyUsage{SessionFiles: map[string]bool{}, Models: map[string]*agyModelUsage{}}
		byDate[date] = day
	}
	day.Input += input
	day.Output += output
	day.CacheRead += cacheRead
	day.CacheCreation += cacheCreation
	day.TotalTokens += total
	day.Messages++
	day.SessionFiles[path] = true

	modelUsage := day.Models[modelName]
	if modelUsage == nil {
		modelUsage = &agyModelUsage{}
		day.Models[modelName] = modelUsage
	}
	modelUsage.Input += input
	modelUsage.Output += output
	modelUsage.CacheRead += cacheRead
	modelUsage.CacheCreation += cacheCreation
	modelUsage.TotalTokens += total
}

func agyUsageDate(createdAt string) string {
	createdAt = strings.TrimSpace(createdAt)
	if createdAt == "" {
		return ""
	}
	if parsed, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
		return parsed.In(time.Local).Format("2006-01-02")
	}
	if len(createdAt) >= 10 {
		prefix := createdAt[:10]
		if _, err := time.Parse("2006-01-02", prefix); err == nil {
			return prefix
		}
	}
	return ""
}

func agyBrainRoots() ([]string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	return []string{
		filepath.Join(home, ".gemini", "antigravity-cli", "brain"),
		filepath.Join(home, ".gemini", "antigravity", "brain"),
	}, nil
}
