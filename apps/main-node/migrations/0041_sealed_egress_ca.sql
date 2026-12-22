ALTER TABLE "managed_environment_work" ADD COLUMN "sealed_egress_ca" text;--> statement-breakpoint
ALTER TABLE "managed_session_executions" ADD COLUMN "sealed_egress_ca" text;--> statement-breakpoint
ALTER TABLE "managed_tool_requests" ADD COLUMN "sealed_egress_ca" text;