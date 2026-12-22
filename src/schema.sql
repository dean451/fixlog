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
-- Added after the first release, so they are ALTERs: existing databases pick them up too.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS user_id text;   -- who filed it
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS lot_id text;    -- null = common area
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'Other';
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
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS user_id text;
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS internal boolean NOT NULL DEFAULT false; -- only the board sees it
-- client_id is chosen by the browser, so re-sending after a lost connection finds the first copy instead of adding another.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS client_id text;
CREATE TABLE IF NOT EXISTS messages (id serial PRIMARY KEY, ticket_id text NOT NULL, user_id text NOT NULL, body text NOT NULL, internal boolean NOT NULL DEFAULT false, client_id text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS ticket_reads (user_id text NOT NULL, ticket_id text NOT NULL, last_message_id integer NOT NULL, PRIMARY KEY (user_id, ticket_id));
CREATE TABLE IF NOT EXISTS events (
  id serial PRIMARY KEY,
  ticket_id text NOT NULL,
  type text NOT NULL,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Voting rules that differ between associations.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quorum_strict boolean NOT NULL DEFAULT false;        -- true: MORE than the percentage, false: at least
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS proxies_before_start boolean NOT NULL DEFAULT false; -- true: proxies are due before the meeting starts
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS require_current boolean NOT NULL DEFAULT false;      -- true: only units current on assessments may vote
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quorum_steps text NOT NULL DEFAULT '[50,25]';            -- starting point for new meetings
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS online_voting text NOT NULL DEFAULT 'trial';              -- 'off', 'trial' (not binding) or 'binding'
CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, email text NOT NULL, name text, role text NOT NULL DEFAULT 'owner');
-- weight: ownership share in millionths of a percent (0.9615% = 961500). Only the ratio between units matters.
CREATE TABLE IF NOT EXISTS lots (id text PRIMARY KEY, org_id text NOT NULL, address text NOT NULL, weight integer NOT NULL DEFAULT 1, good_standing boolean NOT NULL DEFAULT true);
-- A unit can have several owners, and an owner can be listed by email before they first sign in.
CREATE TABLE IF NOT EXISTS lot_owners (lot_id text NOT NULL, email text NOT NULL, PRIMARY KEY (lot_id, email));
-- final: results as they stood when the meeting ended.
CREATE TABLE IF NOT EXISTS meetings (id text PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, status text NOT NULL DEFAULT 'scheduled', quorum_steps text NOT NULL, step integer NOT NULL DEFAULT 0, parent_id text, starts_at timestamptz, final text);
-- rule: what the item needs to pass (see gov.js). root_id: the same item at the original meeting, before any adjournment.
CREATE TABLE IF NOT EXISTS items (id text PRIMARY KEY, meeting_id text NOT NULL, title text NOT NULL, ord integer NOT NULL DEFAULT 0, rule text NOT NULL DEFAULT 'present', root_id text NOT NULL);
CREATE TABLE IF NOT EXISTS checkins (meeting_id text NOT NULL, lot_id text NOT NULL, method text NOT NULL, user_id text NOT NULL, attendee text, desk boolean NOT NULL DEFAULT false, PRIMARY KEY (meeting_id, lot_id)); -- desk: a board member checked them in; attendee is the name given
-- scope: 'full' (may vote) or 'quorum' (attendance only). doc: the text as signed; doc_hash is also in the audit log.
CREATE TABLE IF NOT EXISTS proxies (id text PRIMARY KEY, lot_id text NOT NULL, grantor_id text NOT NULL, proxy_email text NOT NULL, proxy_name text NOT NULL, meeting_id text NOT NULL, scope text NOT NULL, instructions text NOT NULL, signature text NOT NULL, signed_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, doc text NOT NULL, doc_hash text NOT NULL, source text NOT NULL DEFAULT 'online', revoked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS votes (item_id text NOT NULL, lot_id text NOT NULL, choice text NOT NULL, cast_by text NOT NULL, via_proxy boolean NOT NULL DEFAULT false, source text NOT NULL DEFAULT 'online', PRIMARY KEY (item_id, lot_id)); -- source: 'online' or 'desk' (a paper ballot typed in)
CREATE TABLE IF NOT EXISTS audit (id serial PRIMARY KEY, prev_hash text, hash text NOT NULL, type text NOT NULL, detail text);
