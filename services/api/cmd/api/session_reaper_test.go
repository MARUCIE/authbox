package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// syncBuffer lets the reaper goroutine log while the test reads.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func captureLogs(t *testing.T) *syncBuffer {
	t.Helper()
	buf := &syncBuffer{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

// stopWithin calls stop and fails the test if it does not return in time.
func stopWithin(t *testing.T, stop func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		stop()
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("reaper did not stop")
	}
}

func TestSessionReaperDeletesEachTickLogsCountAndStopsOnCancel(t *testing.T) {
	logs := captureLogs(t)
	var calls atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	stop := startSessionReaper(ctx, 5*time.Millisecond, func(context.Context) (int64, error) {
		calls.Add(1)
		return 3, nil
	})

	deadline := time.Now().Add(2 * time.Second)
	for calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	stopWithin(t, stop)

	if calls.Load() < 2 {
		t.Fatalf("DeleteExpired called %d times, want at least 2", calls.Load())
	}
	after := calls.Load()
	time.Sleep(20 * time.Millisecond)
	if calls.Load() != after {
		t.Fatal("DeleteExpired was called after the reaper stopped")
	}
	if !strings.Contains(logs.String(), `"count":3`) {
		t.Fatalf("reaper did not log the deleted count; logs: %s", logs.String())
	}
}

func TestSessionReaperKeepsRunningAfterAnError(t *testing.T) {
	logs := captureLogs(t)
	var calls atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stop := startSessionReaper(ctx, 5*time.Millisecond, func(context.Context) (int64, error) {
		if calls.Add(1) == 1 {
			return 0, errors.New("db unavailable")
		}
		return 0, nil
	})

	deadline := time.Now().Add(2 * time.Second)
	for calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	cancel()
	stopWithin(t, stop)

	if calls.Load() < 2 {
		t.Fatalf("reaper stopped after a failed sweep: %d calls", calls.Load())
	}
	if !strings.Contains(logs.String(), "db unavailable") {
		t.Fatalf("failed sweep was not logged; logs: %s", logs.String())
	}
}

func TestSessionReaperDoesNotRunWhenAlreadyCancelled(t *testing.T) {
	var calls atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	stop := startSessionReaper(ctx, time.Hour, func(context.Context) (int64, error) {
		calls.Add(1)
		return 0, nil
	})
	stopWithin(t, stop)
	if calls.Load() != 0 {
		t.Fatalf("DeleteExpired called %d times on a cancelled context", calls.Load())
	}
}

func TestStopSessionReaperWaitsForInFlightSweep(t *testing.T) {
	inFlight := make(chan struct{})
	var once sync.Once
	var returned atomic.Bool
	stop := startSessionReaper(context.Background(), time.Millisecond, func(ctx context.Context) (int64, error) {
		once.Do(func() { close(inFlight) })
		<-ctx.Done()
		time.Sleep(20 * time.Millisecond)
		returned.Store(true)
		return 0, ctx.Err()
	})

	select {
	case <-inFlight:
	case <-time.After(2 * time.Second):
		t.Fatal("DeleteExpired was never called")
	}
	stopWithin(t, stop)
	if !returned.Load() {
		t.Fatal("stop returned while DeleteExpired was still running")
	}
}

func TestSessionReaperSweepsOnceAtStart(t *testing.T) {
	captureLogs(t)
	called := make(chan struct{}, 1)
	stop := startSessionReaper(context.Background(), time.Hour, func(context.Context) (int64, error) {
		select {
		case called <- struct{}{}:
		default:
		}
		return 0, nil
	})
	defer stopWithin(t, stop)
	select {
	case <-called:
	case <-time.After(2 * time.Second):
		t.Fatal("DeleteExpired was not called at start; with an hourly interval a frequently restarted service would never sweep")
	}
}
