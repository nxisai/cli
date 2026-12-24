# Check a download yourself

You don't need to do this: the installer and `nxis update` check every release for you, and stop if anything doesn't match. This page is for checking by hand. It needs the [GitHub CLI](https://cli.github.com) and Node.js.

Each release on [GitHub](https://github.com/nxisai/cli/releases) has, for each platform,
`nxis-<version>-<platform>.tar.gz` and its `.sha256`, plus `manifest.json` (every file's sha256)
and `manifest.json.sig` (an Ed25519 signature over the manifest).

To check one, use the public key from
[src/release-keys.ts](../src/release-keys.ts) of that release:

```bash
v=0.9.1; p=darwin-arm64            # the version, and your platform
gh release download "v$v" -R nxisai/cli -p manifest.json -p manifest.json.sig -p "nxis-$v-$p.tar.gz"
node -e '
  const c = require("crypto"), f = require("fs");
  const key = c.createPublicKey({ key: Buffer.from(process.argv[1], "base64"), format: "der", type: "spki" });
  const ok = c.verify(null, f.readFileSync("manifest.json"), key, Buffer.from(f.readFileSync("manifest.json.sig", "utf8"), "base64"));
  console.log(ok ? "signature: good" : "signature: BAD");
' '<the public key>'
grep -A1 "\"nxis-$v-$p.tar.gz\"" manifest.json     # the sha256 the signature covers
shasum -a 256 "nxis-$v-$p.tar.gz"                     # has to match it
```
