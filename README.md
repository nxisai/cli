<p align="center"><img src="https://raw.githubusercontent.com/nxisai/cli/main/assets/banner.png" alt="NxisAI: make your website ready for AI agents. npx -y @nxisai/cli signup" width="100%"></p>

# NxisAI CLI

`nxis` sets up your site on [NxisAI](https://nxis.ai) from your terminal or your coding agent. It turns your pages into data that AI agents can read, lets agents take actions such as booking, and shows you how ready your site is. You sign in and approve anything that costs money. The CLI, or your coding agent, does the rest.

## Install

**macOS and Linux**

```bash
curl -fsSL https://github.com/nxisai/cli/releases/latest/download/install.sh | sh
```

**With Node.js 20 or later**

```bash
npm install -g @nxisai/cli
```

**Windows:** install it inside WSL. [Here's how](docs/wsl.md).

To update later, run `nxis update`.

## Quick start

### With your coding agent

```bash
nxis signup          # sign in, name your organization, choose a plan
nxis mcp install     # connect Claude Code, Cursor or another agent
```

Restart your agent, then ask it:

> Set up https://example.com on NxisAI.

It asks you before it spends credits or makes anything public.

### By hand

1. **Sign up and add your site.**

   ```bash
   nxis signup
   nxis sites create https://example.com
   ```

2. **Prove the site is yours.** Add the tag this prints to your home page's `<head>`, and deploy.

   ```bash
   nxis sites verify --token
   nxis sites verify --check      # after the deploy
   ```

3. **Read your pages.**

   ```bash
   nxis crawl submit --wait
   ```

4. **Create the data agents read.** The plan is free. Submitting spends credits, and asks first.

   ```bash
   nxis autofill plan
   nxis autofill submit --wait
   ```

5. **Make it live.** Both change what the public can see.

   ```bash
   nxis publish
   nxis mcp public on
   ```

Lost your place? `nxis status` shows what's done.

## I want to…

| | Start with | Guide |
|---|---|---|
| Check how ready my site is for AI agents | `nxis audit run --wait` | [Run an audit](https://nxis.ai/docs/developers/automation/run-an-audit/) |
| Set up a site with my coding agent | `nxis mcp install` | [Agentic onboarding](https://nxis.ai/docs/getting-started/agentic-onboarding/) |
| Create data for more of my pages | `nxis autofill plan` | [Bulk Autofill](https://nxis.ai/docs/platform/bulk-autofill/) |
| Let agents book or send requests | `nxis actions bind` | [Actions](https://nxis.ai/docs/agents/use-your-site/actions/) |
| Put an AI assistant on my site | `nxis agents catalog` | [Hosted agents](https://nxis.ai/docs/agents/hosted/) |
| Test my assistant before customers use it | `nxis studio start` | [Agent Studio](https://nxis.ai/docs/platform/measure/studio/) |
| Import my Shopify products | `nxis shopify import plan` | [Shopify](https://nxis.ai/docs/platform/integrations/shopify/) |

`nxis --help` lists every command. The [CLI reference](https://nxis.ai/docs/developers/automation/cli/) explains each one.

## Using it in scripts

Add `--json` to any command to get one JSON object. The exit code says what to do next:

| Exit code | Meaning | What to do |
|---|---|---|
| `0` | Done | Continue |
| `1` | Failed | Read the error |
| `2` | Needs a person, or more time | Follow the message. Don't retry in a loop |
| `3` | Not signed in, or not allowed | Run `nxis login` |

To see what a command would change without changing it, add `--dry-run`. To see every request it sends, add `--verbose`.

## Privacy and security

- **Your sign-in** is kept in your system's keychain when there is one, and never printed.
- **Card details** go only on the payment page, never in the CLI.
- **Usage tracking:** none. If that ever changes, this page will say what is collected first, and `DO_NOT_TRACK=1` will turn it off.
- **Releases** are signed, and the installer checks the signature. [Check one yourself](docs/verify-a-download.md).

Found a security problem? See [SECURITY.md](SECURITY.md).

## Help

- [Documentation](https://nxis.ai/docs/)
- [Report a problem](https://github.com/nxisai/cli/issues). We aren't taking pull requests yet; [CONTRIBUTING.md](CONTRIBUTING.md) says why.
- [What's new](CHANGELOG.md)
- [Build it yourself](docs/development.md)

[Apache-2.0](LICENSE). The license doesn't cover the NxisAI name or logo: see [TRADEMARK.md](TRADEMARK.md).
