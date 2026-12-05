CREATE TABLE accounts (id text PRIMARY KEY, stripe_customer text UNIQUE, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE subscriptions (stripe_id text PRIMARY KEY, account_id text NOT NULL REFERENCES accounts(id), price_id text NOT NULL, status text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE billing_events (id text PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE workspaces (id uuid PRIMARY KEY, owner_id text NOT NULL REFERENCES accounts(id), name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE workspace_versions (workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, version integer NOT NULL, model jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(workspace_id,version));
CREATE INDEX workspace_owner ON workspaces(owner_id);
