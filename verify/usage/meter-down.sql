-- Disposable teardown. Do not discard unresolved events.
BEGIN;
LOCK TABLE verify_usage.operations IN ACCESS EXCLUSIVE MODE;
LOCK TABLE verify_usage.meter_outbox IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS (SELECT FROM verify_usage.meter_outbox WHERE state <> 'accepted') THEN
   RAISE EXCEPTION 'resolve outstanding meter events first';
 END IF;
END $$;
DROP TRIGGER receipt_meter ON verify_usage.operations;
DROP FUNCTION verify_usage.queue_receipt();
DROP TABLE verify_usage.m3_run;
DROP TABLE verify_usage.meter_outbox;
COMMIT;
