# Signal392 Frequency rollout

Frequency lives under /frequency/ on the existing Signal392 site. Kit continues to serve the public newsletter.

## Connect the backend

1. Create or select a Supabase project. Apply schema.sql in its SQL editor.
2. Enable email authentication. Configure both the sign-up confirmation and magic-link email templates to show the one-time code using `{{ .Token }}`. Configure a production SMTP sender and review rate limits. Keep email sign-ups enabled so applicants can verify their address and view their own status.
3. Add the project URL and publishable key to config.mjs. Keep server credentials and private editorial material out of the repository.
4. Sign in with the operator email and run the following in the Supabase SQL editor after verifying the account:

```sql
insert into public.frequency_admins (user_id)
select id from auth.users
where lower(email) = 'gary@signal392.com' and email_confirmed_at is not null
on conflict do nothing;
```

## Run the network

- Open the hub with the operator account to review applicants. Approve, waitlist, or revoke from the review panel. Approval lets the applicant activate with a verified email. Send invitation opens a prefilled draft in the operator’s email client.
- Add the private issue to frequency_issues in Supabase. The homepage and Field Notes preview use the slug `what-row-counts-miss`. Leave published_at empty during prep, then set it to the release time. Sections accept heading, text, steps, chart and caption. Charts accept rows with label and numeric value and render signed USD values alongside magnitude bars.
- Publish moderated working cases by setting published to true after review. Add and publish roundtables in frequency_roundtables. Put details intended for approved members in the private database.
- Assess abuse controls for the public application endpoint before launch. The form uses a honeypot and the backend validates and deduplicates requests by normalized email.

## Verify before merging

- Submit a request, then resubmit with different email capitalization. Confirm one pending row and verify no private objects are visible with a signed-out request or with a verified pending account.
- Approve the applicant as an operator. Open the invitation in a clean browser, verify the same email using a code, then confirm the issue, working cases and roundtables appear. Confirm a different verified address cannot use that approval.
- Open the private issue deep link signed out, sign in, and confirm it returns to the same issue. Check invalid and expired codes, sign-out, and returning member access.
- Confirm a regular member cannot read applicant records or approve another user. Revoke a member and verify their existing session can no longer fetch private records. Confirm unreleased issues and unpublished roundtables are excluded and case drafts are only visible to their authors.
- Verify the public Field Notes preview and Kit signup still work.
