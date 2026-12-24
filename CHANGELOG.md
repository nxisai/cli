# Changelog

Every release of `@nxisai/cli`. Each section becomes the release's commit message in
[nxisai/cli](https://github.com/nxisai/cli), so a release cannot be published without one.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). A pre-release version such as `0.1.0-beta.1` is
published under the `beta` dist-tag; a plain version, under `latest`.

## [Unreleased]

## [0.9.1] - 2026-12-24

`nxis signup` now takes a new user from sign-in to a plan without stopping, and the docs are
reorganized around what you want to do.

### Changed

- **`nxis signup` asks what to call your organization** when you don't have one and didn't pass
  `--name`. Before, it stopped and named another command to run. With `--json`, or with no terminal,
  it still stops with `org_name_required`.
- **A shorter README.** It covers installing, a quick start and where to go next. Task guides and the
  full reference, with every command, option and error, are at
  [nxis.ai/docs](https://nxis.ai/docs/developers/automation/cli/).

### Fixed

- `nxis signup --name … --json` printed two JSON objects when it created an organization. It prints
  one.

## [0.9.0] - 2026-12-23

Run AI-readiness audits and save their reports from the command line or your agent, see and end
what people let agents do without asking, and end a person's consent at the business.

### Added

- **AI-readiness audits.** `nxis audit run`, `status`, `list` and `report` check how ready the site
  is for AI agents, free, in the background. `nxis audit report --pdf` (or `--format json`) saves
  the report as a file, never replacing one without `--force`. `nxis mcp serve` offers the same as
  `nxis_audit` in the `onboarding` toolset, with `save_to` to write the file itself.
- **Standing permissions.** `nxis actions permissions [--all]` lists what people let agents do on
  the site without asking them first, until a date, and `nxis actions permissions revoke <grant>`
  ends one now. `nxis mcp serve` offers them as `nxis_standing_permissions` and
  `nxis_revoke_standing_permission` in the `actions` toolset.
- **Ending a person's consent.** `nxis actions revoke <person-id> [--agent <url|host>]` ends what a
  person agreed to at the business, after asking you first. The id is the one `nxis actions log`
  shows. Access already granted ends within about an hour. `nxis mcp serve` offers it as
  `nxis_revoke_visitor` in the `actions` toolset.

### Fixed

- **`nxis mcp install --remote` with `.mcp.json`.** The entry now says `"type": "http"`, which Claude
  Code needs: without it, Claude Code skipped the server and its tools never appeared. `--print`
  says it too. If you installed this way before, run the same command again with `--force`.

## [0.8.0] - 2026-12-21

`nxis mcp serve` now loads only the tools a session needs. It starts with `core` and `onboarding`,
20 tools and about a quarter of the per-turn size of 0.7.0, and adds `agents`, `actions`,
`connections`, `studio` or `shopify` when you name them with `--toolsets` or when your agent asks
for them with `nxis_enable_toolsets`. `--toolsets all` keeps the full list.

### Added

- **MCP toolsets.** `nxis mcp serve` lists only the toolsets it is started with: `core` (always
  on), `onboarding`, `agents`, `actions`, `connections`, `studio` and `shopify`, named with
  `--toolsets` or `NXIS_MCP_TOOLSETS`. `nxis mcp install --toolsets` writes them into the agent's
  config, and `nxis mcp install --add-toolsets` adds one to an installed server in place, keeping
  the rest (`already_enabled` when nothing changes). `nxis status --json` reports them as
  `mcp_server`. In a running server, `nxis_enable_toolsets` adds toolsets for the session and
  tells the client the tool list changed. A call to a tool that isn't loaded fails with
  `toolset_not_loaded`, naming its toolset, the call that enables it and the command that keeps it.
  An unknown toolset exits `1` with the valid names.

### Changed

- **`nxis mcp serve` lists `core,onboarding` by default**: 20 tools and about 21,000 characters
  per turn instead of 63 tools and 82,000, and shorter instructions to match. `--toolsets all`
  lists every tool as before. Confirmations for risky calls are unchanged.

### Fixed

- The README said the local server lists "the same 16 tools" as the remote one; it lists more, by
  toolset.

## [0.7.0] - 2026-12-18

Decide which agents can act on your site and how, and see what they did: `nxis actions policy`
sets each action's rules, `nxis actions agents` allows or blocks agents and chooses what happens
when a signed identity doesn't check out, and `nxis actions log` shows every attempt. Connect
Zapier and any MCP server with `nxis connections create --kind zapier|mcp-server`, point actions
at their tools, and move servers set up inside an action into Connections. All of it is also in
`nxis mcp serve`. Nothing changes for existing commands.

### Added

- **Zapier and MCP server connections.** `nxis connections create --kind mcp-server --url <url>` adds
  any MCP server, yours or another company's, signed in with OAuth 2.1 (the default: approve access on
  the server's own sign-in page) or a token read with `--token-file`, `--token-stdin` or a prompt that
  doesn't show it. `nxis connections create --kind zapier` adds your Zapier actions; the Zapier MCP
  address holds a secret, so it is read with `--address-file`, `--address-stdin` or a prompt, and only
  its host is ever shown. A credential is never a flag value and is in no output, error or `--verbose`
  trace. Both list what the connection can run, as `nxis connections test` does: an MCP server's
  tools, or the Zapier actions you turned on in Zapier, each by its key (`app:action`) and marked read
  or write. `nxis connections reconnect` signs one in again. `nxis actions bind <action> --connection
  <name> --tool <tool> [--check-tool <tool>] [--arg key=value]` points an action at one with the tool
  it runs (for Zapier, an action's key; a read action to check first): one connection can serve
  several actions. MCP tools: `nxis_create_connection` (kinds `zapier`, `mcp_server`, with
  `credential_file`), `nxis_bind_connection` (`tool`, `check_tool`, `arguments`),
  `nxis_reconnect_connection`, and `nxis_gateway_connections` and `nxis_gateway_connection` from the
  provisioning endpoint.
- **`nxis connections in-actions`** and **`nxis connections move <gateway|action> [--name <name>]`**:
  servers set up inside an action before Connections could hold them, and moving one into
  Connections with its address and sign-in as they are, switching every action that used it, all or
  nothing. Servers you don't move keep working as before.
- **`nxis actions agents signatures [track|enforce] [--json]`**: what your site does with a request
  whose signed agent identity (a Web Bot Auth signature) doesn't check out. `track`, the default,
  serves it as an anonymous visitor and records it; `enforce` turns it away. Agents that don't sign
  are always served. With no value it shows the setting. Another value exits 1
  (`invalid_signatures`). Also the MCP tool `nxis_agent_access` in `nxis mcp serve`.
- **`nxis actions policy [--json]`** and **`nxis actions policy set <action> [--risk low|medium|high]
  [--agents any|allowed] [--proof none|email|signin|key] [--confirm never|outside-permission|always]
  [--fields name,email,phone] [--max-per-day <n>] [--reset]`**: the rules agents follow for each
  action on your site, with one person's daily cap (20, 10 or 3 by risk), and changing one. A change
  that lets more through asks first (`--yes`). MCP tools `nxis_action_policy` and
  `nxis_set_action_policy`.
- **`nxis actions agents [--json]`** and **`nxis actions agents allow|block|forget <url|host>`**:
  the agents you allowed or blocked, with their level and their invalid signatures in the last 7
  days, and changing one. Allowing, and forgetting a blocked agent, ask first. The MCP tool
  `nxis_agent_access` lists, allows, blocks and forgets too.
- **`nxis actions log [--since 7d] [--agent <host>] [--outcome …] [--signature …] [--json]`**: each
  agent's attempt to act on your site. MCP tool `nxis_action_log`.

## [0.6.0] - 2026-12-17

Find out whether NxisAI's tools can reach your site, and what to allow on Cloudflare when they
can't, with `nxis bots check` and `nxis bots allowlist`. Both only read, and nothing changes for
existing commands.

### Added

- **`nxis bots check [--json]`**: whether NxisAI's tools (NxisAI-Autofill, NxisAI-Audit,
  NxisAI-Sitemap) got through the last time each fetched your site in the past 30 days, or were
  blocked by a Cloudflare challenge (`blocked (challenge)`) or another block. Exits 0 either way;
  `--json` has `blocked`.
- **`nxis bots allowlist [--plan free|pro|business|enterprise] [--json]`**: what to allow on your
  Cloudflare plan so NxisAI's tools get in, with an optional custom rule that lets in only them.
  Every plan without `--plan`. Changes nothing in Cloudflare.
- Both are also MCP tools, `nxis_bot_check` and `nxis_bot_allowlist`, in `nxis mcp serve`, and
  `--json` prints their result exactly.

## [0.5.0] - 2026-12-11

Get ready for NxisAI's own sign-in. `nxis login` can sign in with NxisAI at
`https://authorization.nxis.ai` instead of Auth0; this release still uses Auth0 unless you opt in,
so nothing changes for existing sign-ins.

### Added

- **`NXIS_AUTH_ISSUER`**: `nxis` signs in with NxisAI's own sign-in, `auth0` with Auth0 (this
  release's default). The flow is the same: open the link, enter the code, and `--json` still
  prints `{ok, account_id, email, new_account}`. On NxisAI's sign-in, `--web` opens the sign-in
  page in your browser instead of using a local redirect.
- **`nxis status`** shows who issued the token in use (`issuer`, and an `Issuer:` line).

### Changed

- Access tokens are refreshed by whoever issued them, so changing `NXIS_AUTH_ISSUER` doesn't sign
  you out.
- When stored credentials stop working for good (their refresh token is refused, or Auth0
  sign-ins are retired), commands exit `2` with reason `reauth_required` and say to run
  `nxis login` again, instead of a generic sign-in error.
- `nxis logout` also revokes a refresh token from NxisAI's sign-in.

## [0.4.0] - 2026-12-05

Test your hosted agents from the terminal and from your coding agent with `nxis studio`, including
test sets and comparing unsaved settings with the live agents; import a Shopify store's products
with `nxis shopify import`; and have the Booking agent book into Calendly. Nothing changes for
existing commands.

### Added

- **`nxis studio`**: test the site's hosted agents as visitors get them. `start` starts a test
  session (the starting agent, the active agents, and the visitor's page, local time, time zone
  and device) and saves it, renewing it when it nears expiry; its token is never printed or put in
  `--json`. `ask "<question>"` asks as the visitor and prints the answer with How it answered:
  searches and the records they cited, handoffs, guardrails, tokens and time. `events [--after n]
  [--follow]` prints the session's events (one JSON object per line with `--json`), and `chats` the
  questions asked in it.
- **Test sets**: `nxis studio sets`, `nxis studio set show|create|update|delete` (from a JSON file
  of cases and their checks), `nxis studio run <set>` and `nxis studio runs <set> [<run-id>]`.
  `run` shows the estimate and asks first (`confirmation_required`, exit 2, without a terminal,
  until `--yes`), and exits 1 (`tests_failed`) when a test fails, so CI can use it.
- **Studio tools in `nxis mcp serve`**: `nxis_studio_start`, `nxis_studio_ask`,
  `nxis_studio_events`, `nxis_studio_sets`, `nxis_studio_save_set`, `nxis_studio_run_set` (the
  estimate is put to you first; refused when the client can't ask) and `nxis_studio_run_status`.
  They return session ids, never tokens.
- **Compare unsaved settings**: `nxis studio start --draft <config.json>` tests unsaved agent
  settings in that session only; `nxis studio compare --draft <config.json> "<question>"` asks the
  live agents and the draft the same question and prints both answers and their steps side by
  side, marking what differs; `nxis studio run <set> --draft <config.json>` runs a set against the
  draft; and `nxis studio save-draft <config.json> --digest <d> --base-version <v>` saves exactly
  what was compared, after asking. In `nxis mcp serve`: `draft` on `nxis_studio_start` and
  `nxis_studio_run_set`, and `nxis_studio_compare` and `nxis_studio_save_draft` (asks first).
- New `--json` reasons: `studio_unavailable`, `studio_agent_not_runnable`, `studio_rate_limited`,
  `studio_session_expired`, `studio_session_not_found`,
  `no_studio_session`, `studio_busy`, `studio_answer_pending`, `invalid_device`, `invalid_page`,
  `invalid_now`, `missing_question`, `question_too_long`, `invalid_test_set`, `missing_set`,
  `missing_set_file`, `missing_name`, `set_not_found`, `ambiguous_set`, `set_changed`,
  `tests_failed`, `run_pending`, `invalid_draft`, `missing_draft_file`, `draft_out_of_date`,
  `studio_draft_too_large`, `studio_draft_changed`, `missing_digest`, `invalid_digest` and
  `invalid_base_version`.
- **`nxis shopify collections` and `nxis shopify import plan|start|status|list|cancel|report`**:
  import a connected Shopify store's products as structured data, in the background. `start` plans
  and asks first, answers at once, and is never sent twice: after a lost answer it lists the site's
  imports and reports the one that started. A start while an import runs shows that import's
  status instead. `status --wait` only polls, so closing the terminal stops nothing. Where the
  import brings in collections too, `plan` shows them in its Scope line, `status --json` carries
  the three collection counts, and `report` gives each failure a `kind`. The same calls
  are the `nxis_shopify_collections` and `nxis_shopify_import` tools in `nxis mcp serve`.
- **Calendly**: `nxis actions bind booking --gateway calendly [--event-type <name|uri>]` connects your
  Calendly account and has the Booking agent book into one of its event types;
  `nxis connections create --calendly` and `nxis connections route booking <connection>` do the same
  in two steps, and `nxis actions route status|test|disconnect` read, test and undo the route.
  `nxis connections list` shows each connection's kind; a Calendly connection shows its event type
  and account, with no address or secret. In `nxis mcp serve`, `nxis_create_connection` takes
  `kind: "calendly"` (with `event_type`, `grant_id` and `state`), and the hosted tools
  `nxis_connect_gateway`, `nxis_list_preset_choices`, `nxis_route_status` and `nxis_route_test`
  are passed through; `nxis_bind_mcp_action` takes `provider`, `grant_id` and `event_type`.

## [0.3.0] - 2026-11-30

The Support Agent can now hand a visitor to your team in your own Discord server, from the
terminal and from your coding agent: `nxis agents handoff discord`, and four new tools in
`nxis mcp serve`. Nothing else changes for existing commands.

### Added

- **`nxis agents handoff discord connect|status|test|disconnect`**: when a visitor asks the
  Support Agent for a person, it opens a thread in a channel of your own Discord server, where
  your team answers. `connect` prints (and opens, unless `--no-open`) the link that adds NxisAI's
  bot, waits while you add it (Ctrl-C stops; the link works for 10 minutes), then sets the
  channel: `--channel <name|id>`, a pick from the server's text channels on a terminal, or
  `channel_needed` (exit 2) with the `channels`. On a connected server it changes the channel,
  `--label`, `--hours "mon-fri 09:00-17:00"` with `--time-zone`, and `--share-transcript` /
  `--no-share-transcript`. `--no-wait` prints the link and stops (`discord_install_pending`,
  exit 2); under `--json`, `connect` prints the link as one line (`"event": "install_url"`) before
  it waits. `--callback-url <url>` finishes connecting from the address of the page Discord opened
  afterwards, when that page didn't. `status` shows Not connected, Pick a channel, Connected to
  #channel, or Discord disconnected with the problem; `test` exits 1 when the test message isn't
  sent; `disconnect` asks first (`--yes`).
- **Discord handoff tools in `nxis mcp serve`**: `nxis_discord_handoff_status`,
  `nxis_connect_discord_handoff` (the install link shown to you through your agent, then the
  channel as a choice), `nxis_test_discord_handoff` and `nxis_disconnect_discord_handoff`. Changing
  a connected server's settings, a test message and a disconnect are confirmed with you first.
- When NxisAI is slow to answer, the Discord handoff commands try a read again for up to about 45
  seconds ("Starting up, this can take up to a minute…"), then stop with `starting_up` (exit 1). A
  change is never sent twice: when its answer is lost, the handoff is read back, and the command
  succeeds when the change is there, or stops with `not_confirmed` (exit 1).
- New `--json` reasons: `discord_not_ready`, `discord_not_connected`, `channel_needed`,
  `discord_install_pending`, `discord_install_declined`, `discord_connect_timeout`,
  `discord_handoff_not_found`, `discord_test_failed`, `channel_not_found`, `ambiguous_channel`,
  `invalid_argument`, `invalid_callback_url`, `invalid_hours`, `invalid_time_zone`,
  `missing_time_zone`, `missing_hours`, `missing_channel`, `label_too_long`, `starting_up` and
  `not_confirmed`.

## [0.2.0] - 2026-11-24

The first release on npm's `latest` dist-tag since 0.1.0-beta.2. Upgrading from it also brings
everything in 0.2.0-beta.0 and 0.2.0-beta.1 (their sections of `CHANGELOG.md`): connections,
`nxis actions bind --connection`, and every hosted agent by its catalog id.

**Upgrading: unknown flags are refused.** A flag the command doesn't take is no longer ignored. The
command stops before anything is read, saved or sent, with exit `1` and `unknown_flag` (see
Changed). A script that passes a misspelled flag, or a flag another command takes, now fails
where it used to run without it.

### Added

- **`nxis connections test` says whether the receiver answers availability checks**
  (`answers_checks`, and `returned_windows` and `returned_hold` for a booking check) and which
  routes on the connection have check support off (`check_support_off`). When it answers checks
  and some routes have it off, the CLI asks on a terminal whether to turn it on, and elsewhere
  `next` gives the command; **`--turn-on-checks`** (and `turn_on_checks` on the
  `nxis_test_connection` tool) turns it on without asking. A 2xx that isn't a check answer says
  the agents won't check first, and how to add check mode. `nxis agents enable` notes when the
  agent's route could check first and doesn't.

- **Hosted agent tools in `nxis mcp serve`**, so turning agents on runs entirely through the
  agent: `nxis_agents_status`, `nxis_agents_catalog` (one agent's settings as typed fields, its
  prerequisites, `unmet` and `enable_with`), `nxis_enable_agent`, `nxis_configure_agent`,
  `nxis_disable_agent`, `nxis_pause_agents`, `nxis_resume_agents` and `nxis_agents_brand`. They run
  the `nxis agents` commands' own code and answer with their `--json` objects. Settings are given
  by name and checked against the agent's setup with the flags' limits and reasons
  (`unknown_setting`, `invalid_<setting>`, `<setting>_too_long`, `missing_<setting>` …). Before an
  enable the server asks which connection the agent sends through, when it needs one and none is
  given, offers the data processing agreement (for the organization, or the site's legal entity),
  and then confirms; changing an agent that is on, turning one off, resuming and branding are
  confirmed too, and a pause never is. A refusal carries its reason, the unmet prerequisites,
  what was kept, and `next`, the tool call that meets it.
- **Organization tools in `nxis mcp serve`**: `nxis_list_orgs`, `nxis_use_org` (no confirmation)
  and `nxis_create_org` (confirmed; reuses the unnamed organization a browser sign-up left, as
  `nxis orgs create` does). The choice is saved, and the server's next call acts on it with no
  restart; a server started with `--org` refuses to switch (`org_pinned`).
- `nxis orgs list --json` says which organization is current: `current_org_id`, and `current` on
  each. The `*` in its table now marks the saved organization too, not only `--org`.
  `nxis orgs use` also takes the organization's exact name.
- **`nxis connections test <name|id> [--action <type>]`**, and the `nxis_test_connection` tool in
  `nxis mcp serve`. NxisAI sends one signed check call to the connection's address, signed as real
  requests are, and the CLI reports the verdict (`ok`, `signature_rejected`, `unreachable`,
  `timeout` or `bad_response`), the HTTP status, the latency, the address and the start of the
  answer, with the next step for each failure. A check commits nothing, so the tool needs no
  confirmation. Exit `0` on `ok`, `2` on any other verdict, `1` on an error. When a tunnel, proxy
  or CDN in front of the receiver answers with its own error page (ngrok's 502 when the server
  behind the tunnel is down), the verdict is `unreachable` with `answered_by` (`tunnel`, `proxy`
  or `cdn`), and the next step says the tunnel or host is up but not reaching your server.
- **`nxis connections create … --write-env <file> [--env-name <var>]`** and **`nxis connections
  rotate <name|id> --write-env <file> [--env-name <var>]`** write the new signing secret into an env
  file (as `NXIS_ACTION_SECRET` unless `--env-name` names another variable) instead of printing it.
  The file is checked before the secret is issued, and before `rotate` asks: inside a git
  repository, a tracked file is refused (`env_file_tracked`) and so is one git doesn't ignore
  (`env_file_not_ignored`), with nothing sent. The file is written with mode `600`; the variable's
  line is replaced or added, and every other line is kept. Neither the text nor `--json` carries the
  secret: they give `written_to`, `env_name`, `secret_preview`, `git` and `next`. A write that fails
  after the secret was issued is `env_write_failed`, with the `rotate` command that issues a new
  one. `nxis_create_connection` and `nxis_rotate_connection_secret` in `nxis mcp serve` take
  `write_env` and `env_name`.
- **Guided setup prompts.** The decisions only you can make are put to you as prompts, on a
  terminal and, through `nxis mcp serve`, over MCP elicitation in your agent, instead of stopping
  with a reason to resolve elsewhere. Nothing is preselected, and no prompt asks for or shows a
  password, card details or a secret.
  - **Sign-in.** A command that needs a sign-in offers one: the sign-in link and code, a wait, and
    the command runs again, once. Through `nxis mcp serve`, any call does the same, as a link the
    client opens where it supports URL elicitation. `--json`, `--yes` and clients that can't ask
    keep `signed_out` (exit `3`).
  - **Plan.** `nxis signup`, and `nxis subscribe` with no tier, offer the plans with their price,
    interval and credit grant; a paid plan opens its payment page and waits. The new
    `nxis_choose_plan` tool does the same through the agent. Without a prompt, `choose_plan` and
    `missing_tier` stay as they were, and a client that can't ask gets `confirmation_unavailable`
    with `would_do` and `terminal_command`.
  - **Credits.** Before `nxis autofill submit` (and an `nxis_bulk_autofill` submit through the
    agent), the real balance, as `nxis credits` reads it, is compared with the plan's estimate. Used
    up or short, the credit packs are offered; a pack opens its payment page, and once the credits
    land the submit carries on, once. A used-up balance is never submitted into: without a prompt,
    it stops with `credits_exhausted`. The plan's own `credits_remaining` is no longer what decides
    or what the confirmation shows.
  - **Agreement.** `nxis agents enable` offers the data processing agreement when the site's
    agents wait on it: its version and link, then accept for the organization, for the site's
    legal entity, or cancel. The new `nxis_accept_dpa` tool does the same through the agent.
  - **Autofill scope.** `nxis autofill submit` with no scope, and an `nxis_bulk_autofill` submit
    through the agent, offer the site's path clusters with their counts beside all pages; the
    confirmation then names the chosen cluster's own count.

### Changed

- **`nxis actions bind --supports-check` works on every route**, and `supports_check` on the
  `nxis_bind_connection` tool: the Quote agent checks the service area as Booking checks times.
  `--availability-url` stays a Booking option.
- **Unknown flags are refused.** A flag the command doesn't take used to be ignored, so a typo, or
  a flag from a newer release run on an older one, ran a different command than the one asked
  for: `connections create … --write-env .env.local` on a release without `--write-env` created
  the connection and printed its signing secret. Now the command stops before anything is read,
  saved or sent, with exit `1` and `unknown_flag`; `--json` gives `flag`, `command` and
  `known_flags`, closest match first, and the message suggests it ("Did you mean --write-env?").
  The global flags (`--json`, `--verbose`, `--dry-run`, `--api`, `--profile`, `--org`, `--site`,
  `--no-open`, `--timeout`, `--yes`, `--help`, `--version`) are taken everywhere. `agents enable`
  and `agents configure` check an agent's settings against its own setup, as before, and their
  `unknown_flag` now carries `known_flags` too.
- **`nxis --help`** lists every flag on the lines of the command that takes it, including some it
  left out (`signup --name --website --dev`, `plans --dev`, `orgs create --industry`,
  `types --limit`, `query --exact --page-token`, `sites tag --domain --webmcp-mode`,
  `mcp install --stdio`), and only the global flags under Options.

### Fixed

- **`nxis agents configure <id> --clear <setting>` takes the setting's name**, as `agents status`
  and `agents catalog <id>` show it (`--clear examples`), as well as its flag (`--clear example`).
  It used to refuse the name with `unknown_flag`.
- **A refused `nxis agents enable` keeps the settings it was given.** When the service refuses to
  turn an agent on (`records_missing`, for one) after it has set the agent's route to the
  connection, the route stays, and the CLI now saves the settings given too, leaving the agent off.
  The refusal says so in its own sentence and carries `kept` (`["route", "settings"]`); if saving
  the settings fails, `kept` is `["route"]` and `settings_error` gives the reason.
- **`nxis types`, `nxis query` and the site tools in `nxis mcp serve` read from the stack `--api`
  points at.** Against a stack other than production, they used to read the site from its
  production address and fail with `site_mcp_not_public`. `NXIS_SITE_MCP_URL` still overrides it.

## [0.2.0-beta.1] - 2026-11-23

### Added

- **Every hosted agent by its catalog id.** `nxis agents enable <id>`, `configure <id>`,
  `disable <id>`, `pause <id> [--tools] [--reason <text>]` and `resume <id>` work for any agent
  NxisAI hosts (`page`, `support`, `quote`, `booking`, and agents added later), with flags read
  from the agent's own setup in the catalog, so a newly hosted agent needs no CLI update. Quote and
  Booking can now be turned on from the terminal: `nxis agents enable quote --label "Get a quote"
  --connection Website`. A list setting repeats (`--example a --example b`) and replaces the list;
  `configure --clear <setting>` returns one to its default. The NxisAI API now serves these
  commands.
- **`nxis agents catalog`** lists the agents NxisAI offers, with fit, readiness, whether NxisAI
  hosts each, whether the site has added it, its state and what it still needs (`--job`,
  `--industry`, `--readiness`, `--added`/`--not-added`, `--query`, `--by-fit`). `nxis agents
  catalog <id>` shows one agent's settings as flags with their limits, its prerequisites with their
  status, and the shortest `enable` line that works.
- Flags are checked before anything is sent, as the service checks them, with reasons built from
  the flag: `missing_<flag>`, `<flag>_too_long`, `too_many_<setting>` and `invalid_<flag>` (a
  flag's `-` written `_`, as in `invalid_slot_minutes`), plus `unknown_flag` and `model_retired`.
  The service's refusals map to `unknown_agent`, `agent_not_hosted`, `invalid_input` and
  `version_conflict` (exit `1`), and `connection_required` (listing the site's connections by
  name), `connection_not_found`, `connection_unusable`, `actions_off`, `records_missing` and
  `opening_hours_required` (exit `2`). Turning on an agent whose serve-time needs are unmet exits
  `0` with `state: "needs_setup"` and a `next` line.
- `nxis agents status --json` adds `agents`, one entry per hosted agent with its state, settings
  and pause.

### Changed

- Lengths are counted in UTF-16 code units, as the service counts them, so a label with emoji is
  refused before sending rather than by the service.
- `enable`, `disable`, `pause` and `resume` for `page` and `support` keep their flags, reasons and
  output keys. Against an environment without hosted agents by id, they keep the older path; any
  other id there fails with `hosted_agents_unavailable`. A flag that isn't one of an agent's
  settings is now refused (`unknown_flag`) instead of ignored.
- A list setting that takes each item once ignores case when it compares them, and a one-line
  setting or list item refuses a line break (`invalid_<flag>`), as the service does.

## [0.2.0-beta.0] - 2026-11-22

### Fixed

- **`nxis discovery files --write` adds the hosted agents' entry to `ai-catalog.json`.** For a site with hosted specialists, the server now generates a second entry, the edge's A2A agent list (`application/a2a-agent-list+json`). The merge used to take any generated entry for the MCP server card already in the file, so that entry was never added. Now an entry other than the server card is matched by its identifier or its own URL only.

### Added
- **Connections.** `nxis connections list | create --name <name> --url <url> [--default] |
  rotate <name|id> | delete <name|id>` manage a site's connections: a name, an https address and
  one signing secret, shared by the agents and actions that send requests to the site's own
  servers. The secret is shown once, as `signing_secret`, in the answer to `create` and `rotate`,
  and in no other output, error or trace. `rotate` and `delete` ask first (`--yes` once the user
  agreed). New reasons: `connection_not_found` and `connection_in_use` (exit `2`),
  `connection_name_taken` and `connections_unavailable` (exit `1`). The reason comes from the
  service's machine-readable reason (a `google.rpc.ErrorInfo` detail) when it sends one. Against a
  service that sends none, the CLI falls back to the wording of the message. A `connection_in_use`
  error lists the agents the service named under `used_by.agents`.
- **`nxis actions bind <action|booking|default> --connection <name|id>`** sends a route through a
  connection, with Booking's `--supports-check[=false]` and `--availability-url <url>`.
- **`nxis mcp serve` connection tools:** `nxis_list_connections`, `nxis_create_connection`,
  `nxis_bind_connection`, `nxis_rotate_connection_secret` and `nxis_delete_connection`. Creating,
  binding, rotating and deleting ask the user first, over elicitation, naming the connection and its
  host.
- `nxis agents` manages a site's hosted agents, the on-page assistant and the Support Agent, from
  the terminal: `status`, `enable page|support` (`--label`, `--description`, repeatable
  `--example`, `--model`), `disable page|support`, `pause [page|support] [--tools] [--reason <text>]` (the kill
  switch, for one agent or, with none named, the whole site), `resume [page|support]`, and `policy set <file.json | ->` / `policy show` for the guardrails policy.
  Changes reach the site within seconds. Each change writes back only what it changes and keeps
  every other setting; when nothing would change, nothing is sent (`"changed": false`). A change
  that races another one is retried once, then fails with `version_conflict`.
- `nxis agents transcripts` manages a site's hosted transcripts: `list [--limit n] [--page-token t]`,
  `show <id>`, `export [--out file] [--format json|csv] [--force]` (every page; CSV with the
  dashboard's columns and formula-injection guard), `delete <id>` and `delete --all` (asks first;
  `--yes` skips it), `settings [--retention-days n] [--dont-store | --store]`, and
  `webhook set <url> [--keep-secret]`, `webhook remove` and `webhook status`. `webhook set` makes
  the signing secret locally and prints it once; it is never saved or traced. `nxis agents status`
  shows the transcript settings.
- New `--json` reasons for transcripts: `invalid_limit`, `missing_transcript`,
  `invalid_transcript_id`, `transcript_not_found`, `invalid_format`, `missing_out`, `file_exists`,
  `write_failed`, `conflicting_flags`, `invalid_retention`, `missing_webhook_url`,
  `invalid_webhook_url` and `no_webhook_secret`.
- `nxis agents dpa` shows the data processing agreement for hosted agents: its current version,
  where to read it (`https://nxis.ai/dpa/<version>`, or under `NXIS_DPA_URL`), and who accepted it
  and when. `nxis agents dpa accept` shows the version and its link, asks, and accepts exactly that
  version; with no terminal it stops with `confirmation_required` (exit 2), the version and the
  link, until `--yes`. A version published in between is refused (`dpa_version_changed`, exit 2);
  with none published, `dpa_not_published` (exit 1). `nxis agents status` says when the agreement
  is what holds back going live (`live`, `dpa` and `go_live_blocked_by` in `--json`).
- The data processing agreement is accepted per organization: `nxis agents dpa accept` accepts for
  the organization, covering all of its sites. `--site <id> --entity "<name>"` accepts for a site
  that belongs to a different legal entity, for that site only; such a site then needs `--entity`
  (`dpa_entity_required`, exit 2), and a bad name is `invalid_entity` (exit 1). `nxis agents dpa`
  says whom it was accepted for (`accepted_for`, `legal_entity`, `organization_acceptances`).
- `nxis agents status` shows a site that wants to be live but waits on the agreement
  (`waiting_on_dpa`, with `live` false), and, in the 30 days after a new version, the date the
  earlier one keeps applying until (`dpa.grace_end`; also `grace_end` in `nxis agents dpa`).
- `--dry-run --json` now shows a request body with its secret fields redacted, as `--verbose` does.
- New `--json` reasons: `missing_agent`, `missing_label`, `label_too_long`,
  `description_too_long`, `too_many_examples`, `example_too_long`, `reason_too_long`,
  `invalid_policy`, `missing_policy_file`, `unknown_agent` and `version_conflict`.
- `nxis agents policy show` prints the version of NxisAI's instructions the on-page assistant
  follows, and `--instructions` prints them in full; `--json` has
  `instructions: {type, version, publish_time}` (and `text` with the flag). `nxis agents status`
  lists the organization's notices about this site's hosted agents that haven't been dismissed
  (`notices` in `--json`).
- `nxis agents policy set` refuses a policy with `systemPrompt` before sending it, since hosted
  agents follow NxisAI's instructions: exit 2, reason `system_prompt_not_settable`. The service's
  own refusal is reported the same way.
- `NXIS_SITES_URL` points the sites service somewhere else; `--api` and `NXIS_API` cover it too.
  Existing sign-ins are unaffected.

### Changed

- Homebrew isn't offered for now: install with the installer or npm. The README no longer lists
  `brew tap nxisai/cli`.
- **`nxis actions bind --webhook <url>` goes through connections.** It reuses the connection with
  that address, keeping its secret, or creates one named from the host and shows its secret once.
  Its `--json` answer now has `connection`, `connection_created`, `webhook_host`, `connections` and
  a `binding` of `connection_id`, `connection_name`, `url` and `method`, in place of
  `default_route`, `overrides` and `actions_enabled`. `signing_secret` and `secret_is_new` are there
  only when a connection was created.
- An HTTP failure's `--json` details carry the service's `rpc_code` when it sends one.

## [0.1.0-beta.3] - 2026-11-11

### Added
- `nxis keys create --scope content_gaps:report` mints a site key: an API key bound to one site
  of the organization (`--site`, or the current one) that can only report the site's content gaps
  and helpful counts. Every other surface refuses it. The site is checked against the
  organization's sites first. The key is shown once, and is in `--json` as `api_key`; the CLI
  doesn't keep it and `--verbose` never traces it. If the service hands back a key that isn't
  bound to the site and scope, the CLI revokes it at once and fails with `site_keys_unsupported`.
- `nxis keys list [--all]` lists the current site's keys you created, without their secrets.
- `nxis keys revoke <key-id>` revokes a key; it stops working on its next use. A key that's
  unknown or already revoked reports `already_gone`.
- New `--json` reasons: `missing_scope`, `unknown_scope`, `site_keys_unsupported` and
  `missing_key_id`.
- A standalone build for macOS and Linux (arm64 and x64), and Windows through WSL, with its own
  Node.js: `curl -fsSL https://github.com/nxisai/cli/releases/latest/download/install.sh | sh`, or
  `brew tap nxisai/cli && brew install nxis`. Each release is signed; the installer checks the
  signature and checksum before it installs anything. On Git Bash, MSYS2 or Cygwin the installer
  points to WSL, and on musl Linux to npm.
- `nxis update` updates an install from the installer in place, after checking the new version's
  signature and checksum, and keeps the version it replaced (`--to <version>` goes back).
  `--check` only reports. For Homebrew and npm it prints the command that updates them. New
  `--json` reasons: `invalid_version`, `insecure_releases_url`, `update_check_failed`,
  `unverified_release` and `update_failed`.

### Changed
- `nxis mcp install` writes the standalone install's launcher (`~/.local/bin/nxis`, or Homebrew's
  `opt` path) into the agent's config, so the entry keeps working after an update.

## [0.1.0-beta.2] - 2026-11-07

Security hardening: `nxis mcp serve` asks before risky calls, and sitemap reads, discovery
writes and provisioning-key renewal are tightened.

### Security
- `nxis crawl submit` reads at most 50 MB of a sitemap, the sitemap protocol's limit, both as
  downloaded and once decompressed, so a small gzipped file that inflates to gigabytes can no
  longer exhaust memory. A larger sitemap, or a corrupt gzipped one, fails with `sitemap_invalid`.
- `nxis discovery files --write` writes only the discovery documents it knows: `llms.txt`,
  `agents.md`, `.well-known/ai-catalog.json` and `.well-known/mcp/catalog.json`. Any other path
  the server names, such as `index.html`, is refused with `unsafe_path`, and nothing is written.
- When the provisioning endpoint refuses the CLI's provisioning key, the CLI revokes that key by
  its id before minting another, instead of only forgetting it. A refusal that was transient, or
  came from a proxy, no longer leaves a valid key behind that nothing tracks. Revoking is best
  effort: a key the service no longer knows counts as revoked, and any other failure is reported
  without stopping the renewal. Renewals are limited to one a minute for each environment and
  organization; a refusal within that minute fails with `key_refused`.
- `nxis mcp serve` asks you before a call that spends credits or changes what the public sees:
  an autofill `submit`, a publish that isn't a dry run, turning the site's MCP server public,
  routing actions to a webhook, and listing the site in the NxisAI app. It asks
  over MCP elicitation, naming what's at stake: the plan's count and price, the records that
  would go live, the webhook's host, the site. Only an explicit accept goes ahead. A decline or a
  dismissal returns `declined_by_user` or `cancelled_by_user`, and nothing is sent. A client
  without elicitation gets `confirmation_unavailable`, with what the call would do and the
  terminal command that does it, unless the server runs with `--allow-unconfirmed`. Tool names
  and input schemas are unchanged.
- `nxis mcp serve --read-only` refuses every call that may change something. `mcp install`
  passes `--read-only` and `--allow-unconfirmed` on to the command it installs.
- `nxis mcp serve` lists accurate MCP annotations for every tool: `readOnlyHint`,
  `destructiveHint`, `idempotentHint` and `openWorldHint`. A result that binds a webhook states
  the webhook's host.

## [0.1.0-beta.1] - 2026-11-04

Site onboarding from the terminal: every step of the Site Onboarding skill as a command, and the
same steps as a local MCP server for an agent. Not published to npm: these changes first ship in
`0.1.0-beta.2`.

### Added
- The groundwork for the onboarding commands: a client for the organization's provisioning MCP
  endpoint, which the site, data and MCP commands will call.
- A provisioning key, minted on first need and kept in the OS keychain (or a 0600 file without
  one), one per environment and organization. It is never written into a project. When the
  endpoint refuses it, the CLI mints one more; `nxis logout` forgets it.
- `--site <id|domain>` to act on one site, and a saved site that `nxis status` shows. Switching
  organization forgets a site saved for another one.
- Flags that may be repeated, such as `--set a=1 --set b=2`.
- One definition for each NxisAI tool the onboarding uses, shared by the CLI's commands and the
  local MCP server to come: the server's own name, description and input schema, which inputs only
  read (so `--dry-run` still runs them), and the endpoint that serves it. Arguments are checked
  before anything is sent (`invalid_input`, naming the field), the site comes from `--site` or the
  saved one, and a domain is turned into the site's id.
- `nxis_list_types` and `nxis_query` are read from the site's own MCP endpoint, which needs its
  MCP server to be public; `NXIS_SITE_MCP_URL` points them elsewhere, for a local stack.
- `nxis crawl submit` and `nxis crawl status`: crawl the site's sitemap. Before submitting, every
  URL in it (following a sitemap index) must be on the site's own host; a deploy's generated host
  fails with an explanation. `--wait` polls until the crawl finishes.
- `nxis autofill plan`, `submit` and `status`: generate structured data, importing what pages
  already publish by default (`--existing import_and_complete`). `plan` shows the count, the
  breakdown and the balance, and never an estimated total. `submit` asks first (`--yes` skips the
  question; without a terminal it exits 2 with the plan), and submits once: on a timeout it reports
  what it can find rather than submitting again. A `PAUSED` batch is reported with how to buy
  credits, never resumed.
- `nxis publish`: make generated data live. Like `autofill submit`, it asks first, showing how
  many records would go live (`--yes` skips the question; without a terminal it exits 2 with the
  count). `--dry-run` only counts what would publish.
- A test that fails when the server's recorded tool schemas no longer match the definitions, and
  `scripts/record-tools.mjs` to re-record them.
- `nxis sites create|list|use|verify|name|list-in-app|tag`: the site steps of onboarding as
  commands. `create` saves the new site as current and names it with `--name`; `verify --token`
  returns the META tag (`--json`: `tag`, `name`, `content`); `verify --check` exits `2`
  (`site_not_verified`, with the verifier's reason) until the tag is live in production, and
  also exits `2` (`site_unreachable`) when the site cannot be fetched at all;
  `list-in-app --preview` shows how the NxisAI app would list the site without changing anything.
- A domain in `--site` or `nxis sites use` that matches no site's host exactly now finds a site
  that differs only by a leading `www.`; two or more matches are `site_ambiguous`, with the
  candidates.
- `nxis mcp public on|off` and `nxis mcp settings [--set key=value …]`: the site's MCP server,
  public or not, and its settings (`public`, `listed_in_app`, `on_page_agent`). On a site whose
  MCP server was never set up, `mcp settings` says so (`configured: false`) and shows the
  defaults; reading creates nothing.
- `nxis actions bind <action|default> --webhook <url> | --gateway | --self-page`: where an action's
  submissions go. A new webhook's signing secret is shown once, and never traced.
- `nxis actions on|off`: turn the site's action tools on or off without touching the routes; every
  binding, override and webhook signing secret is kept. `on` with nothing bound exits `2`
  (`nothing_bound`) with what to bind first; an unverified site exits `2` (`site_not_verified`).
- `nxis discovery files [--write] [--out <dir>]`: the site's discovery documents, printed, or merged
  into the project's public root, printing a diff of what changed (`--dry-run` prints it without
  writing). Existing entries, titles and sections are kept; `ai-catalog.json` and `llms.txt` are
  never overwritten; a second run changes nothing.
- `nxis types` and `nxis query <type> [--text …] [--filter path=op:value …] [--limit n]`: the
  site's published records, read from its own public MCP endpoint. For `eq`, `ne` and `in`, which
  the server matches only against a stored value of the same JSON type, an unquoted number or
  boolean is sent as the field is stored: one read of a few records that have the field decides
  (text if any holds text), and `filter_types` in the output says what it found. A quoted value is
  always text; the range operators need no read.
- `nxis mcp serve`: the onboarding tools as a local MCP server on stdio, under the same name
  (`nxis-onboarding`), tool names and schemas as the remote one. It runs each call with the CLI's
  sign-in and keychain key, takes `--org`, `--site` and `--api` as defaults, returns failures as
  `isError` results with the `--json` error object, and keeps stdout for the protocol alone.
- `nxis autofill submit` finds the batch a lost submit started. When the submit does not answer,
  the CLI lists the site's latest batches once (a read; it never submits again). A batch that
  started after the submit was sent, allowing a minute of clock skew, is reported as the one it
  started (`batch_id`, `batch`) and saved, so `nxis autofill status --wait` follows it. It still
  exits `2` (`submit_unconfirmed`). A server that cannot list batches gets the previous report.
- `nxis autofill status --recent`, and `autofill status` with no batch saved, list the site's
  latest batches, newest first.

### Changed
- The CLI's first runtime dependencies: `@modelcontextprotocol/sdk` and `zod`, both MIT.
- **`nxis mcp install` now installs the local server by default (`--stdio`)**: the agent's config
  gets the command `nxis mcp serve` (the installed `nxis` by its absolute path, else
  `npx -y @nxisai/cli@<version> mcp serve`, pinned to the version that ran the install) and no
  key, and no key is minted. `--remote` keeps the previous behaviour: mint a key and write the
  endpoint's URL and key. `--force` replaces an entry written by either.
- **A project `.mcp.json` is never committed**, since it can hold credentials. Whenever
  `mcp install` writes one, it adds `.mcp.json` to `.gitignore` unless git already ignores it, and
  reports it (`gitignored` in the JSON). It no longer refuses a not-yet-ignored `.mcp.json` for
  `--remote`; it ignores it instead. A `.mcp.json` git already tracks gets no key
  (`mcp_json_tracked`, exit 2, before a key is minted), and an entry without one comes with a
  warning: untrack it with `git rm --cached .mcp.json` and rotate any key committed in it.
  `--dry-run` writes nothing and says what would change.

### Fixed
- `nxis login`: when the sign-in is refused, the message gives Auth0's reason (a cancelled
  prompt, a refusing rule, an application that may not request the API) instead of always
  saying it was declined in the browser.
- `nxis types` and `nxis query`: when the site's own MCP endpoint refuses the request (401 or
  403), the CLI exits `2` with `site_mcp_not_public` and says to run `nxis mcp public on`, instead
  of `key_refused` sending you to `nxis login` for a key it never sent. The provisioning endpoint,
  which does get a key, still reports `key_refused`. `scripts/record-tools.mjs` says the same.

## [0.1.0-beta.0] - 2026-10-19

The first release. It rehearses the release pipeline and is not published to npm; `0.1.0-beta.2`
is the first version on npm.

### Added
- `nxis signup`: sign in, create or reuse an organization, and list the plans available.
- `nxis login` (device code, or `--web` for a browser redirect), `logout`, `whoami` and `status`.
- `nxis plans` and `nxis subscribe <tier>`: activate a free plan, or pay for a paid one and wait.
- `nxis credits`, `credits packs` and `credits buy <sku>`: the balance, and top-ups once a plan is
  active.
- `nxis orgs create | list | use | update`.
- `nxis mcp install`: issue an MCP key and write it into Claude Code, Cursor or `.mcp.json`,
  showing only a preview of it.
- `--json` on every command, with a stable `reason` on failure, and exit codes an agent can act
  on: `0` done, `2` needs the user, `3` not authorized, `1` failed.
- `--verbose` prints every request with credentials removed; `--dry-run` shows a change without
  making it.

### Security
- `nxis mcp install` no longer writes the MCP key into a file git would commit. Claude Code is
  configured at local scope, and `.mcp.json` is only written where git ignores it.
- Stored credentials are only sent to the services they were obtained for, and plain `http` is
  accepted for this machine only. `--api production` forgets a saved `--api`.
- Only `https` links are opened, and never through `cmd` on Windows. Links open in WSL.
- Keychain credentials are written through stdin, not the command line.
- Files holding a key or tokens are left readable by their owner only, even if they existed.
- `login --web` ignores callbacks without its own state, and control characters are stripped
  from server messages.
