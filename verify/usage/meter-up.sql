-- Apply once after up.sql. Never back-bill pre-migration operations.
BEGIN;
CREATE TABLE verify_usage.m3_run (singleton boolean PRIMARY KEY CHECK(singleton), run uuid UNIQUE NOT NULL, frozen bigint NOT NULL);
REVOKE ALL ON verify_usage.m3_run FROM PUBLIC;
CREATE TABLE verify_usage.meter_outbox (
  account uuid NOT NULL,
  operation uuid NOT NULL,
  identifier text GENERATED ALWAYS AS (account::text || '_' || operation::text) STORED UNIQUE,
  customer text NOT NULL,
  issued bigint NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','accepted','review')),
  attempts integer NOT NULL DEFAULT 0,
  due timestamptz NOT NULL DEFAULT clock_timestamp(),
  accepted timestamptz,
  PRIMARY KEY(account,operation),
  FOREIGN KEY(account,operation) REFERENCES verify_usage.operations,
  CHECK ((state='accepted')=(accepted IS NOT NULL))
);
CREATE INDEX meter_ready ON verify_usage.meter_outbox(due) WHERE state IN ('queued','sending');
CREATE FUNCTION verify_usage.queue_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.version <> 'pilot-1' OR NEW.cents <> 50 THEN
    RAISE EXCEPTION 'unmapped metered price';
  END IF;
  INSERT INTO verify_usage.meter_outbox(account,operation,customer,issued)
    VALUES(NEW.account, NEW.operation,
      (SELECT customer FROM verify_usage.accounts WHERE id=NEW.account AND route='metered'),
      floor(extract(epoch from NEW.settled))::bigint);
  RETURN NEW;
END $$;
CREATE TRIGGER receipt_meter AFTER UPDATE OF state ON verify_usage.operations
 FOR EACH ROW WHEN (NEW.route='metered' AND NEW.state='issued' AND OLD.state='reserved')
 EXECUTE FUNCTION verify_usage.queue_receipt();
REVOKE ALL ON verify_usage.meter_outbox FROM PUBLIC;
REVOKE ALL ON FUNCTION verify_usage.queue_receipt() FROM PUBLIC;
COMMIT;
