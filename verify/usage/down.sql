-- Destructive teardown only for a disposable database. No unrelated objects cascade.
BEGIN;
DROP TABLE verify_usage.transitions, verify_usage.operations, verify_usage.credentials,
  verify_usage.agents, verify_usage.accounts;
DROP FUNCTION verify_usage.record_change();
DROP SCHEMA verify_usage;
COMMIT;
