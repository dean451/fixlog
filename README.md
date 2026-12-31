# Fixlog
**Fixlog helps Texas homeowners run their own association without paying a management company.**

Dues should fix fences, not pay for a call center that logs the problem and moves on. Fixlog provides the software at cost. Every request should have a person responsible, a deadline and a public record until it's fixed, and owners should see where every dollar goes.

What we hold to:
1. **Never add a cost for owners.** The software is provided at cost, and owners are never charged a fee to use it.
2. **A request stays open until the problem is fixed.** Answering it is not fixing it.
3. **Open about money and decisions, private about people.** A public record shows the problem and its status, never who reported it.
4. **Votes follow the community's own rules,** and changes to the record can be detected.
5. **No lock-in.** Everyone can download their own records at any time.
6. **Legal questions go to an attorney.** The code marks them `LEGAL` instead of guessing.

It can't replace a management company on its own yet:

| Works today | Still to build |
| --- | --- |
| Repairs: contractors, quotes, board approval, visits, and what each one cost | Paying contractors |
| Requests with reply and finish deadlines, email alerts, and a community-wide count of open and overdue ones | A named person responsible, a public list of problems and their status |
| Meetings, proxies, votes and elections | Minutes, and notices of meetings |
| Who lives in each unit, and sign-in for renters | |
| Documents, rules, violation records, resale packets | Bills, budgets and bank reconciliation |
| Dues by square footage, each unit's balance, and who is behind | Real bank payments and autopay (test mode works in the demo) |
| Who gets paid, and downloads of everything | Legal notices, reviewed by a Texas attorney |

Until those exist, an association still needs a bookkeeper and an attorney. The full plan is in [ROADMAP.md](ROADMAP.md).

## Try it
    npm install && npm start      # http://localhost:3000
That starts the demo. Every visitor gets a made-up community of their own, which nobody else can see and which is cleared after an hour without use. The first page plays one leak from start to finish, and the bar on every page switches between an owner, a renter, a board member and a contractor in one tap. Sample data is always marked as a demo: a strip on every page, a note on every form and message, and DEMO in the tab. It can't be turned off, it never emails anyone, and it never moves real money. `npm run demo` always starts it, on http://localhost:3001.

### A public demo

    NODE_ENV=production npm run demo

Run it behind https, on a host with at least 1 GB of memory. A hundred copies in use took about 500 MB, and `DEMO_COPIES` sets how many can be open at once (100 to begin with). When it is full, a copy that has been idle for ten minutes makes room. Photos can be up to 10 MB, only the visitor who added them can see them, and they are deleted with the copy. Nothing needs a database or a key. Don't put a real community's settings on that host.

A demo with test payments or Google sign-in switched on is shared by everyone who opens it, so keep those on your own computer.

## Update
    npm run update      # gets the latest code, installs what it needs, and restarts Fixlog

It stops the Fixlog already running from this folder, wherever its terminal is, and starts the new one in yours. If the download fails, the old one keeps running.

## Permanent database
With OrbStack or Docker Desktop open:

    npm run db          # once: creates the database and a private .env file, then npm start uses it
    npm run backup      # saves the database and uploaded files to backups/<date>
    npm run restore -- backups/<date>   # stop Fixlog first; it saves what is there now before replacing it
    npm run test:pg     # runs the tests on real Postgres, in a database of their own

Uploaded files live in uploads/. Backups hold personal details and stay on this computer unless you copy them, so keep a copy somewhere safe, along with .env.
A server with permanent data only answers on this computer, until NODE_ENV=production (which needs https in front: browsers won't keep the sign-in without it) or HOST says otherwise. Never put the test sign-in behind a tunnel: it lets anyone be anyone.

## Sign-in
Google sign-in: at https://console.cloud.google.com/auth/clients create a client of type Web application, and add both http://localhost and http://localhost:3000 as authorized JavaScript origins. Then:

    npm run google -- <client id>    # or: npm run google -- off

People are matched to units and the board by email, so they must use the Google account for the address on file. Turning it on or off signs everyone out.
Without GOOGLE_CLIENT_ID a dev login is shown, with buttons to try the demo as each kind of person. Otherwise the first user to sign in runs the demo community and later users get a free demo unit. That also holds with Google sign-in on, as long as there is no DATABASE_URL.

## Email alerts
Off until three lines are added to .env, by hand. The first holds a password, so never share or commit it:

    SMTP_URL=smtps://user:password@smtp.example.com
    MAIL_FROM=Fixlog <fixlog@example.com>
    SITE_URL=https://fixlog.example.com

Any mail service that offers SMTP works. For Gmail, make an app password at https://myaccount.google.com/apppasswords and use `smtps://you%40gmail.com:the-app-password@smtp.gmail.com`, without spaces, and with `%40` for the @ in your address. SITE_URL is where the links in an email go. `http://localhost:3000` only opens on your own computer, so set the real address before owners rely on it. Then:

    npm run email -- you@example.com   # sends one test, then restart Fixlog

- **Board members** hear about new, reopened and overdue requests, and new messages from owners.
- **The person who filed a request** hears when the board replies, schedules it, finishes it or moves its date.
- Several updates within a minute arrive as one email. Emails hold the title of the request and a link, not the messages. If sending fails, Fixlog keeps trying for three days.
- **Announcements:** the board can tick "Email everyone now" when posting one. Everyone is on the list from the first time they sign in, with nothing to ask for, and off it when they leave. Each person gets their own email, so addresses stay private. The board sees which owners haven't signed in yet.
- Only people who have signed in at least once get email. Anyone can turn alerts or announcements off, each on its own, with the Email alerts button on the home page.

Most mail accounts limit how many emails go out in a day. Check that yours covers everyone in the community.

Violations and meetings are never emailed: neither an alert nor an announcement is legal notice. The demo never emails anyone.

- **Owners** hear when the person living in their unit reports something about it.

## Who lives where
Every owner says who lives in their unit: an owner, someone who rents it, family or a guest, or nobody. Fixlog asks once, at sign-in, and never again unless the unit is sold. Changing it takes a minute under My unit. If it is rented, the owner lists who lives there, how to reach them and when the lease starts. When a lease on file runs out, the owner sees a reminder. Reporting a problem, paying dues, meetings and votes all work without an answer.

| | Board | Owner | Renter |
| --- | --- | --- | --- |
| Report problems and follow them | All requests | Their own, and what a renter reports about their unit | Their own |
| News, rules, calendar, contacts | Yes | Yes | Yes |
| Votes, dues, violations, costs, documents, resale packets | Yes | Yes | No |
| Which units are rented | Yes | Totals only | No |

An owner adds a renter by email, and that is what lets them sign in. Their access ends when the owner takes them off. A renter who has been given a proxy can use it at meetings.

Fixlog never asks for a lease, an application or a credit report. Whether your documents let you require an answer, and what Texas law lets you ask, are questions for your attorney: see the notes in `src/occupancy.js`.

## Phone calls
An AI phone agent or answering service can take calls and file them as requests. Add one under Manage > Community > Phone answering, then follow [docs/phone-agent.md](docs/phone-agent.md). Urgent requests go to the top, are overdue without a reply in an hour, and are marked URGENT in the board's email.

## Communities
One server holds any number of communities, fully separate from each other. Board members switch between **Owner** and **Board** at the top. In owner view the server gives them only what an ordinary owner gets.
Roles are per community, and nothing is specific to one association: voting rules, proxy length, request types, reply and finish times, contacts and units are all settings (Manage tab).
A real database starts empty. The first person to sign in sets up a community and becomes its board; after that, set OPEN_SIGNUP=1 to let others set up theirs.
Units, homes or lots are linked to owners by email (Manage > Units), and board members are listed by email (Manage > Community).

Board members create meetings under Meetings > New meeting. In dev mode, an open meeting also has a "Simulate attendance" button.
Quorum steps are per meeting, e.g. [50,25]: 50% to start; if adjourned for lack of quorum, the continuation meeting needs 25%.

## Requests
Every request has two deadlines, both set in Manage > Community:
- **Reply:** 48 hours unless changed. A reply from the board meets it.
- **Finish:** 14 days unless changed. It runs from the day the request is filed until it is done, and nothing else stops it.

The board can move a finish date, but has to say why, and the person who filed the request sees the old date, the new one and the reason. If something is marked done and isn't, they can reopen it for 30 days. It keeps its finish date, so closing a request early never buys time.
Every owner sees the same totals on the home page: how many requests are open and overdue, how long the oldest has waited, and how many had their finish date moved. They are counts by type only. Nothing shows who reported a problem, its title or its unit, and rule reports are counted with questions to the board.

When you update an existing database, open requests get a finish date counted from the day they were filed, so old ones show as overdue right away.

Someone who ticks "It can't wait" gets an answer due within an hour, and the request is marked urgent for the board, who can take the mark off. A question is never urgent.

## Repairs
A request about a problem can go all the way to a finished repair, on the request's own page:
1. **Quotes.** The board ticks which contractors to ask and says what the job is. Each one gets a private link, with no account: they see the job, send a price or say no, and can change their price until one is approved. The board can also type in a quote. Only the board sees quotes. A link shows the board's wording and the photos it ticked, never who reported the problem or anyone else's price. The board can withdraw a link. Contractors with an email address are emailed theirs once email is set up, and links open for them only once Fixlog is online.
2. **Approval.** More than half of the board approves one. Manage > Community can let one board member approve smaller amounts alone. It starts at $0. If a request is marked urgent, one person can approve at once, with a reason that goes on the record.
3. **Visit.** The board books a date and time, and the person who reported the problem is told.
4. **Finish.** The board enters what it cost and adds photos. If it cost more than was approved, they have to say why. If the visit didn't fix it, the cost is kept and the request stays open for another quote.

Requests > Repairs and costs shows every owner the approved work: what it is, the contractor, the visit, the cost, and why anything went over. It uses the board's own wording and never shows the request, its unit or who reported it. Requests > Contractors is the board's list, with a warning when a contractor's insurance has ended.

Which spending needs a vote at an open meeting is a question for the bylaws and an attorney. Fixlog counts approvals and doesn't decide whether they were enough.

## Known problems and large projects

The board can share a problem in its own words, from someone's request or from scratch. Everyone who lives there sees it, how many people have it, and the latest update, and can press "I have this too". While someone types a new report, Fixlog shows known problems that sound the same. The board can add other people's requests to a known problem, and marking it fixed closes them all.

A big problem can be a large project, with a budget, where the money comes from, steps and dates. Prices, approvals, visits and costs come from the requests that are part of it, and a project can have several contractors at work. Renters see the plan and the visits, not the costs. Nobody but the board sees who reported anything. People who only pressed "I have this too" are not emailed yet.

## Units, rules and violations
- **Your unit** (top corner): the household, a mailing address, and what neighbors may see. Everything is hidden from neighbors until someone ticks it, and co-owners with their own sign-in decide for themselves.
- **Rules and documents** (Community): the board writes short rules and information pages. One search covers those and document titles, but not the text inside files.
- **Violations** (Requests): the board opens one about a unit, and its owners can reply with photos. Owners never see the report behind it or who sent it, though the board does. When every owner of a unit is replaced, the new ones start without the old contacts and violations.
A violation here is a record and a conversation. It is not legal notice and issues no fines: have an attorney set the notice and hearing steps first.

## Dues
Set these up under Manage > Dues:
1. **Square footage:** paste a list of units and sizes.
2. **Monthly dues:** a price for each square foot, a total split by ownership share, the same for everyone, or a list of exact amounts. Fixlog shows the totals before anything is saved. LEGAL: your declaration decides which one is right, and how dues may be raised.
3. **What units already owe:** open the unit, then Dues, and add a charge with the date it was due.

- Dues are posted on the first of each month. A change starts with a month that hasn't been billed, and owners see it coming.
- The board records checks and other payments by hand. Payments cover the oldest charge first.
- A unit counts as behind 10 days after dues are due, unless changed. Owners see only their own balance, and only the board sees who is behind.
- Nothing in the ledger can be edited or deleted. A bounced check is undone with a second entry, and both stay.
- Being behind here does not change who can vote. The board still sets that under Manage > Units.

Fixlog can't collect real money yet. Bank payments and autopay work in the demo with a free Stripe test key: see [docs/payments.md](docs/payments.md).

## Costs down, records open
Fixlog exists to lower what owners pay. It has no fees for members, and nothing here should add one.
- **Who gets paid** (Community): every company the community pays and every fee owners pay on top of dues. Owners see each line, and each change or removal stays listed. Charts show where dues go, the largest payments and how prices changed over 12 months.
- **Selling a unit** (Requests): a free resale packet. The board answers the questions once, and later packets start from those answers. The questions follow Texas Property Code 82.157 for condominiums, so have an attorney check the first one.
- **Download my data** (My unit) and **Download everything** (Manage > Community): one click, as spreadsheets, JSON and original files. An export holds only what that person can already see, and never how a unit voted.

## Running a meeting
- **Voting rules** (Manage > Voting rules): quorum, proxy deadline, who can vote, and online voting off/trial/binding. Locked while a meeting is open.
- **Units and owners** (Manage > Units): add or rename units, ownership shares, owner emails, and who is current on assessments.
- **Calendar** (Meetings > Upcoming, and Community > Calendar): a month at a time, with the days of meetings filled in. The one under Community shows other events too. Tap a meeting to open it.
- **Voting** (Meetings > Voting): everything to vote on now, coming up, and decided.
- **Proxies** (Meetings > Proxies): owners sign online.
- **Sign-in sheet** (open the meeting > Sign-in sheet, board only): replaces the paper one at the door. The board signs in each unit as people arrive, and anyone joining by phone or video from the call. Tick several units to sign them in together. Owners can't sign themselves in. It counts units rather than heads, and says who came by proxy. Everyone votes on their own phone, and anyone without one votes on the board's device from here. Mistakes can be undone, and every entry records which board member made it. After the meeting the attendance record can be saved as a PDF. If an owner still brings a proxy on paper it can be entered here: whether the board may refuse one is a question for the bylaws, so keep the original.

Run one server process per database: the audit log, check-ins and votes are queued in memory.

## Elections
An agenda item can be an election, counted one of two ways, chosen when the meeting is created:
- **Most votes wins:** any number of seats, one vote per seat for each unit.
- **Ranked choice:** one seat, instant runoff.
Votes are weighed by ownership share. Owners nominate themselves or a neighbor (the board confirms neighbors agreed), and the ballot locks at the first vote. Results stay hidden, from the board too, until voting ends. Ties that affect the outcome are reported, never broken. Rankings work online, on proxies and on the board's device at the sign-in table. The counting is in src/election.js.
Votes are hidden in the app but stored, so these are not secret ballots. Have an attorney confirm the method and the ballot rules fit your bylaws before a binding election.
