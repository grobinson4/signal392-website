# Shipping Signal392 Verify 0.4

## Live subscriptions in 0.4.3

Use the [Verify dashboard](https://grobinson4.github.io/signal392-website/verify/dashboard/) to generate a license before checkout. Save it in a password manager. A SHA-256 hash connects the payment to the license. Never share the checkout URL or publish a raw Stripe link. A direct payment without this binding requires manual support.

Verify Pro costs $29 USD per month and renews automatically. Use Manage billing and cancellation to update payment details, access invoices or cancel at period end. Contact gary@signal392.com for assistance. The offline viewer has no billing controls.

Open dashboard/offline.html directly for a self-contained report viewer or serve the repository and open /verify/dashboard/ for subscription controls. Import up to 20 distinct Verify reconciliation JSONL reports totaling 20 MiB. The dashboard extracts counts, field names and shortened tokens in tab memory. It does not upload reports. Summary exports omit raw keys, values and filenames. Dashboard parsing checks internal consistency. It cannot prove provenance. Clear reports before sharing your screen.

## Check release integrity

Use an independently trusted copy of the verifier and pin the SHA-256 fingerprint of the Ed25519 public key in SPKI DER form. The pinned release fingerprint is:

```
276af61df806e671a04c9fc4c4c51f912a6803351e5588a2e18528ac78207832
```

From verify/ run:

```sh
node release.mjs verify 276af61df806e671a04c9fc4c4c51f912a6803351e5588a2e18528ac78207832
```

The 0.4.3 release key is provisioned in Supabase Vault. The retired 0.4.0 evaluation pin cannot verify this version. This authenticates a file set relative to that pin. It does not certify the legal identity of the publisher. The detached signature covers release/manifest.json, including the version and SHA-256 inventory of plugin/, dashboard/, billing and CI runtime files, offer and package manifests. Source files outside that inventory, the ZIP wrapper and installed node_modules fall outside its scope. Use an independently controlled checkout for verification before running downloaded code. A verifier or pin replaced alongside a compromised binary cannot protect the user.

For an independent OpenSSL check on Linux:

```sh
openssl pkey -pubin -in release/public.pem -outform DER | openssl dgst -sha256
openssl base64 -d -A -in release/manifest.sig -out /tmp/verify-manifest.sig
openssl pkeyutl -verify -pubin -inkey release/public.pem -rawin -in release/manifest.json -sigfile /tmp/verify-manifest.sig
```

Compare the fingerprint first, then check each inventory hash before installation. The repository uses a release-specific private signing operation in the Verify database. Only an authorized operator should submit the manifest bytes. Validate the result against the pinned key. Never copy a private key to the repository or runner. Production entitlement and sandbox entitlement keys are separate from the release key. The production entitlement key is reserved for a future live deployment.

## Subscription setup

The hosted service verifies Stripe live webhook signatures over the original request body and rejects events outside a five-minute tolerance. Duplicate events are ignored. A paid checkout on the configured payment link binds the license hash. An approved price and active subscription are also required. Production requires a paid checkout for the configured link. An immediate cancellation permanently revokes the subscription. Cancellation at period end leaves access until expiry. Use a fresh license for a later purchase.

The dashboard sends a random challenge and a bearer key to the service only when checking a subscription. Set SIGNAL392_VERIFY_LICENSE in the client process from a secret manager. Restart Claude Code after changing the environment. Never include the key in tool arguments or URLs.

The public endpoint checks licenses itself, without a Supabase user session. Webhooks authenticate with Stripe signatures. The private database schema is inaccessible to browser roles. The release, production entitlement, sandbox entitlement and webhook secrets are held in the dedicated Verify project. Do not copy the service to another project without provisioning its own keys and webhook.

The verify-live function uses stripe/live/index.ts, the verify_live schema and separate Vault secrets. The original verify function is for sandbox testing only. Deploy stripe/live/schema.sql once. The settings row binds the approved link. Monitor Stripe delivery failures and reconcile missing events with invoice history. A full refund or open or lost dispute blocks the affected payment. A won dispute restores eligibility subject to other checks.

For missing or lost keys, verify the customer's control of the billing email and confirm the invoice against Stripe before rebinding a new dashboard-generated SHA-256 hash to the correct subscription. Never authorize a reset from an invoice number alone. Do not ask for the secret key. Record the support action and verify the old key is denied. No automatic key recovery is provided.

## Pro features

```sh
node plugin/verify.cjs subscription
node plugin/verify.cjs stamp report.jsonl > receipt.json
node plugin/verify.cjs check-stamp report.jsonl receipt.json
```

The verify_suite MCP tool requests a nonce-bound, short-lived signed entitlement before reading files. The downloadable client can be modified by a user. The private signing service enforces subscription access to new signed digest receipts. Only a license key, random challenge and optional SHA-256 digest leave the client. The service never receives the report or determines whether its result is correct. A historical stamp proves the service signed the supplied digest at issuance. It does not authorize future Pro operations, certify a migration or authenticate a reviewer.

## CI and deployment gate

The GitHub workflow checks the signed inventory, reinstalls locked dependencies, rebuilds, checks the signature again, runs the offline tests and dependency audit, then uploads a verified runtime artifact. It neither publishes to a marketplace nor uses database administration credentials. Run npm run test:live in a separate disposable acceptance environment before a production release. See READINESS.md.

For an application deployment, pin the trusted verifier and configure VERIFY_RELEASE_PIN, SIGNAL392_VERIFY_POLICY, SIGNAL392_VERIFY_REPORTS and the driver and database variables from STREAMING.md on an isolated runner. Run node verify/ci.mjs before deployment. Permit deployment only on exit 0. Exit 1 means BLOCK, exit 2 means verification failed. All other failures must also prevent deployment. Only aggregate counts are written to stdout, GITHUB_OUTPUT and GITHUB_STEP_SUMMARY. Retain private reports separately. Never expose customer credentials or reports to untrusted pull requests.

## Provider references

- [Payment Link parameters](https://docs.stripe.com/payment-links/url-parameters)
- [Stripe subscription events](https://docs.stripe.com/billing/subscriptions/webhooks)
- [Webhook signature checks](https://docs.stripe.com/webhooks/signature)

## Verify 0.4.2 sandbox rollout

Enable invoice_payment.paid alongside invoice.paid, invoice.payment_failed, charge.refunded, the subscription lifecycle and paid checkout events. Apply stripe/042.sql after stripe/sandbox.sql and before deploying stripe/index.ts. For a project with existing grants, reconcile and backfill the current invoice, payment intent and full refund history before switching handlers. Missing mappings deny access.

The signed entitlement endpoint reads verify_private.current_grants. Subscription payment history alone cannot establish access. A full refund removes the matching payment from consideration, even if the invoice event arrives later. Partial refunds preserve access. A fresh paid period can qualify independently. The portal and CLI use the earlier of the cancellation date and the paid period end for these end-of-period cancellations.

CI runs test/stripe-edge.mjs against a disposable PostgreSQL 16 service. For local testing use a fresh loopback PostgreSQL instance with the credentials in the workflow and set VERIFY_BILLING_TEST_PORT to its port. The test creates temporary schemas and roles and refuses an existing Verify installation.
