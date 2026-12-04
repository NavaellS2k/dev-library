# Releasing

## Publishing to npm

The package name is **`dev-library`**. The binary is `devlib`, but `devlib` is
an unrelated package on npm owned by someone else — so the shorthand is
`npx dev-library`, never `npx devlib`.

```bash
npm run build && npm test      # budgets are enforced by the build; see README
npm publish --access public
```

### Two-factor authentication

The publishing account has `two-factor auth: auth-and-writes` (check with
`npm profile get`), so the registry demands a second factor on **every** write,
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

So for the **first** publish of a new package, one of these:

1. **Granular token with Bypass 2FA.** npmjs.com → Access Tokens → Generate New
   Token → Granular → permission "Read and write (publish and stage)" → tick
   **Bypass 2FA** (max 90-day lifetime).

   ```bash
   npm config set //registry.npmjs.org/:_authToken <token>
   npm publish --access public
   ```

   npm is targeting **January 2027** to remove direct publishing through
   bypass-2FA tokens, so treat this as a bridge, not the long-term answer.

2. **Set 2FA to authorization-only.** npmjs.com → Account → Two-Factor
   Authentication → authorization only. Writes then need no second factor and
   the ordinary `npm login` session publishes. This weakens the account, so it
   is a deliberate trade, not a default.

Never pass a **recovery code** to `--otp`. It is accepted and then locks the
account for 72 hours with no early release, publishing included.

### After the first version exists: publish from CI

Once the package is on the registry, wire up OIDC trusted publishing and stop
storing tokens altogether:

```bash
npm trust github dev-library --repo NavaellS2k/dev-library --file release.yml --allow-publish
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
cd /tmp/verify && npm init -y && npm install ./dev-library-<version>.tgz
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
