package main

import (
	"context"
	"log/slog"
	"time"
)

// sessionReapInterval is how often expired sessions are deleted.
const sessionReapInterval = time.Hour

// deleteExpiredFunc deletes expired sessions and reports how many it removed,
// as SessionRepository.DeleteExpired does.
type deleteExpiredFunc func(context.Context) (int64, error)

// runSessionReaper calls deleteExpired once at start, then once per interval
// until ctx is done. The first sweep runs at start so a service that restarts
// more often than the interval still deletes expired sessions. Session reads
// already filter on expires_at; without this sweep the sessions table grows
// without bound.
func runSessionReaper(ctx context.Context, interval time.Duration, deleteExpired deleteExpiredFunc) {
	sweep := func() (stop bool) {
		n, err := deleteExpired(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return true
			}
			slog.Warn("session reaper failed", "error", err)
			return false
		}
		slog.Info("session reaper removed expired sessions", "count", n)
		return false
	}
	if ctx.Err() != nil || sweep() {
		return
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if sweep() {
				return
			}
		}
	}
}

// startSessionReaper runs runSessionReaper in the background. The returned
// stop cancels it and returns only after any in-flight deleteExpired has
// returned, so the caller may close the pool once stop returns.
func startSessionReaper(ctx context.Context, interval time.Duration, deleteExpired deleteExpiredFunc) (stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runSessionReaper(ctx, interval, deleteExpired)
	}()
	return func() {
		cancel()
		<-done
	}
}
