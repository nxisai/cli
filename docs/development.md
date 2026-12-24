# Build and test the CLI

```bash
npm install
npm run build      # compile to dist/
npm test           # run the test suite
npm link           # put your local build on the PATH as `nxis`
```

`npm run typecheck` checks types without emitting. The build embeds `NXIS_AUTH_CLIENT_ID` from
the environment when it is set; without it the build still works, but can only sign in with Auth0
if the variable is set at runtime. Publishing requires it: `npm publish` refuses to run unless
`NXIS_AUTH_CLIENT_ID` is set at build time. `NXIS_AUTH_ISSUER` (`auth0`, the default, or `nxis`)
at build time sets which identity provider the build signs in with by default.

The client id is a public identifier, not a secret. It is named for what it is rather than for
the provider that issues it, so that changing provider does not change what a build sets.

Each NxisAI tool the CLI calls is defined once in `src/tools/`, with the server's own name,
description and input schema. The tests compare those definitions with
`test/fixtures/provisioning-tools.json`, a recording of what the endpoints list. After a server
change, re-record it with a signed-in CLI, then fix whatever definition the tests name:

```bash
npm run build
node scripts/record-tools.mjs --site <id|domain>   # --site records the site endpoint's tools too
```
