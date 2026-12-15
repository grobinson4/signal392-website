-- Disposable tests only.
BEGIN;
LOCK TABLE verify_usage.operations IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM verify_usage.operations JOIN verify_usage.direct_attempts USING(account,operation)
 WHERE state='pending') THEN RAISE EXCEPTION 'pending payment recovery'; END IF;
END $$;
DROP TRIGGER guard_delivery ON verify_usage.operations;
DROP FUNCTION verify_usage.guard_delivery();
DROP TABLE verify_usage.m6_demo,verify_usage.direct_notices,verify_usage.direct_disputes,
 verify_usage.direct_refunds,verify_usage.direct_attempts;
COMMIT;
