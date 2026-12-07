CREATE TABLE "session_ephemeral_deltas" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"thread_id" text,
	"frames_json" text NOT NULL,
	"created_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session_scheduled_wakeups" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"kind" text NOT NULL,
	"prompt" text NOT NULL,
	"scheduled_at" text NOT NULL,
	"causal_event_id" text NOT NULL,
	"fire_at" text,
	"cron_expr" text,
	"next_fire_at_ms" bigint NOT NULL,
	"created_at_ms" bigint NOT NULL,
	"claim_expires_at_ms" bigint
);
--> statement-breakpoint
CREATE INDEX "idx_session_ephemeral_deltas_scope_seq" ON "session_ephemeral_deltas" USING btree ("workspace_id","session_id","seq");--> statement-breakpoint
CREATE INDEX "idx_session_ephemeral_deltas_created" ON "session_ephemeral_deltas" USING btree ("created_at_ms");--> statement-breakpoint
CREATE INDEX "idx_session_scheduled_wakeups_scope" ON "session_scheduled_wakeups" USING btree ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_session_scheduled_wakeups_due" ON "session_scheduled_wakeups" USING btree ("next_fire_at_ms","claim_expires_at_ms");--> statement-breakpoint
ALTER TABLE "session_ephemeral_deltas" SET UNLOGGED;