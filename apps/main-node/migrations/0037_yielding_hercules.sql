CREATE TABLE "managed_tool_request_locks" (
	"workspace_id" text NOT NULL,
	"session_id" text NOT NULL,
	CONSTRAINT "managed_tool_request_locks_workspace_id_session_id_pk" PRIMARY KEY("workspace_id","session_id")
);
--> statement-breakpoint
ALTER TABLE "managed_tool_requests" ADD COLUMN "published_at_ms" bigint;--> statement-breakpoint
ALTER TABLE "managed_tool_requests" ADD COLUMN "sandbox_token_hashes" text;--> statement-breakpoint
CREATE INDEX "managed_tool_requests_publish_idx" ON "managed_tool_requests" USING btree ("state","published_at_ms","workspace_id","session_id");