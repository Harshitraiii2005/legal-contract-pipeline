package handlers

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/concord/backend-go/db"
	"github.com/concord/backend-go/services"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v4"
)

// NegotiationHandler serves negotiation runs (Phase 2). The worker does the
// negotiating; this creates runs, streams their progress and records the
// user's accept/reject decisions, which nudge playbook rule weights.
type NegotiationHandler struct {
	queue *services.Queue
}

func NewNegotiationHandler(queue *services.Queue) *NegotiationHandler {
	return &NegotiationHandler{queue: queue}
}

// How much one accept/reject moves each playbook rule cited for a clause.
const weightStep = 0.1

var counterpartyStyles = map[string]bool{"balanced": true, "aggressive": true, "cooperative": true}

type createNegotiationReq struct {
	ContractID        string `json:"contract_id"`
	Rounds            int    `json:"rounds"`
	CounterpartyStyle string `json:"counterparty_style"`
}

func (r *createNegotiationReq) normalize() error {
	if r.ContractID == "" {
		return errors.New("contract_id is required")
	}
	if r.Rounds == 0 {
		r.Rounds = 3
	}
	if r.Rounds < 1 || r.Rounds > 5 {
		return errors.New("rounds must be between 1 and 5")
	}
	if r.CounterpartyStyle == "" {
		r.CounterpartyStyle = "balanced"
	}
	if !counterpartyStyles[r.CounterpartyStyle] {
		return errors.New("counterparty_style must be balanced, aggressive or cooperative")
	}
	return nil
}

type negotiationRun struct {
	ID         string            `json:"id"`
	ContractID string            `json:"contract_id"`
	Status     string            `json:"status"`
	Config     json.RawMessage   `json:"config"`
	Result     json.RawMessage   `json:"result"`
	StopReason string            `json:"stop_reason"`
	Error      string            `json:"error"`
	CostUSD    float64           `json:"cost_usd"`
	Tokens     int               `json:"tokens"`
	CreatedAt  time.Time         `json:"created_at"`
	UpdatedAt  time.Time         `json:"updated_at"`
	Rounds     []json.RawMessage `json:"rounds,omitempty"`
	Decisions  map[int]string    `json:"decisions,omitempty"`
}

const runColumns = `id, contract_id, status, config, result, stop_reason, error, cost_usd, tokens, created_at, updated_at`

func scanRun(row pgx.Row) (negotiationRun, error) {
	var r negotiationRun
	var config, result []byte
	err := row.Scan(&r.ID, &r.ContractID, &r.Status, &config, &result, &r.StopReason, &r.Error,
		&r.CostUSD, &r.Tokens, &r.CreatedAt, &r.UpdatedAt)
	r.Config = config
	if result != nil {
		r.Result = result
	}
	return r, err
}

// Create starts a negotiation for a contract the session owns and that has
// finished review.
func (h *NegotiationHandler) Create(c *fiber.Ctx) error {
	sessionID := c.Locals("session_id").(string)
	var req createNegotiationReq
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"detail": "Invalid request body"})
	}
	if err := req.normalize(); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"detail": err.Error()})
	}
	if h.queue == nil {
		return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"detail": "Queue unavailable"})
	}

	ctx := context.Background()
	var reviewed bool
	if err := db.Pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM reviews r JOIN contracts c ON c.id = r.contract_id
		                WHERE c.id = $1 AND c.owner_id = $2)`,
		req.ContractID, sessionID).Scan(&reviewed); err != nil || !reviewed {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"detail": "No finished review for this contract"})
	}

	runID := uuid.New().String()
	config, _ := json.Marshal(fiber.Map{"rounds": req.Rounds, "counterparty_style": req.CounterpartyStyle})
	run, err := scanRun(db.Pool.QueryRow(ctx,
		`INSERT INTO negotiation_runs (id, contract_id, owner_id, config) VALUES ($1, $2, $3, $4)
		 RETURNING `+runColumns,
		runID, req.ContractID, sessionID, config))
	if err != nil {
		log.Printf("[negotiations] insert: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Could not create negotiation"})
	}

	if err := h.queue.EnqueueNegotiation(ctx, runID); err != nil {
		log.Printf("[negotiations] enqueue: %v", err)
		db.Pool.Exec(ctx, `UPDATE negotiation_runs SET status = 'failed', error = 'could not enqueue', updated_at = now() WHERE id = $1`, runID)
		return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"detail": "Could not enqueue negotiation"})
	}
	writeAuditEvent(req.ContractID, "negotiation_started", &sessionID, nil, nil,
		map[string]interface{}{"run_id": runID, "rounds": req.Rounds, "counterparty_style": req.CounterpartyStyle})
	return c.Status(fiber.StatusCreated).JSON(run)
}

// List returns the session's runs, optionally for one contract, newest first.
func (h *NegotiationHandler) List(c *fiber.Ctx) error {
	sessionID := c.Locals("session_id").(string)
	contractID := c.Query("contract_id")
	rows, err := db.Pool.Query(context.Background(),
		`SELECT `+runColumns+` FROM negotiation_runs
		 WHERE owner_id = $1 AND ($2 = '' OR contract_id = $2)
		 ORDER BY created_at DESC LIMIT 50`,
		sessionID, contractID)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
	}
	defer rows.Close()
	runs := make([]negotiationRun, 0)
	for rows.Next() {
		run, err := scanRun(rows)
		if err != nil {
			continue
		}
		run.Result = nil // list view stays light; GET /:id has the result
		runs = append(runs, run)
	}
	return c.JSON(runs)
}

func (h *NegotiationHandler) loadRun(ctx context.Context, sessionID, runID string) (negotiationRun, error) {
	return scanRun(db.Pool.QueryRow(ctx,
		`SELECT `+runColumns+` FROM negotiation_runs WHERE id = $1 AND owner_id = $2`, runID, sessionID))
}

func loadRounds(ctx context.Context, runID string) ([]json.RawMessage, error) {
	rows, err := db.Pool.Query(ctx, `SELECT payload FROM negotiation_rounds WHERE run_id = $1 ORDER BY round`, runID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	rounds := make([]json.RawMessage, 0)
	for rows.Next() {
		var p []byte
		if err := rows.Scan(&p); err == nil {
			rounds = append(rounds, p)
		}
	}
	return rounds, nil
}

// Get returns a run with its round transcript and the user's decisions.
func (h *NegotiationHandler) Get(c *fiber.Ctx) error {
	sessionID := c.Locals("session_id").(string)
	ctx := context.Background()
	run, err := h.loadRun(ctx, sessionID, c.Params("id"))
	if err != nil {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"detail": "Negotiation not found"})
	}
	if run.Rounds, err = loadRounds(ctx, run.ID); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
	}
	run.Decisions = map[int]string{}
	rows, err := db.Pool.Query(ctx, `SELECT clause_id, decision FROM negotiation_decisions WHERE run_id = $1`, run.ID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var id int
			var d string
			if rows.Scan(&id, &d) == nil {
				run.Decisions[id] = d
			}
		}
	}
	return c.JSON(run)
}

// sseData frames one payload as a Server-Sent Event.
func sseData(payload []byte) []byte {
	return []byte("data: " + strings.ReplaceAll(string(payload), "\n", "\ndata: ") + "\n\n")
}

func terminalEvent(run negotiationRun) []byte {
	switch run.Status {
	case "completed":
		return []byte(`{"type":"done"}`)
	case "failed":
		b, _ := json.Marshal(fiber.Map{"type": "error", "message": run.Error})
		return b
	}
	return nil
}

// Events streams a run's progress as SSE: a snapshot of persisted rounds,
// then live events from the worker until the run finishes. Every payload is
// JSON with a "type" of status, round, done or error.
func (h *NegotiationHandler) Events(c *fiber.Ctx) error {
	sessionID := c.Locals("session_id").(string)
	ctx := context.Background()
	if _, err := h.loadRun(ctx, sessionID, c.Params("id")); err != nil {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"detail": "Negotiation not found"})
	}
	if h.queue == nil {
		return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"detail": "Queue unavailable"})
	}

	// Subscribe before reading the snapshot, so an event published in
	// between is seen (possibly twice; the client dedupes rounds by number).
	runID := c.Params("id")
	sub, err := h.queue.Subscribe(ctx, services.NegotiationChannel(runID))
	if err != nil {
		return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"detail": "Queue unavailable"})
	}
	run, err := h.loadRun(ctx, sessionID, runID)
	if err != nil {
		sub.Close()
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"detail": "Negotiation not found"})
	}
	rounds, err := loadRounds(ctx, runID)
	if err != nil {
		sub.Close()
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Could not load negotiation rounds"})
	}

	c.Set("Content-Type", "text/event-stream")
	c.Set("Cache-Control", "no-cache")
	c.Set("Connection", "keep-alive")
	c.Set("X-Accel-Buffering", "no")

	c.Context().SetBodyStreamWriter(func(w *bufio.Writer) {
		defer sub.Close()
		status, _ := json.Marshal(fiber.Map{"type": "status", "status": run.Status})
		w.Write(sseData(status))
		for _, r := range rounds {
			w.Write(sseData([]byte(fmt.Sprintf(`{"type":"round","round":%s}`, r))))
		}
		if end := terminalEvent(run); end != nil {
			w.Write(sseData(end))
			w.Flush()
			return
		}
		if w.Flush() != nil {
			return
		}

		ping := time.NewTicker(15 * time.Second)
		defer ping.Stop()
		msgs := sub.Channel()
		for {
			select {
			case msg, ok := <-msgs:
				if !ok {
					return
				}
				w.Write(sseData([]byte(msg.Payload)))
				if w.Flush() != nil {
					return
				}
				var evt struct {
					Type string `json:"type"`
				}
				if json.Unmarshal([]byte(msg.Payload), &evt) == nil && (evt.Type == "done" || evt.Type == "error") {
					return
				}
			case <-ping.C:
				// Comment line: keeps proxies from timing out, detects closed clients.
				w.WriteString(": ping\n\n")
				if w.Flush() != nil {
					return
				}
			}
		}
	})
	return nil
}

type decisionReq struct {
	ClauseID int    `json:"clause_id"`
	Decision string `json:"decision"`
}

func decisionSign(d string) int {
	switch d {
	case "accept":
		return 1
	case "reject":
		return -1
	}
	return 0
}

// weightDelta is what changing a clause's decision from old to new does to
// each cited rule: accepting our redline endorses the rules behind it,
// rejecting it says we would not push that hard. Switching a decision
// reverses the earlier nudge, so repeated clicks never accumulate.
func weightDelta(oldDecision, newDecision string) float64 {
	return weightStep * float64(decisionSign(newDecision)-decisionSign(oldDecision))
}

// ruleIDsForClause finds the playbook rules our counsel cited for a clause in
// a completed run's result.
func ruleIDsForClause(result []byte, clauseID int) ([]string, bool) {
	var parsed struct {
		Clauses []struct {
			ClauseID        int      `json:"clause_id"`
			PlaybookRuleIDs []string `json:"playbook_rule_ids"`
		} `json:"clauses"`
	}
	if json.Unmarshal(result, &parsed) != nil {
		return nil, false
	}
	for _, cl := range parsed.Clauses {
		if cl.ClauseID == clauseID {
			return cl.PlaybookRuleIDs, true
		}
	}
	return nil, false
}

type weightChange struct {
	RuleID    string  `json:"rule_id"`
	Title     string  `json:"title"`
	OldWeight float64 `json:"old_weight"`
	NewWeight float64 `json:"new_weight"`
}

// Decide records accept/reject on our counsel's redline for one clause and
// adjusts the weights of the playbook rules it cited. Every change is
// written to the contract's audit log.
func (h *NegotiationHandler) Decide(c *fiber.Ctx) error {
	sessionID := c.Locals("session_id").(string)
	var req decisionReq
	if err := c.BodyParser(&req); err != nil || decisionSign(req.Decision) == 0 {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"detail": "decision must be accept or reject"})
	}
	ctx := context.Background()
	run, err := h.loadRun(ctx, sessionID, c.Params("id"))
	if err != nil {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"detail": "Negotiation not found"})
	}
	if run.Status != "completed" {
		return c.Status(fiber.StatusConflict).JSON(fiber.Map{"detail": "Negotiation has not finished"})
	}
	ruleIDs, found := ruleIDsForClause(run.Result, req.ClauseID)
	if !found {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"detail": "Clause was not negotiated in this run"})
	}

	tx, err := db.Pool.Begin(ctx)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
	}
	defer tx.Rollback(ctx)

	var previous string
	err = tx.QueryRow(ctx, `SELECT decision FROM negotiation_decisions WHERE run_id = $1 AND clause_id = $2 FOR UPDATE`,
		run.ID, req.ClauseID).Scan(&previous)
	if err != nil && err != pgx.ErrNoRows {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO negotiation_decisions (run_id, clause_id, decision) VALUES ($1, $2, $3)
		 ON CONFLICT (run_id, clause_id) DO UPDATE SET decision = EXCLUDED.decision, decided_at = now()`,
		run.ID, req.ClauseID, req.Decision); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
	}

	changes := make([]weightChange, 0)
	if delta := weightDelta(previous, req.Decision); delta != 0 && len(ruleIDs) > 0 {
		rows, err := tx.Query(ctx,
			`WITH old AS (SELECT id, weight FROM playbook_rules WHERE owner_id = $1 AND id = ANY($2) FOR UPDATE)
			 UPDATE playbook_rules p
			 SET weight = LEAST(2.0, GREATEST(0.2, p.weight + $3::numeric)), updated_at = now()
			 FROM old WHERE p.id = old.id
			 RETURNING p.id, p.title, old.weight::float8, p.weight::float8`,
			sessionID, ruleIDs, delta)
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
		}
		for rows.Next() {
			var wc weightChange
			if rows.Scan(&wc.RuleID, &wc.Title, &wc.OldWeight, &wc.NewWeight) == nil {
				changes = append(changes, wc)
			}
		}
		rows.Close()
		if rows.Err() != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
	}

	for _, wc := range changes {
		writeAuditEvent(run.ContractID, "playbook_weight_updated", &sessionID, nil, nil, map[string]interface{}{
			"run_id": run.ID, "clause_id": req.ClauseID, "decision": req.Decision,
			"rule_id": wc.RuleID, "rule_title": wc.Title, "old_weight": wc.OldWeight, "new_weight": wc.NewWeight,
		})
	}
	return c.JSON(fiber.Map{"clause_id": req.ClauseID, "decision": req.Decision, "weight_changes": changes})
}

type playbookRule struct {
	ID         string    `json:"id"`
	ClauseType string    `json:"clause_type"`
	Title      string    `json:"title"`
	Guidance   string    `json:"guidance"`
	Fallback   string    `json:"fallback"`
	Weight     float64   `json:"weight"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// Playbook lists the session's rules and current weights. Rules are seeded
// by the worker on the session's first negotiation.
func (h *NegotiationHandler) Playbook(c *fiber.Ctx) error {
	sessionID := c.Locals("session_id").(string)
	rows, err := db.Pool.Query(context.Background(),
		`SELECT id, clause_type, title, guidance, fallback, weight::float8, updated_at
		 FROM playbook_rules WHERE owner_id = $1 ORDER BY clause_type, title`, sessionID)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"detail": "Database error"})
	}
	defer rows.Close()
	rules := make([]playbookRule, 0)
	for rows.Next() {
		var r playbookRule
		if rows.Scan(&r.ID, &r.ClauseType, &r.Title, &r.Guidance, &r.Fallback, &r.Weight, &r.UpdatedAt) == nil {
			rules = append(rules, r)
		}
	}
	return c.JSON(rules)
}
