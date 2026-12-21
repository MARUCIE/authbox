//go:build integration

package pg

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"auth-box-api/internal/domain"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func sessionTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("AUTH_BOX_TEST_DB_DSN")
	if dsn == "" {
		t.Skip("AUTH_BOX_TEST_DB_DSN not set")
	}
	pool, err := pgxpool.New(context.Background(), dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func createSessionTestUser(t *testing.T, pool *pgxpool.Pool) *domain.User {
	t.Helper()
	user := &domain.User{
		Email:             "session-" + uuid.NewString()[:8] + "@authbox.io",
		SRPSalt:           []byte("salt"),
		SRPVerifier:       []byte("verifier"),
		EncryptedVaultKey: []byte("key"),
		VaultKeyNonce:     []byte("123456789012"),
		VaultKeyTag:       []byte("1234567890abcdef"),
	}
	if err := NewUserRepository(pool).Create(context.Background(), user); err != nil {
		t.Fatalf("create user: %v", err)
	}
	return user
}

func createTestSession(t *testing.T, repo *SessionRepository, userID uuid.UUID, expiresAt time.Time) *domain.Session {
	t.Helper()
	s := &domain.Session{
		UserID:     userID,
		TokenHash:  []byte(uuid.NewString()),
		DeviceName: "test",
		ExpiresAt:  expiresAt,
	}
	if err := repo.Create(context.Background(), s); err != nil {
		t.Fatalf("create session: %v", err)
	}
	return s
}

func sessionExists(t *testing.T, pool *pgxpool.Pool, id uuid.UUID) bool {
	t.Helper()
	var found uuid.UUID
	err := pool.QueryRow(context.Background(), `SELECT id FROM sessions WHERE id = $1`, id).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return false
	}
	if err != nil {
		t.Fatalf("lookup session: %v", err)
	}
	return true
}

func TestDeleteExpiredRemovesOnlyExpiredSessions(t *testing.T) {
	pool := sessionTestPool(t)
	repo := NewSessionRepository(pool)
	user := createSessionTestUser(t, pool)

	expired := createTestSession(t, repo, user.ID, time.Now().Add(-time.Hour))
	live := createTestSession(t, repo, user.ID, time.Now().Add(time.Hour))

	n, err := repo.DeleteExpired(context.Background())
	if err != nil {
		t.Fatalf("DeleteExpired: %v", err)
	}
	// Other tests share the database, so only a lower bound is exact here.
	if n < 1 {
		t.Fatalf("DeleteExpired reported %d rows, want at least 1", n)
	}
	if sessionExists(t, pool, expired.ID) {
		t.Fatal("expired session was not deleted")
	}
	if !sessionExists(t, pool, live.ID) {
		t.Fatal("live session was deleted")
	}

	n, err = repo.DeleteExpired(context.Background())
	if err != nil {
		t.Fatalf("second DeleteExpired: %v", err)
	}
	if !sessionExists(t, pool, live.ID) {
		t.Fatalf("live session was deleted by a second sweep (%d rows)", n)
	}
}

func TestTouchSessionWritesAtMostOncePerMinute(t *testing.T) {
	pool := sessionTestPool(t)
	repo := NewSessionRepository(pool)
	user := createSessionTestUser(t, pool)
	s := createTestSession(t, repo, user.ID, time.Now().Add(time.Hour))
	ctx := context.Background()

	setLastActive := func(at time.Time) {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE sessions SET last_active_at = $1 WHERE id = $2`, at, s.ID); err != nil {
			t.Fatalf("set last_active_at: %v", err)
		}
	}
	lastActive := func() time.Time {
		t.Helper()
		var at time.Time
		if err := pool.QueryRow(ctx, `SELECT last_active_at FROM sessions WHERE id = $1`, s.ID).Scan(&at); err != nil {
			t.Fatalf("read last_active_at: %v", err)
		}
		return at
	}

	recent := time.Now().UTC().Add(-10 * time.Second).Truncate(time.Microsecond)
	setLastActive(recent)
	if err := repo.TouchSession(ctx, s.TokenHash); err != nil {
		t.Fatalf("TouchSession (recent): %v", err)
	}
	if got := lastActive(); !got.Equal(recent) {
		t.Fatalf("touch within a minute wrote last_active_at: got %v, want %v", got, recent)
	}

	stale := time.Now().UTC().Add(-5 * time.Minute).Truncate(time.Microsecond)
	setLastActive(stale)
	before := time.Now().UTC().Add(-time.Second)
	if err := repo.TouchSession(ctx, s.TokenHash); err != nil {
		t.Fatalf("TouchSession (stale): %v", err)
	}
	if got := lastActive(); got.Before(before) {
		t.Fatalf("touch after a minute did not update last_active_at: got %v, want >= %v", got, before)
	}
}
