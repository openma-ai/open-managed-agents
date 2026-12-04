CREATE TABLE "session_open_calls" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"call_id" text NOT NULL,
	"call_kind" text NOT NULL,
	"lane" text NOT NULL,
	"state" text NOT NULL,
	"tool_name" text NOT NULL,
	"tool_use_seq" bigint NOT NULL,
	"batch_seq" bigint NOT NULL,
	"concurrency" text NOT NULL,
	"resource_key" text,
	"external_handle" text,
	"has_user_tool_result" bigint DEFAULT 0 NOT NULL,
	"requires_approval" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "session_open_calls_workspace_id_session_id_thread_id_call_id_pk" PRIMARY KEY("workspace_id","session_id","thread_id","call_id")
);
--> statement-breakpoint
CREATE TABLE "session_thread_projection" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"applied_seq" bigint DEFAULT 0 NOT NULL,
	"phase" text DEFAULT 'idle' NOT NULL,
	"last_compacted_seq" bigint DEFAULT 0 NOT NULL,
	"active_outcome_id" text,
	"active_outcome_event_id" text,
	"active_outcome_seq" bigint,
	"active_outcome_iteration" bigint DEFAULT 0 NOT NULL,
	"open_worker_count" bigint DEFAULT 0 NOT NULL,
	"open_client_count" bigint DEFAULT 0 NOT NULL,
	"open_unknown_count" bigint DEFAULT 0 NOT NULL,
	"last_status_type" text,
	"last_status_seq" bigint DEFAULT 0 NOT NULL,
	"last_idle_stop_reason_type" text,
	"turn_custom_ids_json" text DEFAULT '[]' NOT NULL,
	"unknown_warning_tool_ids_json" text DEFAULT '[]' NOT NULL,
	"ready_kind" text DEFAULT 'none' NOT NULL,
	"ready_at_ms" bigint,
	"interrupt_requested_seq" bigint,
	"usage_input_tokens" bigint DEFAULT 0 NOT NULL,
	"usage_output_tokens" bigint DEFAULT 0 NOT NULL,
	"usage_cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"usage_cache_creation_tokens" bigint DEFAULT 0 NOT NULL,
	"claim_owner_id" text,
	"claim_attempt_id" text,
	"claim_generation" bigint DEFAULT 0 NOT NULL,
	"claim_expires_at_ms" bigint,
	"updated_at_ms" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "session_thread_projection_workspace_id_session_id_thread_id_pk" PRIMARY KEY("workspace_id","session_id","thread_id")
);
--> statement-breakpoint
ALTER TABLE "managed_session_events" ADD COLUMN "event_seq" bigint;--> statement-breakpoint
CREATE INDEX "idx_session_open_calls_thread_seq" ON "session_open_calls" USING btree ("workspace_id","session_id","thread_id","tool_use_seq");--> statement-breakpoint
CREATE INDEX "idx_session_open_calls_lane_state" ON "session_open_calls" USING btree ("lane","state","tool_use_seq");--> statement-breakpoint
CREATE INDEX "idx_session_thread_projection_ready" ON "session_thread_projection" USING btree ("ready_kind","ready_at_ms","claim_expires_at_ms");--> statement-breakpoint
CREATE INDEX "idx_session_thread_projection_session" ON "session_thread_projection" USING btree ("workspace_id","session_id");--> statement-breakpoint
CREATE INDEX "idx_managed_session_events_workspace_session_seq" ON "managed_session_events" USING btree ("workspace_id","session_id","event_seq");