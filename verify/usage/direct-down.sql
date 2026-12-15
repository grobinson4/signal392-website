-- Disposable fixtures only, after retaining evidence.
BEGIN;
LOCK TABLE verify_usage.operations IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT FROM verify_usage.operations WHERE route='direct' AND state='pending'
           AND provider_ref LIKE 'sim_m5_%') THEN RAISE EXCEPTION 'pending direct payment'; END IF;
END $$;
DROP TABLE verify_usage.direct_payments, verify_usage.direct_demo;
COMMIT;
