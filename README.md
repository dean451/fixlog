# Fixlog (dev)
    npm install && npm start      # http://localhost:3000
No DATABASE_URL = in-memory DB with demo data (resets on restart). Set DATABASE_URL for Postgres.
Google login: create a Web OAuth client ID in Google Cloud Console, add http://localhost:3000 as an authorized JavaScript origin, then:
    GOOGLE_CLIENT_ID=xxx COOKIE_SECRET=long-random-string npm start
Without GOOGLE_CLIENT_ID a dev login is shown. The first user to sign in becomes board; later users are auto-assigned a free demo lot.
Quorum steps are per meeting, e.g. [50,25]: 50% to start; if adjourned for lack of quorum, the continuation meeting needs 25%.
