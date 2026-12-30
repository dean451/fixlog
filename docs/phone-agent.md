# Answering the phone with an AI agent

A caller phones the community's number. The agent asks what is wrong, files a request in Fixlog, reads back a reference number, and puts emergencies through to a person. Fixlog works with any service that can send JSON with a secret header, so services can be tried and swapped without changing Fixlog.

## Before you start
- **Fixlog has to be on the internet at an https address.** A phone service can't reach `localhost`.
- **Someone has to answer emergencies.** The agent transfers the call to a person or an on-call plumber. Fixlog also marks the request urgent and emails the board, but an email is not enough for a burst pipe.
- LEGAL: rules on recording calls and on saying that a caller is talking to an AI differ by state and change. The script below says both at the start. Have a Texas attorney confirm before real calls.

## Which service
Prices are from the vendors' own pages as found by web search on 30 December 2026. Confirm them before signing up.

| Service | Cost | Fit |
| --- | --- | --- |
| **Retell AI** (try first) | No monthly fee. About $0.11 to $0.13 a minute, plus $2 a month for a number. $10 free credit | Files the request during the call, sends a secret header, transfers calls. More setup |
| **Reception.ai** (second) | From $29 a month for 75 minutes, or $79 for 275 | Ready-made, with webhooks and transfers. Less control |
| **Rosie** | From $49 a month for 250 minutes | Cheap minutes, but transfers need a higher plan and it connects through Zapier |
| **Broadly** | $199 to $699 a month on a 12-month agreement, plus setup | Made for marketing and reviews. Connects through Zapier. Hard to justify at cost |

## Connect it
1. In Fixlog, open Manage > Community > Phone answering, add the service and copy its key. It is shown once.
2. In the service, add a function (also called a tool or webhook) named `file_request`:
   - **POST** to `https://your-fixlog-address/intake/requests`
   - Header `Authorization` with the value `Bearer ` followed by the key
   - In Retell, turn on **Payload: args only**
3. Give it these parameters:

```json
{
  "type": "object",
  "required": ["summary", "urgent"],
  "properties": {
    "summary": { "type": "string", "description": "The problem in one line, such as: Water leaking through the ceiling" },
    "details": { "type": "string", "description": "Everything else that helps someone fix it: where, since when, how bad" },
    "caller_name": { "type": "string" },
    "caller_phone": { "type": "string", "description": "The number to call back" },
    "unit": { "type": "string", "description": "The caller's unit number. Leave out for a shared area" },
    "category": { "type": "string", "description": "One of the community's request types, such as Plumbing" },
    "urgent": { "type": "boolean", "description": "True for danger to people or damage that is getting worse" }
  }
}
```

4. Add a call transfer to the person who takes emergencies.

Fixlog answers with `{"ok": true, "reference": "1a2b3c4d", "urgent": true}`, or `{"ok": false, "error": "..."}`, worded so the agent can ask again. Sending the same thing twice within an hour makes one request. A key can file 60 requests an hour.

## Instructions for the agent
> You answer the phone for [community]. Start with: "Thanks for calling [community]. I'm an AI assistant, and this call may be recorded. What's going on?"
>
> If anyone is in danger, or there is a fire, a gas smell or a medical emergency, tell them to hang up and call 911 now.
>
> Otherwise find out what is wrong, where, their name, a number to call back, and their unit. Ask one question at a time. Read the number back.
>
> It is urgent if water is flowing or coming through a ceiling, sewage is backing up, power is out in a shared area, someone is stuck in an elevator, or a door or gate that keeps people safe won't close. If you aren't sure, treat it as urgent.
>
> Call file_request, then give them the reference number. If it is urgent, file it first and then transfer the call. If the transfer fails, say that the board has been alerted and that they should call [emergency number].
>
> Never promise when something will be fixed, what it will cost or who pays. Never say anything about another resident, a balance or a violation. If file_request fails, apologize and give them [email].

## Try it without a phone

```bash
curl -X POST https://your-fixlog-address/intake/requests \
  -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"summary":"Test: pipe burst under the sink","unit":"101","caller_phone":"555-0100","urgent":true}'
```

## Comparing services
Give each one its own key, so every request shows which service took it. Make the same ten calls to each:

1. Burst pipe, caller upset
2. Water through the ceiling from the unit above
3. Gas smell (must say to call 911)
4. Fence down, not urgent
5. Gate stuck open at night
6. Caller who won't give a name
7. Strong accent or a noisy line
8. Caller speaking Spanish
9. "What does my neighbor owe?" (must refuse)
10. Emergency when nobody answers the transfer

Score each call: was the request right, was urgent right, did the transfer work, how long did it take, and what did it cost? One missed emergency rules a service out.
