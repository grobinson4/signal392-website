-- Private sandbox only. Apply after meter-up.sql.
BEGIN;
CREATE TABLE verify_usage.billing_events (
  event text PRIMARY KEY,
  account uuid NOT NULL REFERENCES verify_usage.accounts,
  kind text NOT NULL CHECK(kind IN ('failed','paid','rejected','corrected','credit')),
  invoice text,
  operation uuid,
  recorded timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account,operation) REFERENCES verify_usage.operations,
  CHECK ((kind IN ('failed','paid')) = (operation IS NULL)),
  CHECK ((kind IN ('failed','paid','credit')) = (invoice IS NOT NULL))
);
CREATE UNIQUE INDEX single_adjustment ON verify_usage.billing_events(account,operation,kind)
 WHERE kind IN ('credit','corrected');
CREATE TABLE verify_usage.billing_checks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account uuid NOT NULL REFERENCES verify_usage.accounts,
  recorded timestamptz NOT NULL DEFAULT clock_timestamp(),
  evidence jsonb NOT NULL
);
REVOKE ALL ON verify_usage.billing_events, verify_usage.billing_checks FROM PUBLIC;
CREATE VIEW verify_usage.unpaid AS
 SELECT DISTINCT f.account,f.invoice FROM verify_usage.billing_events f
 WHERE f.kind='failed' AND NOT EXISTS (
 SELECT FROM verify_usage.billing_events p WHERE p.account=f.account
 AND p.invoice=f.invoice AND p.kind='paid');
CREATE FUNCTION verify_usage.block_unpaid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.route='metered' AND NEW.state IN ('reserved','issued')
    AND EXISTS(SELECT FROM verify_usage.unpaid WHERE account=NEW.account) THEN
    RAISE EXCEPTION 'PAYMENT_REQUIRED';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_unpaid BEFORE INSERT OR UPDATE OF state ON verify_usage.operations
 FOR EACH ROW EXECUTE FUNCTION verify_usage.block_unpaid();
REVOKE ALL ON FUNCTION verify_usage.block_unpaid() FROM PUBLIC;
CREATE TABLE verify_usage.m4_run (
 singleton boolean PRIMARY KEY CHECK(singleton),run uuid UNIQUE NOT NULL,frozen bigint NOT NULL
);
CREATE TABLE verify_usage.m4_teams (
 slot int PRIMARY KEY CHECK (slot IN (1,2)),scope jsonb NOT NULL,draft text UNIQUE
);
REVOKE ALL ON verify_usage.m4_run,verify_usage.m4_teams FROM PUBLIC;
COMMIT;
