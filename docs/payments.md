# Taking dues by bank payment (ACH)

**Test mode only.** In the demo, owners can connect a pretend bank account, pay, and turn on autopay through Stripe's test mode. No real money moves. Fixlog refuses keys that could move any, and test payments never run on your real database.

## Try it
1. Make a free account at https://dashboard.stripe.com and stay in test mode (Stripe may call it a sandbox). Under Settings > Payment methods, turn on ACH Direct Debit.
2. Copy the secret key that starts with `sk_test_` into `.env` by hand. Never commit it:

       STRIPE_SECRET_KEY=sk_test_...

3. Run `npm run demo` and open http://localhost:3001. Choose Try as owner, then My unit > Dues > Connect a bank account.
4. On Stripe's page pick its test bank, or type routing number `110000000` with one of the account numbers below. Stripe's page may ask you to confirm the account; it says how in test mode.
5. As a board member, Manage > Dues > **Skip to the next due date** bills the next month and collects from everyone on autopay.

| Test account number | What happens |
| --- | --- |
| `000123456789` | The payment works |
| `000222222227` | Not enough money: owed again, and autopay stays on |
| `000111111113` | Account closed: owed again, and autopay stops |
| `000555555559` | Paid, then the bank takes it back |

The demo forgets everything when it restarts.

## The rule that matters most
**Fixlog never receives or stores an account or routing number.** Owners type those into the payment service's own form. Fixlog keeps the service's reference for the account, the bank's name and the last four digits. If Fixlog were ever broken into, there would be no bank details to steal.

## How a payment works
1. The owner chooses Pay or Autopay. The service's form collects the bank details, confirms the account, and shows the authorization they agree to. They get a copy.
2. Autopay collects that month's dues on the due day. It never takes more than is owed, and never other charges. It starts with the next due day, never the day it is turned on.
3. The unit shows **payment on the way**. A bank payment takes days and can still fail, so it does not count as paid yet.
4. Fixlog asks the service for the result. Only when the bank has finished is a payment added to the ledger.
5. Fixlog keeps checking paid ones for 100 days. If the bank takes one back, an entry undoes it and autopay stops.

## What it has to get right
- **Never charge twice.** Each payment has one fixed id that is sent with every retry.
- **Money goes straight to the association's own bank account.** It never passes through Fixlog, or anyone else's account.
- **Owners stay in control.** They can see, change and stop autopay at any time. The board can't start it for them or see bank details.
- **Returns.** An owner can dispute a payment with their bank, generally for up to 60 days. After a payment is reported as unauthorized, autopay stops until they agree again.
- **A daily check** compares the service's records with the ledger and reports any difference.
- **Bank details can't be changed by a phone call or email.** That is how most payment fraud starts.

## Which service
Stripe's published US prices, as found by web search on 30 December 2026. Confirm before signing up.

| | Stripe |
| --- | --- |
| Each bank payment | 0.8%, at most $5 |
| Failed payment | $4 |
| Disputed payment | $15 |
| Instant account check | $1.50 |

For $300 in dues that is $2.40 a month. **Ask the association's own bank too.** Many offer ACH collection to business customers, and it can cost less for each payment. Paying by check, or by the bill pay in an owner's own bank, stays free.

LEGAL, for a Texas attorney before any real payment: the authorization wording, how much notice owners get before a payment, who may pay the processing cost, late fees, and the order payments are applied in.

## Before it can go live
- An email to the owner before each autopay payment, and when one fails or is returned. Not built yet
- A daily report that compares Stripe's records with the ledger. Not built yet
- A Stripe account for each community. One key now serves the whole server
- A first run against Stripe itself: so far it has been checked with Stripe's own mock server and library
- An account with the payment service in the association's name, opened by a board member who is allowed to
- Fixlog at a public https address, with backups that someone has practiced restoring
- A second board member who reviews the money each month
- At least a month of small, real payments from a few volunteers
