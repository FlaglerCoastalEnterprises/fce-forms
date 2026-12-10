# fce-forms

Backend for the Flagler Coastal Enterprises LLC website forms. A single
Cloudflare Worker (plain JavaScript, no build step) that receives the
"Request a quote" form from the company website, plus the public-site
forms on On The Record, PublicDocket and the /links page.

## POST /submit — the public-site forms (added Dec. 4, 2026)

One JSON endpoint for the three public properties. The body carries a
`type` field:

| type           | used by                                                     |
|----------------|-------------------------------------------------------------|
| `sponsor`      | OTR Partner form + PublicDocket sponsor inquiry (`site`)    |
| `request-area` | OTR "Request Your Area" (Coverage page)                     |
| `follow`       | OTR follow-by-email (building, topic, key date)             |
| `error-report` | "Report an error" on OTR and PublicDocket (`site`, `page`)  |
| `newsletter`   | /links email capture for later Substack batch import        |
| `suggestion-box` | OTR Suggestion Box tip/suggestion doors (`site`, `door`, `context`, `message`); corrections ride `error-report` |

Rules: POSTs are accepted only from the three properties' origins
(on-the-record, publicdocket, flagler-coastal-website — all
`.coastalenterprises386.workers.dev`); the `company_website` honeypot
silently drops bots; fields are validated and length-capped server-side.
Every valid submission is stored in the same KV namespace under a key
`<type>:<ISO timestamp>:<random suffix>` (same shape as quote keys).
The `newsletter` type only collects the address for the next Substack
batch import — it does not subscribe anyone, and the form's success
copy says so. No email is sent for /submit types; the `fce-forms-checker`
cron surfaces new submissions to Jetmir in the main chat.

## What it does

`POST /quote` accepts the quote form both ways:

- a plain no-JavaScript form post (`application/x-www-form-urlencoded` or
  multipart), answered with a branded thank-you page;
- a fetch/JSON post (the website's progressive-enhancement script),
  answered with JSON `{ "ok": true }`.

For every valid submission it:

1. **Stores the submission in KV** (binding `QUOTES`, key
   `quote:<ISO timestamp>:<random suffix>`) — this is the client registry.
   All form fields are kept, plus `received_at` and the visitor's
   user-agent. The KV write happens first, so a submission is never lost
   to an email problem.
2. **Emails a copy to coastalenterprises386@gmail.com** via MailChannels
   (`https://api.mailchannels.net/tx/v1/send`), from
   `forms@coastalenterprises386.workers.dev`, subject
   "New quote request — \<business name\>", with the submitter set as
   Reply-To. The outcome of the send is written back into the KV record
   as `email_status`.

Validation: name, business name, and email are required; the email must
look complete. A hidden honeypot field (`company_website`) silently
drops bot submissions while returning a normal success response. Bodies
over 32 KB are rejected.

## One-time deploy

Prerequisite: a Cloudflare login/token that can manage Workers and KV
(the analytics token used for Web Analytics reporting is read-only and
cannot deploy).

```sh
cd fce-forms
npx wrangler login            # or set CLOUDFLARE_API_TOKEN
npx wrangler kv namespace create QUOTES
# paste the returned namespace id into wrangler.toml (replaces
# REPLACE_WITH_KV_NAMESPACE_ID)
npx wrangler deploy
```

Expected endpoint after deploy (confirm the account's workers.dev
subdomain at deploy time — the account's other properties use
`coastalenterprises386.workers.dev`):

```
https://fce-forms.coastalenterprises386.workers.dev/quote
```

The website's `quote.html` already posts to that URL; if the deployed
URL differs, update the form's `action`/`data-endpoint` to match.

## Test after deploy

```sh
curl -X POST https://fce-forms.coastalenterprises386.workers.dev/quote \
  -H 'Accept: application/json' \
  -F 'name=Test Person' \
  -F 'business_name=Test Business' \
  -F 'email=test@example.com' \
  -F 'reply_method=email'
# expect: {"ok":true}
npx wrangler kv key list --binding QUOTES   # a quote:... key should exist
```

And check the company inbox for the "New quote request — Test Business"
email.

## Known caveat — MailChannels deliverability

MailChannels' free Workers sending route has, since 2024, required the
sending domain to be onboarded with SPF/DKIM DNS records. A
`workers.dev` sender cannot carry those records, so the notification
email may be refused or land in spam until either (a) a real domain on
the account is used as the sender with the MailChannels DNS records
added, or (b) another sender (e.g. Resend, or Cloudflare Email Routing
with a verified destination) replaces the MailChannels call in
`worker.js`. The KV registry is unaffected either way — every
submission is stored, and each record's `email_status` says whether its
email went out. Check `email_status` on the first real submissions.

## Files

- `worker.js` — the whole Worker.
- `wrangler.toml` — name `fce-forms`, KV binding `QUOTES`.
