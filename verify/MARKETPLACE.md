# Shipping Signal392 Verify 0.4

## Evaluation release

The GitHub repository hosts a Claude Code marketplace and a static dashboard. This evaluation build has no checkout, store IDs, entitlement service or production signing credentials configured. Local checks remain available. Pro requests fail before reading snapshots or sending a license. Review the evaluation license before issuing commercial terms.

Open dashboard/offline.html directly for a self-contained report viewer or serve the repository and open /verify/dashboard/ for subscription controls. Import up to 20 distinct Verify reconciliation JSONL reports totaling 20 MiB. The dashboard extracts counts, field names and shortened tokens in tab memory. It does not upload reports. Summary exports omit raw keys, values and filenames. Dashboard parsing checks internal consistency. It cannot prove provenance. Clear reports before sharing your screen.

## Check release integrity

Use an independently trusted copy of the verifier and pin the SHA-256 fingerprint of the Ed25519 public key in SPKI DER form. The evaluation fingerprint is:

```
e4e99817fac01db37a8e3465be57ec8759087279080e9f03efcfc613d3f32871
```

From verify/ run:

```sh
node release.mjs verify e4e99817fac01db37a8e3465be57ec8759087279080e9f03efcfc613d3f32871
```

The evaluation signing key was generated in memory and discarded. This authenticates a file set relative to that pin. It does not certify the legal identity of the publisher. The detached signature covers release/manifest.json, including the version and SHA-256 inventory of plugin/, dashboard/, billing and CI runtime files, offer and package manifests. Source files outside that inventory, the ZIP wrapper and installed node_modules fall outside its scope. Use an independently controlled checkout for verification before running downloaded code. A verifier or pin replaced alongside a compromised binary cannot protect the user.

For an independent OpenSSL check on Linux:

```sh
openssl pkey -pubin -in release/public.pem -outform DER | openssl dgst -sha256
openssl base64 -d -A -in release/manifest.sig -out /tmp/verify-manifest.sig
openssl pkeyutl -verify -pubin -inkey release/public.pem -rawin -in release/manifest.json -sigfile /tmp/verify-manifest.sig
```

Compare the fingerprint first, then check each inventory hash before installation. For future versions, use a dedicated organization-controlled Ed25519 release key. Keep it outside the repository and separate from the billing key. Build on a protected runner, set VERIFY_RELEASE_KEY_FILE to the absolute path of the protected PEM, run npm run release:sign, and verify using the fingerprint issued by the release owner. Set VERIFY_RELEASE_PIN in protected repository variables and consumer environments before rollout. Preserve the trusted pin for previous versions during rollback.

## Subscription setup

1. Create a Lemon Squeezy recurring test variant with license key generation enabled and no required device activation. Configure customer portal features for payment updates, invoices and cancellation. Use the ordinary store billing URL that prompts for customer authentication. Never embed a customer-specific signed portal URL.
2. Provision a separate Ed25519 entitlement signing key. Set offer.json fields storeId, productId and variantId to positive numeric IDs. Keep testMode true. Set checkoutUrl to the hosted Lemon Squeezy checkout and portalUrl to the store billing link. Set serviceOrigin to a dedicated HTTPS origin without a trailing slash. Set publicKey to the entitlement SPKI PEM string, including escaped newlines. Add the service hostname to plugin/.claude-plugin/plugin.json under network.hosts.
3. Deploy billing.mjs and license.mjs with the matching public offer.json on a private Node 22.14+ service host. Set LEMONSQUEEZY_API_KEY, VERIFY_ENTITLEMENT_KEY_FILE and VERIFY_DASHBOARD_ORIGIN (the exact HTTPS origin without path). Run npm run billing or node billing.mjs. The process listens on loopback, PORT defaults to 8787. Expose POST and OPTIONS /v1/entitlement through a TLS reverse proxy with request limits, abuse controls, no caching and redacted logs. Never serve credentials through GitHub Pages. The public dashboard can run on the static site.
4. Run npm ci --ignore-scripts and npm run build, sign the updated release, then deploy matching versions. Set SIGNAL392_VERIFY_LICENSE through the customer's secret manager. Start Claude Code from that environment. Do not paste licenses into prompts, repository config, logs or CLI arguments.
5. Exercise a sandbox purchase, status check, batch, signed digest, scheduled cancellation, expiry and refund with the real provider. Confirm the store disables refunded keys. Switch testMode to false and rotate provider credentials and offers only after payment, terms, support and privacy review. Rebuild and re-sign.

The service checks license validity and looks up the subscription by order item on each operation. Store, product, variant, customer, order, order item and environment must agree. Access is allowed for active subscriptions through renewal, trials through trial end and cancellations through their paid end. Expired, paused, past-due, ambiguous and unavailable subscriptions fail closed. This design uses direct provider lookups instead of a local subscription database. Account management is hosted by the provider.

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

- [Validate license](https://docs.lemonsqueezy.com/api/license-api/validate-license-key)
- [Subscription filters](https://docs.lemonsqueezy.com/api/subscriptions/list-all-subscriptions)
- [Subscription lifecycle](https://docs.lemonsqueezy.com/api/subscriptions/the-subscription-object)
- [Hosted customer portal](https://docs.lemonsqueezy.com/help/online-store/customer-portal)
