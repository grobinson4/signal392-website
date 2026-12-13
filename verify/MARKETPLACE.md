# Signal392 Verify | Marketplace launch

## Suggested listing

**Signal392 Verify — Reconcile local migration snapshots in Claude Code**

Find missing keys, duplicates and changed rows even when two exports have the same count. Compare CSV or flat JSON files, then replay an example cutover from the Signal392 Migration Lab. File checks and receipt replay work offline. The streaming tool can also reach operator-configured SQL Server and PostgreSQL hosts. Its local report omits raw keys and values by default. The optional Pro batch tool checks a license online before evaluating up to ten snapshot pairs locally.

## Release gates

1. Review the evaluation notice, commercial terms, support channel, refund policy, price and privacy disclosure. Confirm customer environments permit the tool and any license traffic. This repository is public. Keep proprietary additions and credentials outside it.
2. Choose the marketplace distribution route. The included Claude Code marketplace serves the plugin from verify/plugin. The public default branch must contain the marketplace manifest before the GitHub install command will work. A directory listing is a separate submission through the Claude developer portal. Local validation does not grant directory acceptance.
3. The proposed checkout is external. Create a Lemon Squeezy test product with license key generation enabled. Use an offer that permits validation without device activation. Set the numeric storeId, productId and variantId in offer.json to the test offer, rebuild and test with SIGNAL392_VERIFY_LICENSE supplied by the operator through the process environment. Do not place a key in a prompt, manifest or repository.
4. Validate a fresh purchase, an expired or revoked key, a wrong variant and a provider outage. Confirm with network monitoring that only the license key is submitted to the provider. Run a batch with both a MATCH and a BLOCK. No store credentials or actual purchaser are provisioned here. The test suite uses a simulated provider.
5. After commercial approval, use the live offer IDs and rebuild, validate, sign and publish the release. Link the approved checkout in the Lab and include key delivery and cancellation instructions. Publish a checksum and test a clean install. Roll back by releasing the preceding known-good bundle under a newer plugin version.
6. The Pro check is client-side and can be bypassed by someone editing their copy. Treat this as an evaluation of the purchase flow. Enforce valuable paid services in a private authenticated backend before relying on them for recurring revenue. A user can already compose the free checks into a batch.

## References

- [Claude Code marketplace publishing](https://code.claude.com/docs/en/plugin-marketplaces)
- [License validation API](https://docs.lemonsqueezy.com/api/license-api/validate-license-key)
