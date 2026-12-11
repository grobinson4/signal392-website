# Signal392 Frequency rollout

Frequency lives under /frequency/ on the existing Signal392 site. Kit continues to serve the public newsletter.

## Connect the backend

1. Create or select a Supabase project. Apply schema.sql and then publishing.sql in its SQL editor (once per new project).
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
- The public catalog reads only released rows from `public.frequency_previews`. Full editions remain in `public.frequency_issues` behind active-member RLS. The homepage links to the catalog; no per-issue GitHub changes are required.
- Authorized automation must use the publication transaction described below, not direct table mutations.
- Publish moderated working cases by setting published to true after review. Add and publish roundtables in frequency_roundtables. Put details intended for approved members in the private database.
- Assess abuse controls for the public application endpoint before launch. The form uses a honeypot and the backend validates and deduplicates requests by normalized email.

## Verify before merging

- Submit a request, then resubmit with different email capitalization. Confirm one pending row and verify no private objects are visible with a signed-out request or with a verified pending account.
- Approve the applicant as an operator. Open the invitation in a clean browser, verify the same email using a code, then confirm the issue, working cases and roundtables appear. Confirm a different verified address cannot use that approval.
- Open the private issue deep link signed out, sign in, and confirm it returns to the same issue. Check invalid and expired codes, sign-out, and returning member access.
- Confirm a regular member cannot read applicant records or approve another user. Revoke a member and verify their existing session can no longer fetch private records. Confirm unreleased issues and unpublished roundtables are excluded and case drafts are only visible to their authors.
- Verify the public Field Notes preview and Kit signup still work.

## Research publishing contract

The daily research automation publishes a daily Field Note, a weekly Thursday edition, or a monthly or quarterly synthesis after its editorial gate passes. The existing privileged Supabase connector must explicitly assume `frequency_publisher` for the transaction. This role has no login, private article reads, membership access or direct table writes. The function is in a non-exposed schema, owned by a separate restricted insert-only role. No browser credentials are required.

```sql
begin;
set local role frequency_publisher;
select frequency_editorial.publish_issue(
  'daily-YYYY-MM-DD', -- unique calendar run key, use the actual scheduled date
  'unique-issue-slug', 'Title', 'Subtitle', 'Category',
  'Public preview (180–450 words)',
  '[{"heading":"Abstract","text":"Full private article section"}]'::jsonb,
  95, '["https://source.example/a","https://source.example/b","https://source.example/c"]'::jsonb, true
);
commit;
```

Use `daily-YYYY-MM-DD` for daily notes, `weekly-YYYY-MM-DD` for Thursday editions, and distinct `monthly-YYYY-MM-DD` or `quarterly-YYYY-MM-DD` keys for syntheses. A Thursday edition can serve as that day's Field Note. The example is a signature illustration only; replace placeholders, supply at least three substantive sections and real, verified sources. The database enforces structural checks and minimum editorial score, not factual accuracy. One transaction inserts the private edition, public preview and audit receipt, with no overwrite on duplicate slug or run key. Query `frequency_editorial.publication_receipts` under the publisher role to check prior releases. A failed transaction must never be retried as a different slug to bypass deduplication.

Supported section fields: heading, text (blank-line-delimited paragraphs), steps (array of strings), diagram (array of stage labels), caption, chart (label/value rows), unit (e.g. USD or hours), sources (array of title/url/date objects). Rendered text is escaped and source links allow HTTP(S) only. Publish only independent research; never put private text or credentials in GitHub or previews.

The restricted role is a scoped execution path, not a separate authenticated credential: the connected administrative session can still reset its role. For independently authenticated least privilege, provision a separate runtime/credential using an approved secret store and grant it only membership in frequency_publisher. Do not place credentials in this repository.
