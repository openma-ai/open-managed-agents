ALTER TABLE `managed_environment_work` ADD `work_token_hash` text;--> statement-breakpoint
ALTER TABLE `managed_environment_work` ADD `work_token_expires_at` integer;--> statement-breakpoint
CREATE INDEX `idx_managed_environment_work_token_hash` ON `managed_environment_work` (`work_token_hash`);