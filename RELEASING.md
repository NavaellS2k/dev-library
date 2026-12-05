# Releasing

## Publishing to npm

The package name is **`@nexlstudio/dev-library`**, published from the
`nexlstudio` npm account. The binary is `devlib`, but `devlib` is an unrelated
package on npm owned by someone else, so the shorthand is
`npx @nexlstudio/dev-library`, never `npx devlib`.

```bash
npm run build && npm test      # budgets are enforced by the build; see README
npm publish --access public
```

`--access public` is required on the **first** publish of a scoped package;
without it npm defaults the scope to restricted and the publish is refused on a
free account.

### Why the name is scoped

The unscoped name `dev-library` is unregistered but unpublishable:

```
403 Forbidden - PUT https://registry.npmjs.org/dev-library
Package name too similar to existing package devlibrary; try renaming your package
```

`devlibrary` exists, and npm's typosquatting check rejects anything that
collapses to the same string once separators are stripped. That rules out
`dev-library`, `dev_library` and `dev.library` alike. Scoped names are exempt
from the similarity check, so `@nexlstudio/dev-library` publishes unchanged —
which is also why renaming to `devlib-cli` or `dev-library-cli` (both free) was
not worth the loss of the obvious name.

### Two-factor authentication

This section is history from a first attempt on a **different** account
(`navaells2k`), kept because the failure modes are not documented anywhere else.
The `nexlstudio` account publishes with an ordinary granular token and none of
this applies to it.

That account had `two-factor auth: auth-and-writes` (check with
`npm profile get`), so the registry demanded a second factor on **every** write,
not just at login. A plain `npm publish` fails with:

```
403 Forbidden - PUT https://registry.npmjs.org/dev-library
Two-factor authentication or granular access token with bypass 2fa enabled
is required to publish packages.
```

What was tried against this account, and the result:

| Attempt | Result |
|---|---|
| Granular token, no bypass | `403` — the registry refuses the token for writes |
| `npm login --auth-type=legacy` session | `403`, in a real TTY as well as a pipe |
| `npm login` web session | `403` |
| `--otp=<6 or 8 digits>` | `403` — npm forwards the string unvalidated, the registry rejects it |
| npm upgraded 11.21.3 → 12.2.3 | `403`, and no web auth challenge is offered |
| `npm stage publish` | gets **past** 2FA, then `400 Version uniqueness check failed unexpectedly` |

Two notes on that table. The `403` arrives instead of the `401 +
www-authenticate: otp` that would make npm prompt, which is why `--otp` is
never offered interactively. And `npm stage publish` — documented as
"deferring proof-of-presence (2FA) to a later point in time" — clears the 2FA
gate but cannot create a package that does not exist yet, so it is only useful
for later versions.

Dead ends, for the record:

- **Classic / Automation tokens no longer exist.** npm disabled their creation
  in November 2025 and permanently revoked every existing one in December 2025.
  Only granular tokens remain.
- **TOTP cannot be added.** npm disabled new TOTP enrolment in September 2025;
  2FA is configured from the web and is passkey / security-key based. On an
  account with no registered key there is no 6-digit code to supply.
- **GitHub Actions trusted publishing cannot do the first publish.** A trusted
  publisher is attached to an *existing* package; npm has no pending-publisher
  concept.

A bypass-2FA granular token **does not work either**, despite being exactly what
the error message asks for. Verified against a token npm itself reports as:

```json
{ "bypass_2fa": true,
  "permissions": [{ "name": "package", "action": "write" }],
  "scopes": [{ "name": null, "type": "package" }],   // null = all packages
  "revoked": null, "expiry": "2026-12-11T11:45:56.482Z" }
```

`npm whoami` answers with that token and `accessed` updates on each attempt, so
the credential is live and correct — and `npm publish` still returns the same
`403`. npm's stated target for removing direct publishing through bypass-2FA
tokens is January 2027, but on this account it is **already enforced**; the
error text just has not caught up. `npm stage publish` with the same token still
fails its uniqueness check, so staging is no way around it.

On such an account that leaves exactly one route for the **first** publish of a
package that does not exist yet: lower the account's 2FA mode so writes do not
demand a second factor.

```bash
npm profile enable-2fa auth-only
```

or npmjs.com -> Account -> Two-Factor Authentication -> authorization only. Then
an ordinary `npm login` session publishes.

This genuinely weakens the account: anyone holding a session or token can
publish without a second factor. It is a deliberate trade for getting version
one out, and worth reversing (`npm profile enable-2fa auth-and-writes`) once
trusted publishing is configured and the CLI no longer needs to publish at all.

Never pass a **recovery code** to `--otp`. It is accepted and then locks the
account for 72 hours with no early release, publishing included.

### After the first version exists: publish from CI

Once the package is on the registry, wire up OIDC trusted publishing and stop
storing tokens altogether:

```bash
npm trust github @nexlstudio/dev-library --repo NavaellS2k/dev-library --file release.yml --allow-publish
```

`.github/workflows/release.yml` then needs `permissions: { id-token: write,
contents: read }`, a GitHub-hosted runner, Node >= 22.14.0, npm >= 11.5.1, and a
bare `npm publish` with no `NODE_AUTH_TOKEN`. The filename registered with npm
must match the workflow filename exactly — npm does not validate it when saved,
so a typo only surfaces as `ENEEDAUTH` on the first real publish. Push the first
tag within two days of creating the config or it expires.

### Verifying a release

`npm pack` is not sufficient on its own — it does not apply the manifest
normalisation that `npm publish` does, so it can hide a broken `bin`. Install
the real thing:

```bash
npm pack --pack-destination /tmp/verify
cd /tmp/verify && npm init -y && npm install ./nexlstudio-dev-library-<version>.tgz
ls node_modules/.bin/            # must list devlib
./node_modules/.bin/devlib --version
```

## Gotcha: `bin` paths must not start with `./`

`"bin": { "devlib": "./dist/cli.js" }` is silently rejected at publish time:

```
warn publish "bin[devlib]" script name dist/cli.js was invalid and removed
```

npm strips the whole entry, so the published package installs with **no
`devlib` command at all** — while `npm pack` and a local tarball install still
work, hiding the fault completely. Write it as `"dist/cli.js"`.

`exports` is the opposite: there the leading `./` is required.
