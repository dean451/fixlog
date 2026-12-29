# Fixlog (dev)
    npm install && npm start      # http://localhost:3000
That starts a demo that resets on every restart. `npm run demo` always starts it, on http://localhost:3001.

## Permanent database
With OrbStack or Docker Desktop open:

    npm run db          # once: creates the database and a private .env file, then npm start uses it
    npm run backup      # saves the database and uploaded files to backups/<date>
    npm run restore -- backups/<date>   # stop Fixlog first; it saves what is there now before replacing it
    npm run test:pg     # runs the tests on real Postgres, in a database of their own

Uploaded files live in uploads/. Backups hold personal details and stay on this computer unless you copy them, so keep a copy somewhere safe, along with .env.
A server with permanent data only answers on this computer, until NODE_ENV=production (which needs https in front) or HOST says otherwise. Never put the test sign-in behind a tunnel: it lets anyone be anyone.

## Sign-in
Google sign-in: at https://console.cloud.google.com/auth/clients create a client of type Web application, and add both http://localhost and http://localhost:3000 as authorized JavaScript origins. Then:

    npm run google -- <client id>    # or: npm run google -- off

People are matched to units and the board by email, so they must use the Google account for the address on file. Turning it on or off signs everyone out.
Without GOOGLE_CLIENT_ID a dev login is shown, with buttons to try the demo as a board member or an owner. Otherwise the first user to sign in runs the demo community and later users get a free demo unit. That also holds with Google sign-in on, as long as there is no DATABASE_URL.

## Communities
One server holds any number of communities, fully separate from each other. Board members switch between **Resident** and **Board** at the top. In resident view the server gives them only what an ordinary owner gets.
Roles are per community, and nothing is specific to one association: voting rules, proxy length, request types, reply time, contacts and units are all settings (Manage tab).
A real database starts empty. The first person to sign in sets up a community and becomes its board; after that, set OPEN_SIGNUP=1 to let others set up theirs.
Units, homes or lots are linked to owners by email (Manage > Units), and board members are listed by email (Manage > Community).

Board members create meetings under Meetings > New meeting. In dev mode, an open meeting also has a "Simulate attendance" button.
Quorum steps are per meeting, e.g. [50,25]: 50% to start; if adjourned for lack of quorum, the continuation meeting needs 25%.

## Units, rules and violations
- **Your unit** (top corner): the household, a mailing address, and what neighbors may see. Everything is hidden from neighbors until someone ticks it, and co-owners with their own sign-in decide for themselves.
- **Rules and documents** (Community): the board writes short rules and information pages. One search covers those and document titles, but not the text inside files.
- **Violations** (Requests): the board opens one about a unit, and its owners can reply with photos. Owners never see the report behind it or who sent it, though the board does. When every owner of a unit is replaced, the new ones start without the old contacts and violations.
A violation here is a record and a conversation. It is not legal notice and issues no fines: have an attorney set the notice and hearing steps first.

## Costs down, records open
Fixlog exists to lower what owners pay. It has no fees for members, and nothing here should add one.
- **Who gets paid** (Community): every company the community pays and every fee owners pay on top of dues. Owners see each line, and each change or removal stays listed.
- **Selling a unit** (Requests): a free resale packet. The board answers the questions once, and later packets start from those answers. The questions follow Texas Property Code 82.157 for condominiums, so have an attorney check the first one.
- **Download my data** (My unit) and **Download everything** (Manage > Community): one click, as spreadsheets, JSON and original files. An export holds only what that person can already see, and never how a unit voted.
- **Who opened your details** (My unit): which board members opened a unit's page, packet or an export. The owner emails in the unit list are not covered.

## Running a meeting
- **Voting rules** (Manage > Voting rules): quorum, proxy deadline, who can vote, and online voting off/trial/binding. Locked while a meeting is open.
- **Units and owners** (Manage > Units): ownership shares, owner emails, and who is current on assessments.
- **Voting** (Meetings > Voting): everything to vote on now, coming up, and decided.
- **Proxies** (Meetings > Proxies): owners sign online. Paper ones are entered at the front desk.
- **Front desk** (open the meeting > Front desk, board only): check people in, enter paper proxies and paper ballots, undo mistakes. Every entry records which board member made it. Keep the paper originals.

Run one server process per database: the audit log, check-ins and votes are queued in memory.

## Elections
An agenda item can be an election, counted one of two ways, chosen when the meeting is created:
- **Most votes wins:** any number of seats, one vote per seat for each unit.
- **Ranked choice:** one seat, instant runoff.
Votes are weighed by ownership share. Owners nominate themselves or a neighbor (the board confirms neighbors agreed), and the ballot locks at the first vote. Results stay hidden, from the board too, until voting ends. Ties that affect the outcome are reported, never broken. Rankings work online, on proxies and for paper ballots typed in at the front desk. The counting is in src/election.js.
Votes are hidden in the app but stored, so these are not secret ballots. Have an attorney confirm the method and the ballot rules fit your bylaws before a binding election.
