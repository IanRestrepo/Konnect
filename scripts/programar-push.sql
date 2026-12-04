DO $migration$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('konnect'), hashtext('programar-push'));
  ALTER TABLE public."TeamNotification" ADD COLUMN IF NOT EXISTS "pushDueAt" TIMESTAMP(3);
  CREATE INDEX IF NOT EXISTS "TeamNotification_pushDueAt_idx" ON public."TeamNotification" ("pushDueAt");
END;
$migration$;
