# Password-only account archive rollout

This is the web account policy implemented in source. It becomes operational only
when the reviewed Budget API, website and private admin integration are deployed.
The separate local-only SwiftUI edition is unchanged.

## Resulting behavior

- Sign-in, budget unlock and Excel export confirmation use the account password.
  The website has no separate four-digit passcode.
- Three consecutive incorrect password attempts across sign-in and unlock archive
  the account without a remaining-attempt warning. Successful password verification
  resets the shared counter. Existing rate limits remain in place.
- Archiving revokes sessions and unlock grants while preserving credentials,
  the wrapped encryption key and encrypted budget. The message is:
  **“Account locked pending administrator review for security purposes.”**
- **Simple Admin Console → Account review** lists opaque account references,
  timestamps, attempt counts and bounded assessment signals. “Suspected
  attack—review needed,” “Possible user error” and “Undetermined” are review aids,
  not a diagnosis. No username, password verifier, encryption key, raw address or
  financial record is returned to the admin console.
- **Reopen** requires an explicit review resolution and the current account
  version. The user must sign in again with the existing password. Reopening
  preserves the encrypted budget and does not restore old sessions, change the
  password or recover a forgotten one.

The optional push notification is generic and contains no account or financial
payload. It opens the console's review screen, which still requires administrator
sign-in. Notifications need explicit browser permission on each device. Delivery
can be delayed or unavailable; account protection does not depend on push.

## Rollout order

Use a planned release window and invented records for verification. Do not treat
successful GitHub checks or a static website deployment as proof that the Budget
Function App runs the new policy.

1. Finish **Cloud application checks** for the reviewed Budget commit and retain
   its immutable `api-build-COMMIT_SHA` release and checksum. Publish the console
   portal and managed API using its existing workflow; administrator enrollment
   must already be complete.
2. In your private Azure Cloud Shell, publish that Budget API release to the
   existing `budget-backend` deployment with
   [`infra/publish-github-build.sh`](infra/publish-github-build.sh). Use a new,
   immutable package blob name. The [backend instructions](infra/README.md#4-build-and-publish-api-code)
   explain the publisher; no second backend or infrastructure redeployment is
   needed to install code.
3. Verify `GET /api/security/policy` on the public Budget API returns HTTP 200
   with `policyVersion: 2`, `passwordUnlock: true` and `archiveOnFailures: true`.
   A closed maintenance gate or old API is a reason to stop and inspect, not to
   bypass the gate.
4. Run the console's private
   [`tools/setup-account-review.py --apply`](https://github.com/Christopher-key/Simple-Admin-Console/blob/main/ACCOUNT-REVIEW.md#configure-once-in-your-private-azure-cloud-shell).
   It checks the v2 policy before Azure writes, reuses existing app secrets,
   configures metadata-only communication and push keys, extends only the
   existing Budget runtime role for metadata queries, and adds metadata indexes.
   It does not read account documents, start/stop services or reopen accounts.
5. In **Budget-App → Actions → Azure Static Web Apps CI/CD → Run workflow**,
   rerun the website workflow after API publication and private setup. It builds
   and tests on push but holds upload until the public API confirms policy v2;
   the currently published website remains in place while readiness is missing.
   Confirm the deployment step actually ran, rather than relying only on a green
   run with upload held. Sign in to the admin console, open **Account review**,
   and enable notifications on
   each administrator browser. On iPhone/iPad use an installed Home Screen web
   app on a supported platform (iOS/iPadOS 16.4 or later).
6. Complete the disposable-account checks below before inviting users to rely
   on the new policy. Record running release identifiers and safe test outcomes;
   keep credentials and account records out of GitHub and chat.

The full [admin configuration and renewal guide](https://github.com/Christopher-key/Simple-Admin-Console/blob/main/ACCOUNT-REVIEW.md)
explains the exact resources, restricted permissions, private notification inbox,
90-day scoped credential renewal and provider/browser limitations. Configuration
writes are not a transaction: if setup stops partway, inspect its named stage
privately and rerun it rather than replacing or rotating keys casually.

## Disposable-account checks

- Create an invented budget and export a test report using fresh account-password
  confirmation. Save the starting encrypted-budget epoch and revision in a private
  test record if comparing persistence; do not publish account contents.
- Mix wrong sign-in and unlock attempts and verify the third consecutive failure
  archives once. Retrying the same unlock attempt must not count twice; successful
  verification between failures resets the counter. Confirm a retired PIN and its
  failure count cannot authorize access or count toward the new password policy.
- Confirm the locked message, revoked older sessions and denied budget reads/writes
  on a second browser. Delayed writes must not alter the archived budget.
- Confirm the admin list and log contain only the documented metadata. Observe
  the generic push after delivery retries, including with the console closed;
  clicking it must require sign-in. Test denied permission and an offline browser.
- Review and reopen with an explicit resolution. A stale review must be rejected.
  Sign in with the original password and reconcile the preserved budget. Older
  sessions must remain invalid. Reopening must not provide password recovery.
- Separately test the user's explicit, confirmed **Erase budget data** action.
  It remains destructive; archiving is not erasure. Exports and provider backups
  retain their separate retention limits.

## Operational limits

Someone who knows a username can deliberately cause account-level denial by
submitting wrong passwords; existing rate limits reduce this risk but do not
remove it. Assign a person and response target for archive review. Risk signals
are limited evidence and should never be represented as confirmation of an attack.
The review list and delivery history are bounded, not a permanent audit archive;
include them in the planned data-retention policy and monitoring procedure.

Account archiving does not shut down the entire service. **Automatic site-wide
lockdown deployment remains a separate unchecked task**: verify the real security
alert source, exact rule, dedicated adapter identity, entitlement/cost and a
controlled recovery drill before activation. Manual service controls and the
Azure operator recovery path remain separate.
