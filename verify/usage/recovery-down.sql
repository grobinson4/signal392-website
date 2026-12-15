-- Disposable fixtures only. Archive evidence before teardown.
BEGIN;
LOCK TABLE verify_usage.billing_events IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS (SELECT FROM verify_usage.unpaid) OR EXISTS (
   SELECT FROM verify_usage.billing_events r WHERE r.kind='rejected' AND NOT EXISTS
   (SELECT FROM verify_usage.billing_events c WHERE c.account=r.account AND
    c.operation=r.operation AND c.kind='corrected' AND c.recorded>r.recorded))
 THEN RAISE EXCEPTION 'resolve billing exceptions first'; END IF;
END $$;
DROP TRIGGER guard_unpaid ON verify_usage.operations;
DROP FUNCTION verify_usage.block_unpaid();
DROP VIEW verify_usage.unpaid;
DROP TABLE verify_usage.m4_run,verify_usage.m4_teams,verify_usage.billing_checks,verify_usage.billing_events;
COMMIT;
