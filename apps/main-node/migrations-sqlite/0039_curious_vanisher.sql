CREATE TABLE `session_ephemeral_deltas` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`thread_id` text,
	`frames_json` text NOT NULL,
	`created_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_session_ephemeral_deltas_scope_seq` ON `session_ephemeral_deltas` (`workspace_id`,`session_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_session_ephemeral_deltas_created` ON `session_ephemeral_deltas` (`created_at_ms`);--> statement-breakpoint
CREATE TABLE `session_scheduled_wakeups` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	`kind` text NOT NULL,
	`prompt` text NOT NULL,
	`scheduled_at` text NOT NULL,
	`causal_event_id` text NOT NULL,
	`fire_at` text,
	`cron_expr` text,
	`next_fire_at_ms` integer NOT NULL,
	`created_at_ms` integer NOT NULL,
	`claim_expires_at_ms` integer
);
--> statement-breakpoint
CREATE INDEX `idx_session_scheduled_wakeups_scope` ON `session_scheduled_wakeups` (`workspace_id`,`session_id`);--> statement-breakpoint
CREATE INDEX `idx_session_scheduled_wakeups_due` ON `session_scheduled_wakeups` (`next_fire_at_ms`,`claim_expires_at_ms`);