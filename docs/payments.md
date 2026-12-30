# Taking dues by bank payment (ACH)

**Not built yet.** Today Fixlog works out dues, keeps each unit's balance and shows who is behind. The board records payments by hand. This is the plan for collecting them automatically.

## The rule that matters most
**Fixlog never receives or stores an account or routing number.** Owners type those into the payment service's own form. Fixlog keeps the service's reference for the account, the bank's name and the last four digits. If Fixlog were ever broken into, there would be no bank details to steal.

## How a payment will work
1. The owner chooses Pay or Autopay. The service's form collects the bank details, confirms the account, and shows the authorization they agree to. They get a copy.
2. For autopay, Fixlog emails the amount and date ahead of each payment, then asks the service to collect the balance.
3. The unit shows **payment on the way**. A bank payment takes days and can still fail, so it does not count as paid yet.
4. The service tells Fixlog the result in a signed message. Only then is a payment added to the ledger.
5. If the bank returns it later, Fixlog adds an entry that undoes it, and tells the owner and the board.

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
- An account with the payment service in the association's name, opened by a board member who is allowed to
- Fixlog at a public https address, with backups that someone has practiced restoring
- A second board member who reviews the money each month
- At least a month of small, real payments from a few volunteers
