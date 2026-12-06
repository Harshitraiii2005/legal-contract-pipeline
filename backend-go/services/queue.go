package services

import (
	"context"
	"encoding/json"
	"fmt"
	"log"

	"github.com/concord/backend-go/config"
	"github.com/go-redis/redis/v8"
)

// Queue provides Redis-based job enqueueing for the Node.js pipeline worker.
type Queue struct {
	client    *redis.Client
	queueName string
}

// PipelineJob is the job payload sent to the Node.js worker via Redis.
type PipelineJob struct {
	ContractID   string `json:"contract_id"`
	ContractText string `json:"contract_text"`
	ContractName string `json:"contract_name"`
	UserID       string `json:"user_id"`
}

// NewQueue creates a new Redis queue client.
func NewQueue(cfg *config.Config) (*Queue, error) {
	opt, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return nil, fmt.Errorf("failed to parse Redis URL: %w", err)
	}
	client := redis.NewClient(opt)

	if err := client.Ping(context.Background()).Err(); err != nil {
		return nil, fmt.Errorf("failed to connect to Redis: %w", err)
	}

	log.Println("[queue] Connected to Redis")
	return &Queue{client: client, queueName: "pipeline:jobs"}, nil
}

// Enqueue adds a pipeline job to the Redis queue.
// Uses BullMQ-compatible format so the Node.js worker can consume it.
func (q *Queue) Enqueue(ctx context.Context, job PipelineJob) error {
	data, err := json.Marshal(job)
	if err != nil {
		return fmt.Errorf("failed to marshal job: %w", err)
	}

	// Use RPUSH to add to the BullMQ-compatible queue
	// BullMQ uses a specific key format; we use a simple list
	// The Node.js worker will BLPOP from this key
	if err := q.client.RPush(ctx, q.queueName, data).Err(); err != nil {
		return fmt.Errorf("failed to enqueue job: %w", err)
	}

	log.Printf("[queue] Enqueued pipeline job for contract %s", job.ContractID)
	return nil
}

// NegotiationQueue is the Redis list negotiation jobs go on; the worker
// BLPOPs it alongside the review queue.
const NegotiationQueue = "negotiation:jobs"

// EnqueueNegotiation pushes a negotiation job. The worker loads everything
// else (contract, review, config) from Postgres by run id.
func (q *Queue) EnqueueNegotiation(ctx context.Context, runID string) error {
	data, _ := json.Marshal(map[string]string{"run_id": runID})
	return q.client.RPush(ctx, NegotiationQueue, data).Err()
}

// NegotiationChannel is the pub/sub channel the worker publishes a run's
// progress events on.
func NegotiationChannel(runID string) string { return "negotiation:" + runID }

// Subscribe opens a pub/sub subscription and waits until Redis confirms it,
// so nothing published after this returns can be missed.
func (q *Queue) Subscribe(ctx context.Context, channel string) (*redis.PubSub, error) {
	sub := q.client.Subscribe(ctx, channel)
	if _, err := sub.Receive(ctx); err != nil {
		sub.Close()
		return nil, err
	}
	return sub, nil
}

// Close closes the Redis connection.
func (q *Queue) Close() error {
	return q.client.Close()
}
