BEGIN;
CREATE TABLE verify_usage.direct_payments(
  account uuid NOT NULL, operation uuid NOT NULL,
  payment text UNIQUE NOT NULL CHECK(payment ~ '^pi_[A-Za-z0-9]+$'),
  binding text UNIQUE NOT NULL CHECK(binding ~ '^[a-f0-9]{64}$'),
  verified timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(account,operation),
  FOREIGN KEY(account,operation) REFERENCES verify_usage.operations
);
-- Keep the standalone demo pinned to one identity and operation across restarts.
CREATE TABLE verify_usage.direct_demo(
 singleton boolean PRIMARY KEY CHECK(singleton),
 account uuid NOT NULL, agent uuid NOT NULL, operation uuid NOT NULL,
 public_key text,
 FOREIGN KEY(account,agent) REFERENCES verify_usage.agents(account,id)
);
REVOKE ALL ON verify_usage.direct_payments, verify_usage.direct_demo FROM PUBLIC;
COMMIT;
