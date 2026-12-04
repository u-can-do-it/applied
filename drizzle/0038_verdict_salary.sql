-- The monthly pay in PLN with every verdict: as the ad or the board states it, or the AI's estimate when
-- neither does (salary_stated false). Notifications' minimum salary reads it; null: a verdict from before
-- it was asked, which the minimum lets through. Written by `npm run db:generate` and made idempotent by
-- hand (`if not exists`).
ALTER TABLE "ai_verdicts" ADD COLUMN IF NOT EXISTS "salary_min" integer;--> statement-breakpoint
ALTER TABLE "ai_verdicts" ADD COLUMN IF NOT EXISTS "salary_max" integer;--> statement-breakpoint
ALTER TABLE "ai_verdicts" ADD COLUMN IF NOT EXISTS "salary_stated" boolean;
