ALTER TABLE "managed_environment_work" ADD COLUMN "work_token_hash" text;--> statement-breakpoint
ALTER TABLE "managed_environment_work" ADD COLUMN "work_token_expires_at" bigint;--> statement-breakpoint
CREATE INDEX "idx_managed_environment_work_token_hash" ON "managed_environment_work" USING btree ("work_token_hash");