# Web account security and privacy

This describes the app-owned account and encrypted-sync design implemented in
this repository. Enabled controls depend on the deployed code and configuration;
source changes alone do not activate optional security features. No hosting
provider can give an unconditional "no AI will ever see data" guarantee.

The [4 November web source review](WEB-SECURITY-REVIEW.md) records the scoped
findings, upload/deployment hardening, verification, and remaining live-publication
step. Dependency audit results are not a vulnerability score for the application.

## What is kept where

| Information | Browser | API / Azure storage |
| --- | --- | --- |
| Account password | Entered for creation, sign-in, unlock and export confirmation; not persisted by app code | Never uploaded or stored |
| Username | Entered for login; not persisted by app code | Used transiently; stored account lookup is a keyed pseudonymous digest |
| Login proof | Derived for authentication; transient | Received over HTTPS; stored only as salted scrypt verifier with an independent server pepper |
| Account session | Opaque expiring token in page memory | Only a token hash and expiry |
| Budget encryption key | Usable nonextractable CryptoKey in page memory | Password-encrypted key envelope only |
| Budget records / goals / export history | Decrypted while budget is open | AES-256-GCM ciphertext and random nonce only |
| Security metadata | Current epoch, revision, session status | Pseudonymous owner ID, salts, epochs/revisions, bounded attempt counters, HMAC source tags, archive/review metadata, timestamps, expiring rate-limit records, deletion tombstone |
| Optional administrator notifications | Browser permission and private push subscription | Metadata-only review inbox and bounded delivery state; no financial payload |

The hosting provider also processes connection metadata such as IP addresses,
request times, sizes, infrastructure billing, and provider-controlled diagnostics.
Budget names, amounts, transaction notes, and targets are not included in API
routes or application logs. HTTPS is required for a deployed API.

Locking immediately clears the displayed budget. Pending edits get a bounded,
encrypted save attempt before the old unlock grant is revoked. Closing the
browser, losing connectivity, or an expired session can prevent the last edit
from saving; the app does not retain an offline financial queue. Wait for the
sync indicator to finish before closing the page when a save matters.

## Encryption and password verification

The browser uses PBKDF2-HMAC-SHA-256 with 600,000 iterations and a random salt,
then HKDF with separate purposes for the authentication proof and AES wrapping
key. A random 256-bit budget key encrypts financial records using AES-GCM with a
fresh random nonce. Authenticated context binds ciphertext to the account and
its budget epoch/revision, so a different account's or stale record cannot simply
be substituted under a different authenticated context. Normal version checks
reject stale writes; this is not a cryptographic guarantee against a fully
compromised server replaying an entire older valid state.

The API receives a high-entropy authentication proof, not the password or the
password-derived wrapping key. It stores a fresh-salted scrypt verifier using
N=131072, r=8, p=1 and an independent server-side pepper. Session/unlock tokens
are random and stored only as hashes. The server's lookup key and pepper are
independent 32-byte secrets supplied through secure deployment parameters;
neither is shipped to the browser, source repository, or package artifact.
They are encrypted at rest by Azure's app-setting platform and readable only to
principals with the relevant Azure configuration permissions. They are not
budget decryption keys. Losing or casually rotating them makes existing accounts
unusable; migration requires a deliberate design.

The updated web policy uses the same account password for sign-in, budget unlock
and export confirmation, and removes the separate four-digit web passcode. A
password of at least 12 characters is required when creating an account. Existing
PIN verifiers are retired when the new password flow is used; their old failure
counters do not count as password failures. Salts, slow hashing and encryption
reduce risk; they cannot make a weak password or compromised device safe. The
separate native local-only app remains unchanged. See [account archive rollout](ACCOUNT-ARCHIVE.md) for the API and admin configuration steps needed to activate
the web change.

## Access, AI, and logs

This app includes no AI client, ChatGPT plugin/API, financial analytics SDK,
third-party tracking script, external font dependency, or automatic financial
export. Its content security policy restricts browser connections to the website
and the explicitly configured API. The backend has no route for an AI service or
administrator to retrieve decrypted budgets, and no private decryption key is
stored by it.

The Function's managed identity receives scoped item access on the dedicated
Cosmos container, plus required Blob host/package access. The optional account
review integration adds metadata queries on that same container to this existing
identity; it does not grant the admin console direct Cosmos access. It receives no Graph,
mail, files, subscription-owner, account-key, or database-management permission.
Account/session checks enforce user isolation; Cosmos itself does not grant
separate RBAC roles to individual user partitions. The Function process can read
all encrypted records in its container, not their decryption keys.

No Application Insights, diagnostic exports, request-body logging, financial
analytics, or telemetry sink is configured. Never enable request/response-body
capture, print headers, copy real records into support tools, or give an AI tool
production secret/database access. Repository tests and artifacts contain code
and invented test records only. Manual Excel exports leave the encrypted sync
boundary and are not password-encrypted by the app.

The app cannot control a hosting provider's internal policies, authorized
administrators' future actions, malicious changes to served JavaScript, browser
extensions, operating-system access, screenshots, password-manager choices, or
data someone deliberately pastes into another service. An administrator capable
of changing the website could serve code that captures future passwords and
plaintext while a user logs in. End-to-end encryption protects stored records;
it does not eliminate the need to trust the software delivered to devices.
Only the app owner should hold production Azure/GitHub administration rights;
use scoped roles, protected deployments, and reviewed changes.

The API build runs in GitHub with read-only repository access and no Azure
credentials. A separate job receives repository-content write permission only
to publish the tested, code-only package and its checksum. The package contains
no production account records, server settings, or budget keys. Cloud Shell
downloads that package and uses the owner's Azure identity to publish it; no
Node build or manual ZIP upload is required there. The checksum detects a changed
or damaged download; it cannot establish that a compromised builder produced
safe code.

The existing website workflow separately uses its resource-specific Static Web
Apps deployment token from GitHub Secrets. That token can update the website,
which is why repository/workflow administration remains part of the software
trust boundary. It is not a budget-app user password or database credential.

Optional resource-scoped Azure Policy templates and an access-audit helper are
included in `infra/`. Policy assignments default to `DoNotEnforce`; compiling or
committing them does not enable live denial. Check the resource-provider aliases
and compliance results before opting into enforcement. Azure Policy can reject
unsafe resource settings, such as enabling shared storage keys; it cannot
recognize every AI client or cancel every existing administrator permission.

## Site-wide lockdown and recovery

The optional lockdown feature is disabled until its independent control service
is deployed and explicitly configured. Deploying a new website build alone does
not activate it. See [the operations guide](infra/LOCKDOWN-OPERATIONS.md) for the
staged activation procedure and the additional Azure resources.

The control record lives in a separate storage account. The budget API's managed
identity can read that record but cannot update it. With enforcement enabled,
every account/budget route checks control state before doing work and before
returning success. Missing, invalid or unreadable control state denies access.
A separate controller publishes a small public status document containing only
the state and generation. It has no budget database role or financial keys.
It can lock the control and stop the budget Function App; it has no permission
to start that app. This provides an independent stop operation even if a change
to the budget API were to ignore its software gate.

The browser's first availability check can retry temporary startup failures in
a bounded chain: three five-second attempts with one- and two-second delays,
at most eighteen seconds. The page remains in a checking state with access
denied until a valid open status is verified. Explicit lockdown is shown
immediately. Runtime failures after startup still deny access immediately;
this retry does not create an offline login or bypass the security gate.

Automatic lockdown is optional and rejects requests until its trusted alert
source is configured. The alert adapter requires authenticated, approved security
alerts; public password failures and ordinary metric alerts do not trigger a
site-wide outage. An alert is a reason to pause and investigate, not proof that
financial data was accessed. Resolved alerts never reopen the service.

Lockdown clears the web app's displayed ledger, encryption-key references,
session tokens and pending financial writes when the browser detects it. That
path does not flush a save, export records, or erase an account. Status polling
and checks on visibility changes do not make a disconnected browser remotely
erasable. A request admitted before the flag changes may still finish writing;
the control and budget records are not one distributed transaction. Stopping
Azure Functions also has propagation time. Copies already exported, downloaded,
photographed or exfiltrated cannot be recalled by this feature.

An authorized operator can manually lock, mark an incident confirmed, or reopen
after recording `false-positive` or `remediated`. Confirmation alone keeps the
service stopped. Recovery uses a fresh control generation and conditional writes
to avoid overwriting a simultaneous incident. Old sessions and unlock grants
cannot resume after reopening; users must sign in again. A generation change
does not alter or delete users' encrypted financial records.

The current operator CLI uses the operator's Azure identity. It is an emergency
administrative path, **not an independently enforced MFA portal**. Merely checking
a phone code in a local script would be bypassable by someone with the same
Azure permissions. Do not publish a numeric-code-only recovery endpoint.

The requested next recovery layer is a permanent 8–12 digit **administrator**
passcode plus MFA enforced outside Azure. **Duo is a candidate only if its required
integration is free on both the service and user sides beyond any trial.** Until
that is verified, leave it unconnected and choose another approach if it charges.
These are separate from
users' account passwords. Prefer 12 randomly chosen digits and provider-side
attempt limits; do not store the passcode or phone authenticator secret in Azure,
GitHub, logs or source. Duo retains the second-factor enrollment. A separately
protected primary identity service or recovery portal must verify the permanent
passcode; Duo MFA alone is not a password store. To keep both secrets out of
Azure, that primary verifier must also be hosted independently. The external
recovery service would issue short-lived signed approvals. Azure would
hold public verification keys and narrowly scoped issuer/audience/operator
configuration. Recovery approval must be bound to the incident, generation,
action and expiry, with replay prevention and fresh MFA enforcement. Provider
enrollment and that approval integration are not implemented by the current CLI.
See [Duo recovery preparation](infra/DUO-RECOVERY.md). No admin passcode, MFA seed
or third-party account has been created.

Authenticator apps can generate codes without a subscription or SMS fee, and
GitHub offers account 2FA without a separate MFA license. Neither alone enforces
MFA on this recovery path. An independent hosted identity provider may charge
for enforced MFA. Open-source identity systems have no software-license fee but
need separate hosting, updates and recovery operations. Verify the selected
provider's current MFA entitlement before activation; this repository does not
assume a particular Duo integration is included in a free plan. The optional
controller and storage are also subject to Azure usage charges; reusing the
existing plan does not guarantee a zero bill.

Any owner able to change Azure roles, controller code or served JavaScript can
bypass controls hosted under that ownership. External MFA improves separation
but does not by itself survive a fully compromised Azure Owner account. Limit
standing owner permissions, protect deployment accounts and retain an
independently protected incident-recovery process. These policies and the
lockdown mechanism are not a guarantee against every sophisticated attack.

## Account archiving, deletion and recovery

After the updated API is published, three consecutive incorrect password attempts
across account sign-in and authenticated unlock archive the account. There is no
remaining-attempt warning. A successful password resets the shared consecutive
counter. Replay-resistant identifiers prevent the same unlock retry being counted
twice. Archiving preserves account credentials, the wrapped encryption key and
encrypted budget, and revokes all account sessions and unlock grants. The user
sees “Account locked pending administrator review for security purposes.”

A separately authenticated administrator sees opaque account references, archive
and review timestamps, the failed-attempt count, and bounded assessment signals.
Signals such as multiple sources, rapid failures or repeat archiving support
“Suspected attack—review needed,” “Possible user error” or “Undetermined.” They
cannot establish whether someone forgot a password or whether an attack occurred.
Only keyed source tags are retained by Budget; raw addresses, password proofs,
credentials, wrapped keys and financial ciphertext are excluded from admin
responses. The admin must select a review resolution before reopening; version
checks reject a stale review. Reopening clears the counter and keeps prior
sessions revoked. The user still needs the existing password. An administrator
cannot reset it or decrypt the budget.

When configured, Budget retries pending metadata-only archive/reopen events to
the admin console every minute. A bounded private inbox keeps review history and
push-delivery state. Browser push requires explicit permission on each device;
iPhone/iPad push requires a supported Home Screen web app. Push requests have no
payload, and the displayed notification contains only a generic review prompt.
No account identifier or financial record is displayed on the lock screen.
Notification delivery can be delayed or unavailable; archiving remains enforced
independently. See [account archive rollout](ACCOUNT-ARCHIVE.md) and the
[admin setup guide](https://github.com/Christopher-key/Simple-Admin-Console/blob/main/ACCOUNT-REVIEW.md).

Archiving never automatically erases an account and does not close the entire
service. It can still be abused to deny a particular account access if an attacker
knows its username; rate limits reduce abuse but do not eliminate that tradeoff.
Administrators need a prompt review process and should investigate repeat
archiving. Automatic site-wide lockdown remains a separate, unconfigured
integration pending approval and verification of its real security-alert source.

A user's explicit, confirmed **Erase budget data** action remains destructive.
It removes active account credentials, wrapped keys, encrypted budgets and grants.
A minimal pseudonymous tombstone/epoch survives to reject stale writes. Open
connected web sessions detect revoked accounts on their next request or status
check and clear their records. An offline device cannot receive an immediate
remote-erasure command; independent copies, screenshots, exports, and browser or
OS memory snapshots are outside this guarantee.

Deletion of active Azure records is not instantaneous destruction of every
provider backup. The template chooses four-hour periodic Cosmos backups with
8-hour configured retention (the minimum periodic retention supported by this
configuration). A backup can contain historical ciphertext and encrypted keys
until its retention expires; deletion metadata needs to be preserved if backups
are ever restored. Possession of a weak password plus a historic backup can
still permit offline password guessing. Azure's own operational retention and
legal requirements remain separate.

There is no email or identity-provider recovery path. Without the correct
password, the API cannot decrypt the budget key. There is no app-readable
plaintext backup. Excel reports are independent readable exports, not a full
account-restoration format.
