# Trust model and v1 protocol

## Scope

Evolve Hosting distributes **public static applications**. It is not private storage, a backend database, an identity service, a payment custodian, or a guarantee of availability. It supports ordinary HTTP mirrors and static hosts. Peer-to-peer transport, relay discovery and automatic rewards are not implemented in this version.

```mermaid
flowchart LR
  Publisher[Publisher: private signing key] --> Bundle[Signed manifest and public assets]
  Bundle --> Verify[Operator CLI: independently trusted public key]
  Verify --> Node[Verified Node mirror]
  Verify --> Static[Verified static export]
  Node --> Browser[Visitor browser]
  Static --> Browser
  Browser --> Wallet[Donor's external wallet]
  Browser --> Indexer[Public chain indexer: receipt checks]
  Wallet --> Recipients[Direct USDC recipients]
```

## Release format

The JSON envelope has exactly `schema`, `manifest`, `signature` and `assets`. Schema is `evolve-hosting.bundle.v1`. The manifest schema is `evolve-hosting.release.v1`; its fields are `project`, `version`, `sequence`, `createdAt`, `files`, `mirrors`, `support` and `backends`, plus `schema`. Schema `evolve-hosting.release.v2` is the same plus a required `expiresAt`, a timestamp in the `createdAt` format that must be later than `createdAt`. Timestamps are UTC in exactly the form JavaScript's `toISOString` writes, such as `2027-06-30T00:00:00.000Z`, and must name a real instant: `new Date(s).toISOString()` must give back the same string. Dates that some engines roll over to another day and others reject, such as `2099-02-30` or `T24:00`, are refused everywhere. Unknown fields are rejected, so a verifier that knows only v1 refuses a v2 release instead of ignoring its expiry. Objects serialize with recursively sorted keys, arrays preserve order, primitive serialization uses JSON, and only safe-integer numbers are accepted. The signature is Ed25519 over UTF-8 bytes of this canonical manifest, with no prehash. Signature bytes use standard padded base64. A release ID is the hexadecimal SHA-256 of the same manifest bytes. Publisher fingerprints are SHA-256 of Ed25519 SPKI DER public keys.

Files declare `path`, byte `size` and lowercase SHA-256. Assets carry matching ordered `path` and base64 `data`. Implementations enforce file, total and encoded-input limits, allowed paths, exact asset ordering and unique paths including case-insensitive collisions. Every byte is decoded and hashed before activation or export. `.env`, hidden paths, traversal, symlink inputs, execution tooling and private-key PEM data are rejected. Arbitrary secrets disguised as allowed public data require publisher review; there is no promise of comprehensive secret detection.

Reference: [Node crypto](https://nodejs.org/docs/latest-v22.x/api/crypto.html), [Ed25519 RFC 8032](https://www.rfc-editor.org/rfc/rfc8032).

## Trust root and bootstrap

An operator obtains a public key through a separate trusted channel and supplies it explicitly to the CLI. Bundles contain no authority to choose or replace that key. Verification, export and serving accept only public SPKI PEM inputs; a private signing key is refused rather than being reflected by public inspection endpoints. An active store pins its project identity and key fingerprint. A different project's release, unexpected signer or non-increasing update sequence is refused. Explicit rollback changes to the retained previous release while retaining the highest sequence seen.

The browser verifies a bundle but cannot establish trust in the page that delivered its own code or key. An untrusted mirror can replace both. Use a trusted HTTPS bootstrap and an independently obtained key, or verify locally with a trusted CLI. A valid signature establishes publisher authorization, not that the app is benign, audited, or correct. Serve distinct publishers on distinct origins: same-origin apps can access one another's browser storage. The example's private checklist does not sync between mirror origins.

When the browser panel loads the bundle and the public key from the same mirror, a matching signature shows only that the two are consistent: anyone can run the stock server with their own key, a copied project name and their own recipients. The panel then shows "Key not confirmed", says the signature matches the key this mirror serves and proves nothing about who published it, and keeps recipient selection, wallet links and the Fairground link off. Support turns on only when the key comes from somewhere other than the mirror being checked: the visitor pastes the publisher key, or enters a publisher fingerprint from a source they trust and it matches. Until then the fingerprint on the page is labelled as the key this mirror serves (not confirmed), its download is named `mirror-key-not-confirmed.pub.pem`, and the copied CLI commands say `publisher.pub.pem` must come from elsewhere. Page text such as the project description comes from the signed bundle, so a hostile mirror can write "copy this fingerprint into the box". The panel refuses a fingerprint that was copied from the page and entered before the window lost focus. It cannot detect one typed by hand, dragged, or copied after switching away and back; the instruction to take the fingerprint from somewhere else is what protects the visitor. The panel does not remember a confirmation, because browser storage on a mirror origin is writable by the app that mirror serves. This protects visitors using the unmodified panel; a mirror that changes the panel's own code can still show anything.

Key revocation/rotation is manual in v1. Distribute a replacement public key independently and provision a new mirror store after reviewing the migration. There is no transparency log, network-wide revocation service or automatic key rollover.

## Signing key

The publisher's Ed25519 signing key decides the app code and the support recipients. Anyone who copies it can sign a release with a higher sequence and their own recipients, and mirrors and browsers will accept it. Keep it encrypted at rest.

- `pack` reads an encrypted PKCS#8 PEM (`BEGIN ENCRYPTED PRIVATE KEY`) and decrypts it in memory only. The passphrase comes from the inherited file descriptor named in `EVOLVE_HOSTING_KEY_PASSPHRASE_FD` (3 or higher, and a pipe, regular file or socket the command inherited, for example `3<passphrase-file`; any other descriptor is refused without being read or closed; a pipe or socket must reach end of input within 30 seconds, so close the writing end after the passphrase), from `EVOLVE_HOSTING_KEY_PASSPHRASE` (for a secrets tool that sets it for this one process), or from a terminal prompt with echo off. There is no passphrase option, because other processes can read command-line arguments. An empty passphrase is refused from every source: a key encrypted with one is as open as an unencrypted key, yet it would skip the mode check below. When it unlocks a key, `pack` removes both variables from its own environment.
- On Linux a pipe named as the descriptor is checked through `/proc/self/fd` first. It is refused if this process can write to it, which is the case for Node's own internal pipes and would mean it never reaches end of input. A second read end of an inherited pipe is fine, as in `3<&0` when stdin is a pipe. Where the check cannot be made, including systems without `/proc` such as macOS, a pipe is refused with an error that says so; use a regular file, a socket, the variable or the prompt there.
- Do not type the passphrase into a command line, as in `EVOLVE_HOSTING_KEY_PASSPHRASE=... node bin/evolve-hosting.mjs pack ...` or `export EVOLVE_HOSTING_KEY_PASSPHRASE=...`: the whole line, passphrase included, ends up in your shell history. Let `pack` prompt for it, or let a secrets tool set the variable or the descriptor.
- An unencrypted key still works, with a warning. It is refused if group or other users have any access to the file (mode wider than 0600). Whether a key is encrypted is decided by parsing it, not by its label, so a plaintext key under an `ENCRYPTED` label still gets this check. The key file must hold exactly one PEM block.
- `keygen` writes an unencrypted key with mode 0600. Encrypt it with OpenSSL, which uses scrypt and AES-256-CBC. Check that the encrypted copy works before you delete the plaintext, then give the encrypted key the plaintext key's name, so the commands in the README keep working:

```sh
umask 077
openssl pkcs8 -topk8 -scrypt -in .private/my-project.key.pem -out .private/my-project.enc.key.pem
node bin/evolve-hosting.mjs pack --config examples/commons/hosting.json --key .private/my-project.enc.key.pem --out dist/check.evolve.json
shred -u .private/my-project.key.pem
mv .private/my-project.enc.key.pem .private/my-project.key.pem
```

To make a new key that is never written unencrypted, instead of running `keygen` (same file names):

```sh
umask 077
openssl genpkey -algorithm ed25519 | openssl pkcs8 -topk8 -scrypt -out .private/my-project.key.pem
openssl pkey -in .private/my-project.key.pem -pubout -out .private/my-project.pub.pem
```

Use OpenSSL's default scrypt cost; that is what was tested. `shred` cannot promise erasure on SSDs or copy-on-write filesystems, and backups may hold copies. Treat a key that was stored unencrypted as exposed to anything that ran as your user in that time. Encryption protects the file, not a running `pack`: a process running as the same user can still read the passphrase from the environment or the key from memory. A separate user account for untrusted tools is the stronger boundary.

## Activation and serving

The operator controls its local store, keys, machine and reverse proxy. Local malicious administrators and concurrent modification by unrelated local programs are outside the trust boundary. Do not use a shared world-writable store. Bundle files are immutable by release ID; an exclusive update lock serializes cooperating writers. Verified state activates through a temporary file and rename. This is local-filesystem atomic replacement, not a multi-machine transaction or a promise of durability after arbitrary power loss. After a crash, inspect state and processes before removing a stale `update.lock`.

The Node server keeps verified assets in memory, reloads when the active pointer changes, and serves only listed assets and fixed public inspection endpoints. It never executes app files on the server or resolves a request to an arbitrary filesystem path. Concurrent requests share one verification of a changed pointer. If the pointer names a release that fails verification, requests return 503 and that failure is reused for five seconds, so a broken store is not re-read and re-hashed on every request. Writes are refused. Security headers disable MIME sniffing, framing and object embeds; the default CSP expects external same-origin scripts/styles, permits HTTPS connections and requires Trusted Types for script sinks (`require-trusted-types-for 'script'`). In browsers that enforce it, an app that assigns strings to `innerHTML`, `document.write` or similar sinks needs its own Trusted Types policy. Some existing applications will need a reviewed host policy. Node listens on loopback unless explicitly configured; public use needs HTTPS termination and operator resource limits.

Static exports include a complete app and inspection panel, public metadata, signed bundle, trust key and Netlify-style headers. Other providers must reproduce the response headers and MIME types. Files on an HTTP mirror can still be changed by that operator after export; a remote metadata claim is not an attestation of every browser response.

## Discovery and recovery

Mirror URLs are signed into a release. There is no mandatory discovery service. URLs reject credentials, query strings and fragments. Plain HTTP is accepted only for explicit loopback URLs. Network diagnostics require an explicit user action, so opening the public workspace does not automatically contact listed mirrors or a payment indexer. `doctor --check-mirrors` resolves each mirror host first and does not contact non-public addresses: loopback, private (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7), link-local (169.254/16, fe80::/10), unspecified, site-local (fec0::/10), protocol-assignment (192.0.0/24), benchmarking (198.18/15), multicast (224/4, ff00::/8) and reserved (240/4) ranges, and IPv6 forms that embed an IPv4 address (mapped, compatible, translated, NAT64 64:ff9b::/96 and 64:ff9b:1::/48, 6to4 2002::/16), unless the operator passes `--allow-local` to check its own local mirrors. Requests then connect to the address that passed the check rather than resolving the name again, so a DNS server that changes its answer in between (DNS rebinding) cannot redirect them to an internal address; HTTPS still verifies the certificate for the mirror's hostname. The browser panel's mirror checks do not apply this address filter. The Node serving endpoint does not fetch arbitrary URLs on behalf of visitors.

Metadata reads are bounded, time-limited and reject redirects. A matching response means that the endpoint **reports** the expected release; it does not establish a trustworthy operator or prove that its HTML is unmodified. Existing direct mirror links remain usable when checks fail.

Freshness: a mirror can keep serving an old release that is still validly signed, for example one listing a recipient the publisher has since replaced. When a listed mirror reports the same key and a higher sequence, the browser's mirror check and `doctor --check-mirrors` download that mirror's bundle, verify it with the same key and project, and warn that the current copy is out of date. A higher sequence that is only claimed, or signed by another key, is not reported as newer. Not solved: checks run only on request and only reach mirrors listed in the release being viewed, which may all be stale, withheld or offline. A v2 release carries a signed `expiresAt`. Once it has passed, `verify` still exits 0, because the signature is valid, but adds `expired: true` and a warning that it also prints to stderr as `WARNING:`. `doctor` fails with an `expiry` check. `activate`, `export`, `rollback` (to an expired previous release) and `serve` refuse the release with `E_EXPIRED` unless the operator passes `--allow-expired`, and then print a warning; a running `serve` returns 503 from the moment its release expires unless it was started with `--allow-expired`. The browser panel shows "Release expired" and keeps support off. All of this is because the copy may list recipients the publisher has since replaced. A publisher using v2 must publish a new release before the old one expires.

What expiry protects: only releases that carry it. A v1 release has no expiry date and verifies for ever, and verifiers accept v1 and v2 from the same key alike. So a key that has ever signed a v1 release stays exposed to that old release: a stale or hostile mirror can keep serving it, and it still verifies, however many v2 releases the key signs afterwards. Full protection needs one of:

- a new key that signs only v2 releases, distributed as described under key rotation above, or
- verifiers that run with the require-expiry policy, which refuses a release with no expiry date and an expired one: `verify --require-expiry` refuses them, `doctor --require-expiry` fails them, `activate`, `export`, `rollback` and `serve` with `--require-expiry` refuse a release with no expiry date (a running `serve` returns 503 for one, for example after a rollback by another command) while `--allow-expired` still decides about an expired one, and a browser panel whose `index.html` sets `<meta name="evolve-hosting-require-expiry" content="true">` refuses to show them. The published panel ships with `false`, because the published example is v1.

Without the policy, the panel labels a v1 release "Verified, no expiry date" and says that an old copy looks the same as the current one; "Bundle verified" is shown only for an unexpired v2 release.

The panel also remembers, in this origin's browser storage, the highest `sequence` it has verified for each publisher key fingerprint and project (including a newer release found by Check mirrors), and refuses to show a release with a lower sequence as current. That catches an origin that goes back to an older copy after this browser saw a newer one there, for example a mirror that stopped updating or rolled back, or an old bundle imported on a trusted page. It does not help on a first visit or in another browser. The app the origin serves can write the same storage; unlike a stored confirmation, a forged value can only make the panel refuse more, and deleting it only returns the panel to a first visit. A mirror that changes the panel's own code can still show anything. Visitors who saw the newer release also see an explicit rollback refused.

There is no publisher-signed statement of the latest sequence, transparency log or revocation, so within its validity period an old release can still be shown to a visitor who never checks.

If the first origin is down, browser JavaScript cannot repair a page that never loaded. A user needs a known alternate URL, a local copy, or a separately operated DNS recovery path. Private APIs and payment indexers are distinct dependencies. No local drill proves worldwide availability or a DNS recovery guarantee.

## Support and receipt verification

Fairground's payment rail is vendored with source hashes and its upstream commit. Dependency licenses remain included. The public app uses native USDC on Algorand and [ARC-26 wallet URIs](https://dev.algorand.co/arc-standards/arc-0026/). Donor wallet keys never enter this app or a mirror. Recipients and origin claims are publisher-reviewed and signed, not automatically validated against domain ownership. No untrusted discovery announcement can add recipients to a signed release.

Readiness checks require each selected address to have a non-frozen USDC holding. Failure returns no payment links; shares are not silently redirected to another recipient. The public chain indexer is trusted for these reads and confirmation evidence; this application is not a validating Algorand node. Its unavailability prevents confirmation but does not undo a payment already sent.

Each payment has a cryptographically random session nonce in its note, an exact micro-USDC amount and a one-hour confirmation window. Verification requires mainnet genesis hash, the native USDC asset ID, positive confirmed round, recipient, amount, note and receipt time matching that request. Reused IDs are rejected within the current confirmation session. This is local UI bookkeeping, not a global receipt ledger, a reward oracle or protection against a compromised indexer. Refreshing the page discards pending plan state; keep transaction IDs and consult the recipient before sending again after uncertain outcomes. Split donations are separate transactions and can partially complete. No automatic retry occurs.

## Test evidence

- `test/release.test.mjs`: independent key, signature/integrity failure, strict schema, impossible timestamps, path/size limits, symlinks, private-key data, refusal to overwrite.
- `test/store.test.mjs`: preserved active release, hot updates, rollback and replay barrier, concurrency, pinned project/key, restricted HTTP access, reused failure for a broken store, verified static export, expired releases refused by activate, export, rollback and serve unless allowed, and a served release that expires.
- `test/cli.test.mjs`: JSON, safe failure output, encrypted signing keys (passphrase from a descriptor or the environment, never an argument; wrong passphrase; unresolved reference; stdin, stdout, stderr and descriptors that were not inherited refused without a crash or hang; an inherited socket; a pipe passed as `3<&0`; a writer that never closes timed out after 30 seconds; an empty passphrase refused), refusal of unencrypted keys other users can read (also under an ENCRYPTED label), key files with more than one PEM block refused, signed expiry (verify warns on stderr, doctor fails, activate, export, rollback and serve refuse it unless --allow-expired), the require-expiry policy refusing an old v1 release and an expired one (verify, doctor, activate, export, rollback and serve), verify's `expiry: none` line for v1, offline diagnostics, explicit network checks, refusal of non-public mirror addresses (also through DNS and IPv4-embedding IPv6 forms), requests pinned to the checked address (DNS rebinding), and newer releases on other mirrors.
- `test/docs.test.mjs`: the README and this guide name the same key files, in one sequence that never uses a deleted file.
- `test/support.test.mjs`: no-custody wallet links, recipient readiness, correct chain/asset/amount/note/time, split payments and receipt reuse.
- `test/browser.mjs`: browser verifier, unconfirmed mirror key with support off and its labels, fingerprint copied from the page refused, fingerprint confirmation, a hostile mirror running the stock server with its own key and recipients, mobile layout, untrusted text, failed mirrors, a newer signed release on a listed mirror, an older release refused after a newer one was verified (imported, after a reload, and from a stock mirror that rolled back), a v1 release labelled as having no expiry date, the require-expiry panel policy, an expired release with support off, opt-in donations, rejected/accepted receipt fixtures, local storage and inspection portal.
- `tools/drill.mjs`: independent CLI processes and stores, rejected corruption, one offline process and a surviving copy. Its report states exactly what was measured.
