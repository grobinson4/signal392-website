-- Apply in a disposable pilot database, as the private service owner.
BEGIN;
CREATE SCHEMA verify_usage;
REVOKE ALL ON SCHEMA verify_usage FROM PUBLIC;
CREATE TABLE verify_usage.accounts (
  id uuid PRIMARY KEY,
  customer text UNIQUE NOT NULL CHECK(customer ~ '^cus_[A-Za-z0-9]+$'),
  route text NOT NULL CHECK(route IN ('pro','metered','direct','unknown','suspended')),
  monthly integer NOT NULL CHECK(monthly >= 0),
  pilot integer NOT NULL CHECK(pilot >= 0)
);
CREATE TABLE verify_usage.agents (
  id uuid PRIMARY KEY,
  account uuid NOT NULL REFERENCES verify_usage.accounts,
  per_call integer NOT NULL CHECK(per_call >= 0),
  daily integer NOT NULL CHECK(daily >= 0),
  UNIQUE(account,id)
);
CREATE TABLE verify_usage.credentials (
  digest text PRIMARY KEY CHECK(digest ~ '^[a-f0-9]{64}$'),
  agent uuid NOT NULL REFERENCES verify_usage.agents,
  scope text NOT NULL CHECK(scope IN ('read','issue')),
  expires timestamptz NOT NULL,
  revoked timestamptz
);
CREATE INDEX credential_agent ON verify_usage.credentials(agent);
CREATE TABLE verify_usage.operations (
  account uuid NOT NULL,
  operation uuid NOT NULL,
  agent uuid NOT NULL,
  digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
  result text NOT NULL CHECK(result IN ('BLOCK','MATCH')),
  version text NOT NULL,
  route text NOT NULL CHECK(route IN ('pro','metered','direct')),
  cents integer NOT NULL CHECK(cents >= 0),
  state text NOT NULL CHECK(state IN ('reserved','pending','issued','failed','refunded')),
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL,
  attempted timestamptz,
  settled timestamptz,
  provider_ref text UNIQUE,
  receipt_id uuid UNIQUE,
  payload text,
  signature text,
  PRIMARY KEY(account,operation),
  FOREIGN KEY(account,agent) REFERENCES verify_usage.agents(account,id),
  CHECK((route='pro')=(cents=0)),
  CHECK((provider_ref IS NULL)=(attempted IS NULL)),
  CHECK((state='issued')=(receipt_id IS NOT NULL)),
  CHECK((state='issued')=(payload IS NOT NULL)),
  CHECK((state='issued')=(signature IS NOT NULL)),
  CHECK((state IN ('issued','refunded','failed'))=(settled IS NOT NULL)),
  CHECK(state NOT IN ('pending','refunded') OR route='direct'),
  CHECK(CASE WHEN route <> 'direct' OR state = 'reserved' THEN provider_ref IS NULL WHEN state='failed' THEN true ELSE provider_ref IS NOT NULL END)
);
CREATE INDEX spend_account ON verify_usage.operations(account,state,settled);
CREATE TABLE verify_usage.transitions (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account uuid NOT NULL, operation uuid NOT NULL,
  state text NOT NULL, recorded timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(account,operation) REFERENCES verify_usage.operations
);
CREATE FUNCTION verify_usage.record_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO verify_usage.transitions(account,operation,state)
    VALUES(NEW.account, NEW.operation, NEW.state);
  RETURN NEW;
END $$;
CREATE TRIGGER log_operation AFTER INSERT OR UPDATE OF state ON verify_usage.operations
  FOR EACH ROW EXECUTE FUNCTION verify_usage.record_change();
REVOKE ALL ON ALL TABLES IN SCHEMA verify_usage FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA verify_usage FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA verify_usage FROM PUBLIC;
COMMIT;
