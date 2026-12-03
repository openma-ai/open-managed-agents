CREATE TABLE `managed_tool_request_locks` (
	`workspace_id` text NOT NULL,
	`session_id` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `session_id`)
);
--> statement-breakpoint
ALTER TABLE `managed_tool_requests` ADD `published_at_ms` integer;--> statement-breakpoint
ALTER TABLE `managed_tool_requests` ADD `sandbox_token_hashes` text;--> statement-breakpoint
CREATE INDEX `managed_tool_requests_publish_idx` ON `managed_tool_requests` (`state`,`published_at_ms`,`workspace_id`,`session_id`);