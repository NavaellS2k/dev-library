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
`npm profile get`), so the registry requires a second factor on **every**
write, not just at login. A plain `npm publish` fails with:

```
403 Forbidden - PUT https://registry.npmjs.org/dev-library
Two-factor authentication or granular access token with bypass 2fa enabled
is required to publish packages.
```

Two things that do **not** fix this:

- A **granular access token** without the 2FA bypass. The registry refuses the
  token itself for writes, so it returns a flat `403` instead of the
  `401 + www-authenticate: otp` that would make npm prompt for a code. This
  means `--otp` is never even offered.
- `npm login --auth-type=legacy`. Session auth authenticates fine
  (`npm whoami` works) but still gets the same `403` on write, in a real TTY
  as well as a pipe.

Two things that do:

1. **A classic Automation token** — npmjs.com → Access Tokens → Generate New
   Token → Classic → Automation. These bypass 2FA by design, which is what the
   error message is asking for. Publishing then needs no interaction:

   ```bash
   npm config set //registry.npmjs.org/:_authToken <automation-token>
   npm publish --access public
   ```

   The token is stored in plaintext in `~/.npmrc`; remove it afterwards with
   `npm config delete //registry.npmjs.org/:_authToken` if you would rather not
   leave it there.

2. **An explicit code on the command line.** Build first so the 30-second
   window is spent on the upload rather than on `prepublishOnly`:

   ```bash
   npm run build
   npm publish --access public --ignore-scripts --otp=<6-digit-code>
   ```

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
