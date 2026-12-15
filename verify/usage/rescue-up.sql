-- Private sandbox service. Apply after direct-up.sql.
BEGIN;
CREATE TABLE verify_usage.direct_attempts (
 account uuid NOT NULL, operation uuid NOT NULL, proof text UNIQUE NOT NULL CHECK(proof ~ '^[a-f0-9]{64}$'),
 payment text UNIQUE CHECK(payment ~ '^pi_[A-Za-z0-9]+$'),
 deadline timestamptz NOT NULL,
 PRIMARY KEY(account,operation),
 FOREIGN KEY(account,operation) REFERENCES verify_usage.operations
);
CREATE TABLE verify_usage.direct_refunds (
 account uuid NOT NULL, operation uuid NOT NULL, payment text UNIQUE NOT NULL,
 requested timestamptz NOT NULL DEFAULT clock_timestamp(),
 refund text UNIQUE CHECK(refund ~ '^re_[A-Za-z0-9]+$'),
 status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','pending','succeeded','review')),
 PRIMARY KEY(account,operation),
 FOREIGN KEY(account,operation) REFERENCES verify_usage.direct_payments
);
CREATE TABLE verify_usage.direct_notices (
 account uuid NOT NULL, operation uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('refund_requested','refund_review','refunded','failed','disputed')),
 created timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(account,operation,kind),
 FOREIGN KEY(account,operation) REFERENCES verify_usage.direct_attempts
);
CREATE TABLE verify_usage.direct_disputes (
 account uuid NOT NULL, operation uuid NOT NULL, payment text NOT NULL UNIQUE,
 observed timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(account,operation),
 FOREIGN KEY(account,operation) REFERENCES verify_usage.direct_attempts
);
CREATE TABLE verify_usage.m6_demo (
 singleton boolean PRIMARY KEY CHECK(singleton), account uuid NOT NULL, agent uuid NOT NULL,
 deliver uuid NOT NULL, refund uuid NOT NULL, public_key text,
 FOREIGN KEY(account,agent) REFERENCES verify_usage.agents(account,id)
);
REVOKE ALL ON verify_usage.direct_attempts,verify_usage.direct_refunds,verify_usage.direct_notices,
 verify_usage.direct_disputes,verify_usage.m6_demo FROM PUBLIC;
-- Issuance and the recovery decision both lock the operation before changing state.
CREATE FUNCTION verify_usage.guard_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.route='direct' AND NEW.state='issued' AND (
   EXISTS(SELECT FROM verify_usage.direct_refunds WHERE account=NEW.account AND operation=NEW.operation)
   OR EXISTS(SELECT FROM verify_usage.direct_disputes WHERE account=NEW.account AND operation=NEW.operation)
   OR EXISTS(SELECT FROM verify_usage.direct_attempts WHERE account=NEW.account AND operation=NEW.operation
     AND deadline<=clock_timestamp())) THEN RAISE EXCEPTION 'DELIVERY_BLOCKED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_delivery BEFORE UPDATE OF state ON verify_usage.operations
 FOR EACH ROW EXECUTE FUNCTION verify_usage.guard_delivery();
REVOKE ALL ON FUNCTION verify_usage.guard_delivery() FROM PUBLIC;
COMMIT;
