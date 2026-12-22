CREATE TABLE IF NOT EXISTS orgs (
  id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL,            -- 'hoa' | 'trades'
  sla_hours integer NOT NULL DEFAULT 48
);
CREATE TABLE IF NOT EXISTS tickets (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  title text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'submitted',
  owner text,
  requester_name text,
  requester_contact text,
  channel text NOT NULL DEFAULT 'web',
  created_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  escalated_at timestamptz
);
CREATE TABLE IF NOT EXISTS attachments (
  id text PRIMARY KEY,
  ticket_id text NOT NULL,
  filename text NOT NULL,
  mime text,
  size integer NOT NULL,
  sha256 text NOT NULL,
  path text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS events (
  id serial PRIMARY KEY,
  ticket_id text NOT NULL,
  type text NOT NULL,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, email text NOT NULL, name text, role text NOT NULL DEFAULT 'owner');
CREATE TABLE IF NOT EXISTS lots (id text PRIMARY KEY, org_id text NOT NULL, address text NOT NULL, weight integer NOT NULL DEFAULT 1, owner_user_id text);
CREATE TABLE IF NOT EXISTS meetings (id text PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, status text NOT NULL DEFAULT 'scheduled', quorum_steps text NOT NULL, step integer NOT NULL DEFAULT 0, parent_id text);
CREATE TABLE IF NOT EXISTS items (id text PRIMARY KEY, meeting_id text NOT NULL, title text NOT NULL);
CREATE TABLE IF NOT EXISTS checkins (meeting_id text NOT NULL, lot_id text NOT NULL, method text NOT NULL, user_id text NOT NULL, PRIMARY KEY (meeting_id, lot_id));
CREATE TABLE IF NOT EXISTS proxies (id text PRIMARY KEY, lot_id text NOT NULL, grantor_id text NOT NULL, proxy_email text NOT NULL, meeting_id text, revoked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS votes (item_id text NOT NULL, lot_id text NOT NULL, choice text NOT NULL, cast_by text NOT NULL, via_proxy boolean NOT NULL DEFAULT false, PRIMARY KEY (item_id, lot_id));
CREATE TABLE IF NOT EXISTS audit (id serial PRIMARY KEY, prev_hash text, hash text NOT NULL, type text NOT NULL, detail text);
