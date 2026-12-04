CREATE TABLE `session_open_calls` (
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`call_id` text NOT NULL,
	`call_kind` text NOT NULL,
	`lane` text NOT NULL,
	`state` text NOT NULL,
	`tool_name` text NOT NULL,
	`tool_use_seq` integer NOT NULL,
	`batch_seq` integer NOT NULL,
	`concurrency` text NOT NULL,
	`resource_key` text,
	`external_handle` text,
	`has_user_tool_result` integer DEFAULT 0 NOT NULL,
	`requires_approval` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `session_id`, `thread_id`, `call_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_session_open_calls_thread_seq` ON `session_open_calls` (`workspace_id`,`session_id`,`thread_id`,`tool_use_seq`);--> statement-breakpoint
CREATE INDEX `idx_session_open_calls_lane_state` ON `session_open_calls` (`lane`,`state`,`tool_use_seq`);--> statement-breakpoint
CREATE TABLE `session_thread_projection` (
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`applied_seq` integer DEFAULT 0 NOT NULL,
	`phase` text DEFAULT 'idle' NOT NULL,
	`last_compacted_seq` integer DEFAULT 0 NOT NULL,
	`active_outcome_id` text,
	`active_outcome_event_id` text,
	`active_outcome_seq` integer,
	`active_outcome_iteration` integer DEFAULT 0 NOT NULL,
	`open_worker_count` integer DEFAULT 0 NOT NULL,
	`open_client_count` integer DEFAULT 0 NOT NULL,
	`open_unknown_count` integer DEFAULT 0 NOT NULL,
	`last_status_type` text,
	`last_status_seq` integer DEFAULT 0 NOT NULL,
	`last_idle_stop_reason_type` text,
	`turn_custom_ids_json` text DEFAULT '[]' NOT NULL,
	`unknown_warning_tool_ids_json` text DEFAULT '[]' NOT NULL,
	`ready_kind` text DEFAULT 'none' NOT NULL,
	`ready_at_ms` integer,
	`interrupt_requested_seq` integer,
	`usage_input_tokens` integer DEFAULT 0 NOT NULL,
	`usage_output_tokens` integer DEFAULT 0 NOT NULL,
	`usage_cache_read_tokens` integer DEFAULT 0 NOT NULL,
	`usage_cache_creation_tokens` integer DEFAULT 0 NOT NULL,
	`claim_owner_id` text,
	`claim_attempt_id` text,
	`claim_generation` integer DEFAULT 0 NOT NULL,
	`claim_expires_at_ms` integer,
	`updated_at_ms` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `session_id`, `thread_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_session_thread_projection_ready` ON `session_thread_projection` (`ready_kind`,`ready_at_ms`,`claim_expires_at_ms`);--> statement-breakpoint
CREATE INDEX `idx_session_thread_projection_session` ON `session_thread_projection` (`workspace_id`,`session_id`);--> statement-breakpoint
ALTER TABLE `managed_session_events` ADD `event_seq` integer;--> statement-breakpoint
CREATE INDEX `idx_managed_session_events_workspace_session_seq` ON `managed_session_events` (`workspace_id`,`session_id`,`event_seq`);