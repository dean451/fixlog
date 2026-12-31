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
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS proxy_months integer NOT NULL DEFAULT 11;                 -- how long a proxy lasts
-- What each community fills in about itself.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS created_by text;   -- null = the demo community
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS categories text;   -- request types as a JSON list; null = the usual ones
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS address text;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS emergency text;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS website text;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS about text;
-- Who runs which community, by email, so someone can be added before they first sign in.
CREATE TABLE IF NOT EXISTS org_board (org_id text NOT NULL, email text NOT NULL, PRIMARY KEY (org_id, email));
CREATE TABLE IF NOT EXISTS contacts (org_id text NOT NULL, ord integer NOT NULL, name text NOT NULL, role text, phone text, email text, PRIMARY KEY (org_id, ord));
CREATE TABLE IF NOT EXISTS announcements (id serial PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, body text NOT NULL, pinned boolean NOT NULL DEFAULT false, user_id text, removed boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS announcement_reads (user_id text NOT NULL, org_id text NOT NULL, last_id integer NOT NULL, PRIMARY KEY (user_id, org_id));
CREATE TABLE IF NOT EXISTS documents (id text PRIMARY KEY, org_id text NOT NULL, folder text NOT NULL, title text NOT NULL, filename text NOT NULL, mime text, size integer NOT NULL, sha256 text NOT NULL, board_only boolean NOT NULL DEFAULT false, user_id text, removed boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS calendar (id text PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz, place text, details text, removed boolean NOT NULL DEFAULT false);
-- role is no longer used: see org_board.
CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, email text NOT NULL, name text, role text NOT NULL DEFAULT 'owner');
CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users (email);
-- weight: ownership share in millionths of a percent (0.9615% = 961500). Only the ratio between units matters.
CREATE TABLE IF NOT EXISTS lots (id text PRIMARY KEY, org_id text NOT NULL, address text NOT NULL, weight integer NOT NULL DEFAULT 1, good_standing boolean NOT NULL DEFAULT true);
-- A unit can have several owners, and an owner can be listed by email before they first sign in.
CREATE TABLE IF NOT EXISTS lot_owners (lot_id text NOT NULL, email text NOT NULL, PRIMARY KEY (lot_id, email));
-- final: results as they stood when the meeting ended.
CREATE TABLE IF NOT EXISTS meetings (id text PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, status text NOT NULL DEFAULT 'scheduled', quorum_steps text NOT NULL, step integer NOT NULL DEFAULT 0, parent_id text, starts_at timestamptz, final text);
-- rule: what the item needs to pass (see gov.js). root_id: the same item at the original meeting, before any adjournment.
CREATE TABLE IF NOT EXISTS items (id text PRIMARY KEY, meeting_id text NOT NULL, title text NOT NULL, ord integer NOT NULL DEFAULT 0, rule text NOT NULL DEFAULT 'present', root_id text NOT NULL);
-- Elections are agenda items too. method: 'plurality' or 'ranked', fixed when the item is made. result: the count, saved when voting on it ends.
ALTER TABLE items ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'motion'; -- 'motion' or 'election'
ALTER TABLE items ADD COLUMN IF NOT EXISTS method text;
ALTER TABLE items ADD COLUMN IF NOT EXISTS seats integer;
ALTER TABLE items ADD COLUMN IF NOT EXISTS nominations_open boolean NOT NULL DEFAULT true;
ALTER TABLE items ADD COLUMN IF NOT EXISTS result text;
-- root_id is the election's, so candidates carry over an adjournment. status: 'proposed' (someone else named them), 'standing' or 'removed'.
CREATE TABLE IF NOT EXISTS candidates (id text PRIMARY KEY, root_id text NOT NULL, name text NOT NULL, statement text NOT NULL DEFAULT '', user_id text, added_by text NOT NULL, status text NOT NULL, reason text);
CREATE TABLE IF NOT EXISTS checkins (meeting_id text NOT NULL, lot_id text NOT NULL, method text NOT NULL, user_id text NOT NULL, attendee text, desk boolean NOT NULL DEFAULT false, PRIMARY KEY (meeting_id, lot_id)); -- desk: a board member checked them in; attendee is the name given
-- scope: 'full' (may vote) or 'quorum' (attendance only). doc: the text as signed; doc_hash is also in the audit log.
CREATE TABLE IF NOT EXISTS proxies (id text PRIMARY KEY, lot_id text NOT NULL, grantor_id text NOT NULL, proxy_email text NOT NULL, proxy_name text NOT NULL, meeting_id text NOT NULL, scope text NOT NULL, instructions text NOT NULL, signature text NOT NULL, signed_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, doc text NOT NULL, doc_hash text NOT NULL, source text NOT NULL DEFAULT 'online', revoked boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS votes (item_id text NOT NULL, lot_id text NOT NULL, choice text NOT NULL, cast_by text NOT NULL, via_proxy boolean NOT NULL DEFAULT false, source text NOT NULL DEFAULT 'online', PRIMARY KEY (item_id, lot_id)); -- choice: yes, no, abstain, or a JSON list of candidate ids. source: 'online' or 'desk' (a paper ballot typed in)
CREATE TABLE IF NOT EXISTS audit (id serial PRIMARY KEY, prev_hash text, hash text NOT NULL, type text NOT NULL, detail text);
-- mailing: where notices go, if not the unit. handover_at: when every earlier owner was replaced, so new owners don't see the old ones' violations.
ALTER TABLE lots ADD COLUMN IF NOT EXISTS mailing text;
ALTER TABLE lots ADD COLUMN IF NOT EXISTS handover_at timestamptz;
-- Household members and other contacts for a unit. Neighbors see only what is ticked to share.
CREATE TABLE IF NOT EXISTS people (id text PRIMARY KEY, lot_id text NOT NULL, name text NOT NULL, relation text, phone text, email text, share_name boolean NOT NULL DEFAULT false, share_phone boolean NOT NULL DEFAULT false, share_email boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS house_rules (id text PRIMARY KEY, org_id text NOT NULL, topic text NOT NULL, title text NOT NULL, body text NOT NULL, source text, removed boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS info_pages (id text PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, body text NOT NULL, removed boolean NOT NULL DEFAULT false);
-- kind: 'request', or 'violation' (opened by the board about lot_id; see homes.js). about_lot_id: the unit a rule report is about, for the board only.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'request';
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS about_lot_id text;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS rule_id text;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS rule_text text;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS report_id text; -- the report that led to a violation. Never shown to the owner: it names who reported it
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS outcome text;   -- violations: 'fixed' or 'withdrawn'
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS on_behalf boolean NOT NULL DEFAULT false; -- the board logged it for someone else, so it is not that board member's own
-- Everyone who gets paid, for all owners to see. amount_cents: null = not known yet, and shown that way.
-- paid_by: 'dues' (out of the community's budget) or 'owner' (people pay it on top of their dues). period: 'month', 'year', 'use' or 'once'.
CREATE TABLE IF NOT EXISTS costs (id text PRIMARY KEY, org_id text NOT NULL, payee text NOT NULL, purpose text NOT NULL, amount_cents integer, period text NOT NULL, paid_by text NOT NULL, on_sale boolean NOT NULL DEFAULT false, document_id text, ends_on text, notes text, removed boolean NOT NULL DEFAULT false);
-- Every version of a cost, so a price can't go up, or disappear, quietly.
CREATE TABLE IF NOT EXISTS cost_changes (id serial PRIMARY KEY, org_id text NOT NULL, cost_id text NOT NULL, change text NOT NULL, payee text NOT NULL, purpose text NOT NULL, amount_cents integer, period text NOT NULL, paid_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
-- Papers for selling a unit (see open.js). status: 'requested', 'ready' or 'cancelled'. doc: the certificate as issued; doc_hash is also in the audit log.
CREATE TABLE IF NOT EXISTS resales (id text PRIMARY KEY, org_id text NOT NULL, lot_id text NOT NULL, user_id text NOT NULL, note text, status text NOT NULL DEFAULT 'requested', created_at timestamptz NOT NULL, due_at timestamptz NOT NULL, issued_at timestamptz, doc text, doc_hash text);
-- The answers that are the same for every unit, kept from the last packet so the board only updates them.
CREATE TABLE IF NOT EXISTS resale_answers (org_id text PRIMARY KEY, answers text NOT NULL);
-- due_at is when a request needs an answer; fix_by is when it has to be finished, and it keeps running until the request is done.
-- fix_escalated_at: when that date was missed. done_at: when it was closed, which limits how long it can be reopened.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS fix_by timestamptz;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS fix_escalated_at timestamptz;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS done_at timestamptz;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS fix_days integer NOT NULL DEFAULT 14; -- days to finish a request, unless the board gives a reason to move its date
-- Email alerts waiting to be sent (see mail.js). Rows are deleted once sent. audience: 'board', or 'owner' for the person who filed the request.
CREATE TABLE IF NOT EXISTS mail_queue (id serial PRIMARY KEY, email text NOT NULL, org_id text NOT NULL, ticket_id text NOT NULL, audience text NOT NULL, line text NOT NULL, created_at timestamptz NOT NULL, tries integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL);
-- People who turned email alerts off.
CREATE TABLE IF NOT EXISTS mail_off (email text PRIMARY KEY);
-- Phone answering services that may file requests (see intake.js). key_hash: a fingerprint, since the key itself is shown once and not kept.
CREATE TABLE IF NOT EXISTS intake_keys (id text PRIMARY KEY, org_id text NOT NULL, name text NOT NULL, key_hash text NOT NULL, created_at timestamptz NOT NULL, last_used_at timestamptz, removed boolean NOT NULL DEFAULT false);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS intake_key text; -- which service took the call
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS urgent boolean NOT NULL DEFAULT false;
-- Dues (see dues.js). amounts: what each unit pays a month, as JSON {lot id: cents}, fixed when the board sets it. starts: 'YYYY-MM'.
-- rate: millionths of a dollar for each square foot, or cents: the total for 'share', or for each unit for 'same'.
ALTER TABLE lots ADD COLUMN IF NOT EXISTS sqft integer;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS dues_day integer NOT NULL DEFAULT 1;    -- day of the month dues are due
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS dues_grace integer NOT NULL DEFAULT 10; -- days after that before a unit counts as behind
CREATE TABLE IF NOT EXISTS dues_schedules (id serial PRIMARY KEY, org_id text NOT NULL, starts text NOT NULL, method text NOT NULL, rate integer, amounts text NOT NULL, user_id text, created_at timestamptz NOT NULL);
-- Only ever added to. amount_cents: above zero is owed, below zero was paid or credited. kind: 'dues', 'charge', 'payment', 'credit' or 'undo'. Dates are 'YYYY-MM-DD'.
CREATE TABLE IF NOT EXISTS ledger (id text PRIMARY KEY, org_id text NOT NULL, lot_id text NOT NULL, kind text NOT NULL, amount_cents integer NOT NULL, on_date text NOT NULL, due_on text NOT NULL, method text, reference text, note text, user_id text, created_at timestamptz NOT NULL, reverses text);
CREATE INDEX IF NOT EXISTS ledger_lot ON ledger (lot_id);
CREATE INDEX IF NOT EXISTS ledger_org ON ledger (org_id);
ALTER TABLE checkins ADD COLUMN IF NOT EXISTS remote boolean NOT NULL DEFAULT false; -- joined by phone or video
-- Bank payments (see pay.js), test mode only. No account or routing number is ever stored. customer, session, method and intent are Stripe's references.
CREATE TABLE IF NOT EXISTS pay_banks (user_id text NOT NULL, org_id text NOT NULL, customer text NOT NULL, session text, verify_url text, method text, bank_name text, last4 text, PRIMARY KEY (user_id, org_id));
CREATE TABLE IF NOT EXISTS autopay (lot_id text PRIMARY KEY, user_id text NOT NULL, from_month text NOT NULL, created_at timestamptz NOT NULL);
-- status: 'new' (written down, maybe not sent), 'processing', 'paid', 'failed' or 'returned'. key: sent to Stripe so a repeat can't pay twice. month: set for autopay.
CREATE TABLE IF NOT EXISTS payments (id text PRIMARY KEY, key text NOT NULL, org_id text NOT NULL, lot_id text NOT NULL, user_id text NOT NULL, amount_cents integer NOT NULL, status text NOT NULL, intent text, reason text, month text, refunded_cents integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL, done_at timestamptz, checked_at timestamptz);
-- Repairs (see repairs.js). A request can have several jobs over time: quotes to choose from, and more work if it is reopened.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS repair_limit_cents integer NOT NULL DEFAULT 0; -- one board member may approve up to this alone
CREATE TABLE IF NOT EXISTS contractors (id text PRIMARY KEY, org_id text NOT NULL, name text NOT NULL, trade text, phone text, email text, insured_until text, archived boolean NOT NULL DEFAULT false);
-- summary: the wording every owner sees. contractor: the name when the quote was added. fixed: whether the work solved it. Dates are 'YYYY-MM-DD'.
CREATE TABLE IF NOT EXISTS jobs (id text PRIMARY KEY, org_id text NOT NULL, ticket_id text NOT NULL, contractor_id text NOT NULL, contractor text NOT NULL, summary text NOT NULL, amount_cents integer NOT NULL, note text,
  created_by text NOT NULL, created_at timestamptz NOT NULL, approved_at timestamptz, emergency text, visit_on text, visit_window text, finished_on text, final_cents integer, over_reason text, fixed boolean, cancelled_at timestamptz);
CREATE INDEX IF NOT EXISTS jobs_ticket ON jobs (ticket_id);
CREATE INDEX IF NOT EXISTS jobs_org ON jobs (org_id);
CREATE TABLE IF NOT EXISTS job_approvals (job_id text NOT NULL, email text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (job_id, email));
-- Announcements by email. Everyone who has signed in and belongs to the community is on the list, unless they turned it off here.
CREATE TABLE IF NOT EXISTS news_off (email text PRIMARY KEY);
ALTER TABLE mail_queue ADD COLUMN IF NOT EXISTS announcement_id integer; -- set for an announcement, and then ticket_id is ''
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS emailed_to integer; -- how many people it was emailed to
-- Who lives in each unit (see occupancy.js). occupancy: 'owner', 'rented', 'other' (someone else, not renting), 'empty', or null: nobody has said.
ALTER TABLE lots ADD COLUMN IF NOT EXISTS occupancy text;
ALTER TABLE lots ADD COLUMN IF NOT EXISTS occupancy_at timestamptz; -- when that was said
-- People who live in a unit they don't own. Their email is what lets them sign in. starts, ends: the lease, 'YYYY-MM-DD'.
CREATE TABLE IF NOT EXISTS occupants (id text PRIMARY KEY, lot_id text NOT NULL, name text NOT NULL, email text, phone text, starts text, ends text, created_at timestamptz NOT NULL, removed_at timestamptz);
CREATE INDEX IF NOT EXISTS occupants_lot ON occupants (lot_id);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS from_resident text; -- 'Renter' or 'Resident' when filed by someone who lives there and owns nothing
-- Asking contractors for a price (see bids.js). token: the private link, which is all a contractor needs. scope, place: the board's own words. photos: ids of the pictures the board chose to share.
CREATE TABLE IF NOT EXISTS bids (id text PRIMARY KEY, org_id text NOT NULL, ticket_id text NOT NULL, contractor_id text NOT NULL, contractor text NOT NULL, token text NOT NULL UNIQUE, scope text NOT NULL, place text, photos text NOT NULL, due_on text NOT NULL,
  created_at timestamptz NOT NULL, opened_at timestamptz, declined_at timestamptz, decline_reason text, cancelled_at timestamptz, job_id text);
CREATE INDEX IF NOT EXISTS bids_ticket ON bids (ticket_id);
-- Known problems and large projects (see problems.js). Everything here is the board's wording. project: a problem big enough to need a plan. closed_at: fixed.
CREATE TABLE IF NOT EXISTS problems (id text PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, body text, place text, project boolean NOT NULL DEFAULT false, budget_cents bigint, paid_from text, target_on text,
  created_by text NOT NULL, created_at timestamptz NOT NULL, closed_at timestamptz);
CREATE INDEX IF NOT EXISTS problems_org ON problems (org_id);
CREATE TABLE IF NOT EXISTS problem_people (problem_id text NOT NULL, email text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (problem_id, email)); -- "I have this too"
CREATE TABLE IF NOT EXISTS problem_steps (id text PRIMARY KEY, problem_id text NOT NULL, pos integer NOT NULL, title text NOT NULL, due_on text, done_on text);
CREATE TABLE IF NOT EXISTS problem_updates (id text PRIMARY KEY, problem_id text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS problem_id text; -- the known problem this request is part of
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS created_by_board boolean NOT NULL DEFAULT false; -- work the board planned, which nobody reported
