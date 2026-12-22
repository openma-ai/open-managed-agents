ALTER TABLE `managed_environment_work` ADD `sealed_egress_ca` text;--> statement-breakpoint
ALTER TABLE `managed_session_executions` ADD `sealed_egress_ca` text;--> statement-breakpoint
ALTER TABLE `managed_tool_requests` ADD `sealed_egress_ca` text;