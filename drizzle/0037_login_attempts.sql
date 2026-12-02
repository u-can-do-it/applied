-- The login's wrong passwords in a row, one row (features/login/actions.ts): past a few, each attempt waits
-- longer after the one before (lib/db/repos/login-attempts.ts). A new table only, so the code deployed before
-- it never reads it. Written by `npm run db:generate` and made idempotent by hand (`if not exists`, the row
-- added once). RLS on with no policies, as every table.
CREATE TABLE IF NOT EXISTS "login_attempts" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	CONSTRAINT "login_attempts_id_check" CHECK (id)
);
--> statement-breakpoint
ALTER TABLE "login_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
INSERT INTO "login_attempts" ("id") VALUES (true) ON CONFLICT DO NOTHING;
