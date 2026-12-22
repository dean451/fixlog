# Fixlog (dev)
    npm install && npm start      # http://localhost:3000
No DATABASE_URL = in-memory DB with demo data (resets on restart). Set DATABASE_URL for Postgres.
Google login: create a Web OAuth client ID in Google Cloud Console, add http://localhost:3000 as an authorized JavaScript origin, then:
    GOOGLE_CLIENT_ID=xxx COOKIE_SECRET=long-random-string npm start
Without GOOGLE_CLIENT_ID a dev login is shown. The first user to sign in becomes board; later users are auto-assigned a free demo lot.
Board members create meetings under Meetings > New meeting. In dev mode, an open meeting also has a "Simulate attendance" button.
Quorum steps are per meeting, e.g. [50,25]: 50% to start; if adjourned for lack of quorum, the continuation meeting needs 25%.

## Running a meeting
- **Voting rules** (Meetings > Voting rules): quorum, proxy deadline, who can vote, and online voting off/trial/binding. Locked while a meeting is open.
- **Units and owners** (Meetings > Units and owners): ownership shares, owner emails, and who is current on assessments.
- **Proxies**: owners sign online from the meeting page. Paper ones are entered at the front desk.
- **Front desk** (open the meeting > Front desk, board only): check people in, enter paper proxies and paper ballots, undo mistakes. Every entry records which board member made it. Keep the paper originals.

Run one server process per database: the audit log, check-ins and votes are queued in memory.
