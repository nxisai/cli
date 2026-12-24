/**
 * The `--help` text.
 *
 * @remarks
 * Every flag a command takes is on that command's lines, and the global flags are under
 * Options: a test reads this text against the command table in `./command-flags.ts`, both ways.
 */

export const HELP = `nxis — set up NxisAI from the terminal

Usage
  nxis <command> [options]

Getting set up
  signup [--name <name>] [--website <url>] [--dev]
                             Sign in, create an organization, and choose a plan (a terminal
                             offers the plans; --json lists them)
  login [--web]              Sign in with Google (device code; --web uses a browser redirect)
  status                     Where you are in setup — safe to run any time
  plans [--dev]              Plans available to buy; --dev lists an environment's development plans
  subscribe [<tier>]         Activate a free plan, or pay for a paid one; with no tier, a
                             terminal offers the plans to choose from
  credits                    Credit balance
  credits packs              Buyable credit packs
  credits buy <sku>          Buy a top-up (needs an active plan first)
  mcp install [--stdio] [--agent claude-code|cursor|mcp-json] [--force] [--print]
              [--toolsets <list>] [--read-only] [--allow-unconfirmed]
                             Wire the onboarding tools into your agent, as a local
                             server (\`nxis mcp serve\`) with no key in its config. --agent
                             picks the agent (default: detected), --force replaces an existing
                             entry, --print prints the config instead of installing it, and
                             --toolsets, --read-only and --allow-unconfirmed go to the server
                             it installs
  mcp install --add-toolsets <list>
                             Add toolsets to the installed server, keeping its others and
                             its other flags; says already_enabled when it lists them
  mcp install --remote       Instead, create an MCP key and wire in the remote endpoint
  mcp serve [--toolsets <list>] [--read-only] [--allow-unconfirmed]
                             Run the onboarding tools as a local MCP server on stdio. It lists
                             the toolsets named (comma-separated: core, onboarding, agents,
                             actions, connections, studio, shopify, or all; core is always
                             on; default core,onboarding, or NXIS_MCP_TOOLSETS), and
                             nxis_enable_toolsets adds more for the session; asks
                             you, through your agent, before a call that spends credits or
                             goes public, and shows you the sign-in, plan, credits, agreement
                             and scope choices there. --read-only refuses every call that may
                             change something; --allow-unconfirmed runs risky calls on the
                             agent's own approval when it can't ask you

Site data
  crawl submit [<sitemap-url>] [--wait]
                             Check the sitemap names the site's host, then crawl it
  crawl status [<sitemap-url>] [--wait]
  autofill plan [--existing import_and_complete|import|generate]
                [--media-type HTML|IMAGE|VIDEO|AUDIO] [--pattern <path>]
                             Count what structured data would cover; changes nothing
  autofill submit [--existing …] [--media-type …] [--pattern <path>] [--yes] [--wait]
                             Generate it — spends credits, asks first, submits once; with no
                             scope, a terminal offers the site's path clusters, and with too few
                             credits, the packs
  autofill status [--batch <id>] [--wait] [--recent]
                             Follow a batch; --recent lists the site's latest batches
  publish [--dry-run] [--type <schema-type>] [--yes]
                             Make generated data live — asks first (--dry-run counts it)

AI-readiness audits (free; they run in the background)
  audit run [--url <url>] [--wait] [--no-wait]
                             Check the site's discovery files, WebMCP tools, and the forms an
                             agent could act on. Starts one audit; with one already running,
                             shows that one instead
  audit status [<id>] [--wait] [--no-wait]
                             One audit (default: the newest); --wait follows it to the end
  audit list                 The site's audits, newest first
  audit report [<id>|--latest] [--pdf|--format pdf|json] [--out <path>] [--paper letter|a4]
               [--force] [--no-wait]
                             The findings of a finished audit; --pdf or --format json saves the
                             report as a file (--out: a folder or a file name; --force replaces
                             a file). Waits up to 90 seconds for a PDF, unless --no-wait

Shopify (a store connected to the site; imports run in the background)
  shopify collections [--site <id>]
                             The store's collections, with ids, handles and product counts
  shopify import plan [--collections <id,id>]
                             Count the products an import would bring in, and how long it
                             takes; changes nothing
  shopify import start [--collections <id,id>] [--wait] [--yes]
                             Start one import — asks first, starts once, answers at once.
                             With one already running, shows that one instead
  shopify import status [<import-id>] [--wait]
                             Follow an import (default: the last one started here); --wait
                             polls every 3 seconds, and closing the terminal stops nothing
  shopify import list        The site's imports from the last 7 days, newest first
  shopify import cancel <import-id> [--yes]
                             Stop an open import; products already imported are kept. Asks first
  shopify import report <import-id> [--csv] [--out <file>]
                             The products that failed, and why; --csv for the full report

Your site's MCP server, actions and discovery
  mcp public on|off          Make the site's MCP server public, or not; prints its endpoint
  mcp settings [--set key=value …]
                             Show the MCP settings, or change public, listed_in_app, on_page_agent
  actions bind <action|booking|default> --connection <name|id>
               | --webhook <url> | --gateway | --self-page
                             Route an action's submissions (reserve, quote, …, the Booking agent,
                             or every action). --webhook reuses the connection with that address,
                             or creates one named from its host
               [--supports-check[=false]] [--availability-url <url>]
                             --supports-check: the receiver answers availability checks, so
                             agents check first (Booking's open times, Quote's service area).
                             --availability-url, Booking only: where free times are read (an
                             empty value clears it)
  actions bind <action|default> --connection <name|id> --tool <tool> [--check-tool <tool>] [--arg key=value …]
                             Point an action at a Zapier or MCP server connection, with the tool
                             it runs there (for Zapier, a Zapier action's key, app:action, as
                             connections test lists it). --check-tool checks availability first
                             (for Zapier, a read action); --arg sets a fixed argument (MCP server only)
  actions bind booking --gateway calendly [--event-type <name|uri>] [--name <name>]
                             Book into a Calendly event type: approve access on Calendly in the
                             browser, choose the event type (or name it with --event-type), and
                             the Booking agent books into it. Exit 2 with event_type_not_found or
                             event_type_unbookable, and the event types there are
  actions route status|test|disconnect [booking]
                             The Booking agent's Calendly route: its account, event type and
                             status; one availability check for tomorrow (never books); or
                             disconnect it, deleting the Calendly connection nothing else uses
  actions on|off             Turn the site's action tools on or off, keeping every route
  actions policy             The rules agents follow for each action the site takes, and the
                             default: risk, which agents, the proof, when a person confirms, the
                             details sent, and one person's daily cap (20, 10 or 3 by risk)
  actions policy set <action> [--risk low|medium|high] [--agents any|allowed]
               [--proof none|email|signin|key] [--confirm never|outside-permission|always]
               [--fields name,email,phone] [--max-per-day <n>] [--reset]
                             Set one action's rule (quote, reserve … or default); what isn't
                             given stays. A change that lets more through asks first (--yes).
                             --reset goes back to the defaults for its risk
  actions agents             Allowed and blocked agents, their level, and their invalid
                             signatures in the last 7 days
  actions agents allow|block|forget <url|host>
                             Allow or block an agent (claude.ai, or a client's URL), or forget
                             it. Allowing, and forgetting a blocked agent, ask first (--yes)
  actions agents signatures [track|enforce]
                             What a request whose signed agent identity doesn't check out gets:
                             track (the default) serves it as an anonymous visitor and records
                             it; enforce turns it away. Agents that don't sign are always served.
                             No value: show the setting
  actions log [--since 7d] [--agent <host>] [--outcome committed|refused|…]
               [--signature verified|invalid|unchecked|none] [--limit <n>] [--page-token <token>]
                             Each agent's attempt to act: the agent, the person, the permission,
                             the outcome and the signature. --signature invalid: possible
                             impersonation
  actions permissions [--all]
                             What people let agents do here without asking them first, until a
                             date: the person, the agent, the actions. --all adds ended ones
  actions permissions revoke <grant>
                             End a standing permission now; the agent asks the person again
  actions revoke <person-id> [--agent <url|host>]
                             End a person's consent at this business: agents can't act for them
                             here until they allow it again. <person-id> is the person's id in
                             \`actions log\`. --agent ends only that agent's. Access already
                             granted ends within about an hour. Asks first (--yes)
  connections list           The site's connections: name, address, secret preview, who uses each
  connections create --name <name> --url <url> [--default] [--write-env <file> [--env-name <var>]]
                             A named address for agents and actions to send to; its signing
                             secret is shown once. --default makes it the site's default.
                             --write-env writes the secret into that env file (git must ignore
                             it) as NXIS_ACTION_SECRET or --env-name, and doesn't show it
  connections create --calendly [--name <name>] [--event-type <name|uri>]
                             A Calendly connection: approve access on Calendly, then choose the
                             event type visitors book. It has no address or secret
  connections create --kind mcp-server --url <url> [--name <name>] [--oauth | --token-file <file> | --token-stdin]
                             Any MCP server, yours or another company's. Signs in with OAuth 2.1
                             (approve access on the server's own page; the default) or a token,
                             read from a file, stdin or a prompt, never a flag value. Lists the
                             server's tools
  connections create --kind zapier [--name <name>] [--address-file <file> | --address-stdin]
                             Run your Zapier actions. Your Zapier MCP address holds a secret, so
                             it is read from a file, stdin or a prompt, and only its host is shown
  connections reconnect <name|id> [--oauth | --token-file <file> | --token-stdin | --address-file <file> | --address-stdin]
               [--url <url>] [--name <name>]
                             Sign a Zapier or MCP server connection in again; every action on it
                             uses the new sign-in
  connections in-actions     Servers set up inside an action, before Connections could hold
                             them. They keep working as they are
  connections move <gateway|action> [--name <name>]
                             Move one into Connections with its address and sign-in as they are,
                             and switch every action that used it. All or nothing
  connections route <booking|action|default> <name|id> [--supports-check[=false]] [--availability-url <url>]
                             Point a route at a connection: the Booking agent at a Calendly
                             connection, say. For a Zapier or MCP server connection, --tool <tool>
                             [--check-tool <tool>] [--arg key=value …], as with actions bind
  connections rotate <name|id> [--yes] [--write-env <file> [--env-name <var>]]
                             A new signing secret, shown once (or written with --write-env);
                             the old one stops working. Asks first
  connections delete <name|id> [--yes]
                             Delete one nothing uses any more. Asks first
  connections test <name|id> [--action <type>] [--turn-on-checks]
                             Send one signed check call from NxisAI to its address, and say how
                             the receiver answered: ok, signature_rejected, unreachable, timeout
                             or bad_response, whether it answers availability checks, and the
                             next step. --action quote|booking|… picks the example's action.
                             When it answers checks, --turn-on-checks turns check support on for
                             the routes that have it off (on a terminal it asks). Commits
                             nothing. Exit 2 unless ok
  discovery files [--write] [--out <dir>]
                             Print llms.txt, agents.md and the AI catalogs; --write merges them
                             into public/ or static/ (or --out), showing a diff, never overwriting
  bots check                 Whether NxisAI's tools reached the site the last time each fetched
                             it (past 30 days), or were blocked by Cloudflare
  bots allowlist [--plan free|pro|business|enterprise]
                             What to allow on your Cloudflare plan so NxisAI's tools get in;
                             every plan without --plan
  types [--limit n]          The types the site's MCP server serves, with counts
  query <type> [--text <q>] [--filter path=op:value …] [--limit n] [--exact]
               [--page-token <t>]
                             Typed records; --text is a semantic search, billed to the organization.
                             --exact leaves out the type's subtypes; --page-token reads the next page

Organizations
  orgs create --name <name> [--website <url>] [--industry <text>]
  orgs list
  orgs use <org-id|name>
  orgs update [--name <name>] [--website <url>] [--industry <text>]

Sites (the site steps of the Site Onboarding skill)
  sites create <url> [--name <name>]    Step 1: create the site and make it current
  sites list                            The organization's sites; * marks the current one
  sites use <id|domain>                 Pick the site the other commands act on
  sites verify --token                  Step 2: the META tag to deploy to production
  sites verify --check                  Step 3: check the tag is live (exit 2 until it is)
  sites name <name>                     Step 9: the name the NxisAI app lists it under
  sites list-in-app [--preview] [--off] Step 9: list it in the NxisAI app (--preview changes nothing)
  sites tag [status|issue]              After onboarding: the site tag, for a verified site
            [--domain <host>]... [--webmcp-mode browser|ssr|none]
                                        issue only: more hosts it may run on, and how WebMCP runs

Site keys (for software on the site's own server that needs one narrow write)
  keys create --scope content_gaps:report
                             A key for the current site that can only report its content gaps;
                             shown once
  keys list [--all]          The current site's keys you created; --all includes revoked ones
  keys revoke <key-id>       Revoke a key; it stops working on its next use

Hosted agents (by catalog id: page, support, quote, booking ...; changes reach the site within seconds)
  agents status              What runs on the current site: each agent, the chat's branding, the
                             kill switch, the policy version, the verified hosts, what holds
                             back going live, and any notices
  agents dpa                 The data processing agreement going live needs: its current
                             version, where to read it, and who accepted it and when
  agents dpa accept [--yes]  Accept the current version for your organization, covering all of
                             its sites, after showing it and its link; asks first (exit 2 with no
                             terminal, until --yes says the user agreed)
  agents dpa accept --site <id> --entity <name>
                             Accept it for a site that belongs to a different legal entity than
                             your organization: that entity accepts, for that site only
  agents catalog [--job <job>]... [--industry <name>]... [--readiness <r>]...
                 [--added|--not-added] [--query <words>] [--by-fit]
                             The agents NxisAI offers: fit, readiness, whether NxisAI hosts it,
                             whether the site has it, and what it still needs
  agents catalog <id>        One agent: its settings as flags with their limits, what it needs,
                             and the enable line that works
  agents enable <id> [--<setting> <value>]... [--connection <name|id>]
                             Turn an agent on (page, support, quote, booking ...), with any of its
                             settings: page|support take --label, --description, --example
                             (repeats, replaces the list) and --model, as \`agents catalog <id>\`
                             lists. --connection routes its requests (Quote, Booking); exit 2
                             connection_required lists the site's connections. A terminal first
                             offers the data processing agreement when the agents wait on it
  agents configure <id> [--<setting> <value>]... [--clear <setting>]...
                             Change an agent's settings without turning it on or off
  agents disable <id>        Turn an agent off, keeping its settings
  agents pause [<id>] [--tools] [--reason <text>]
                             Kill switch: refuse every turn, or with --tools only actions
                             (tools that change something); --reason is what visitors are told. Names one
                             agent, or with none, every hosted agent on the site
  agents resume [<id>]       Turn that agent's pause off, or with none, the site-wide one
  agents brand [--name <text>] [--logo <https url>] [--accent <#rrggbb>]
               [--privacy-url <https url>] [--clear name|logo|accent|privacy-url]...
                             The chat's look on the site: the name visitors see (at most 60
                             characters), the logo, the accent color (#rgb or #rrggbb) and the
                             privacy page; only the parts given change, --clear resets one
  agents policy set <file.json | ->
                             Replace the guardrails policy document (\`-\` reads stdin). The
                             hosted agents follow NxisAI's instructions, so it can't set
                             "systemPrompt"
  agents policy show [--instructions]
                             The policy document as stored, and the version of NxisAI's
                             instructions the on-page assistant follows; --instructions
                             prints them in full
  agents transcripts list [--limit <n>] [--page-token <t>]
                             The site's stored conversations, newest first
  agents transcripts show <id>
                             One conversation, every message in order
  agents transcripts export [--out <file>] [--format json|csv] [--force]
                             Every conversation with its messages, every page; stdout without --out
  agents transcripts delete <id> | --all [--yes]
                             Delete one conversation, or every one; asks first, cannot be undone
  agents transcripts settings [--retention-days <n>] [--dont-store | --store]
                             How long conversations are kept (1 to 3650 days), or none stored
  agents transcripts webhook set <url> [--keep-secret]
                             Send each message to a URL, signed with a new secret shown once;
                             --keep-secret changes the URL only
  agents transcripts webhook remove|status
                             Remove the webhook and its secret, or show how deliveries are going
  agents handoff discord connect [--channel <name|id>] [--label <text>]
                [--hours <spec>] [--time-zone <zone>] [--share-transcript | --no-share-transcript]
                [--no-wait] [--callback-url <url>]
                             Let the Support Agent hand visitors to your team in your Discord
                             server: prints the link that adds NxisAI's bot, waits while you add
                             it, then sets the channel (asks on a terminal). On a connected
                             server, changes the channel, label, hours or transcript sharing.
                             --callback-url finishes from the page Discord opened afterwards
  agents handoff discord status
                             Connected or not, the server and channel, label, hours, last test
  agents handoff discord test
                             Post a test message in the channel (exit 1 when it isn't sent)
  agents handoff discord disconnect [--yes]
                             Stop handing visitors to Discord; asks first

Studio (test the hosted agents as visitors get them; answers bill on the Test line, never in transcripts)
  studio start [--agent <id>] [--active <ids>] [--page <path>] [--now <time>]
               [--time-zone <zone>] [--device desktop|phone] [--draft <config.json>]
                             Start a test session and make it current: the starting agent, the
                             agents taking part (comma-separated or repeated), and the visitor's
                             page, local time and device. --draft tests unsaved agent settings
                             in this session only
  studio ask "<question>" [--session <id>]
                             Ask as the visitor; prints the answer and How it answered: searches
                             and records cited, handoffs, guardrails, tokens and time
  studio events [--after <n>] [--follow] [--session <id>]
                             The session's AG-UI events; --json prints one JSON object per line
  studio chats [--session <id>]
                             The questions asked in the session, kept 7 days
  studio sets                The site's test sets, with each one's last run
  studio set show <set>      One set's tests and their checks
  studio set create <file.json> [--name <text>]
                             A set from a JSON file of cases (question, starting_agent,
                             active_agents, visitor, checks)
  studio set update <set> <file.json> [--name <text>]
                             Replace a set's tests
  studio set delete <set> [--yes]
                             Delete a set and its results; asks first
  studio run <set> [--draft <config.json>] [--yes] [--no-wait]
                             Show the estimate, ask, run the set on NxisAI's side, and print
                             pass or fail per test with what was expected and what the agent
                             did. Exit 1 when a test fails; exit 2 confirmation_required with no
                             terminal, until --yes. --draft runs it against unsaved settings
  studio runs <set> [<run-id>]
                             The set's last runs, or one run's results
  studio compare --draft <config.json> "<question>" [--agent <id>] [--active <ids>]
                 [--page <path>] [--now <time>] [--time-zone <zone>] [--device desktop|phone]
                             Ask the live agents and the unsaved settings the same question, and
                             print both answers and their steps side by side, marking differences
  studio save-draft <config.json> --digest <digest> [--base-version <n>] [--yes]
                             Save exactly the settings that were compared (the digest compare
                             printed); asks first

Other
  whoami                     Who is signed in
  logout                     Forget stored credentials
  update [--check] [--to <version>] [--from <dir>]
                             Update nxis: in place when the installer put it there (signed
                             releases only), else the command that updates it

Options
  --json                     Machine-readable output, one object on stdout
  --verbose                  Print every request before it is sent, secrets removed
  --dry-run                  Show what would be sent, without changing anything
  --api <url>                Point at another NxisAI environment
  --org <id>                 Act on this organization instead of the saved one
  --site <id|domain>         Act on this site instead of the saved one
  --profile <name>           A name for the environment --api points at, shown by \`nxis status\`
  --no-open                  Print payment and Discord links instead of opening a browser
  --timeout <minutes>        How long to wait for a payment (default 15), a crawl (30), a batch (60),
                             a Shopify import (60), an audit (30), a Studio answer (3) or a test set's run (30)
  --yes                      Skip the confirmation (autofill submit, publish, shopify import start and
                             cancel, agents transcripts delete, agents dpa accept, agents handoff
                             discord disconnect, studio run, studio set delete, studio save-draft,
                             actions policy set, actions agents allow|forget), and ask nothing else: without it, a terminal offers
                             to sign in, buy credits, pick the pages a batch covers, or accept the
                             agreement, when a command needs it
  --help                     This text
  --version                  The version of nxis

A flag the command doesn't take is refused (exit 1, unknown_flag) before anything is sent, with
the flags it does take, closest first.

Environment
  NXIS_API                   Base URL for every service, same as --api
  NXIS_TOKEN                 Use this access token instead of signing in
  NXIS_SITES_URL             Base URL for the sites service (hosted agent settings)
  NXIS_DPA_URL               Where the data processing agreement is published (default
                             https://nxis.ai/dpa; each version at <url>/<version>)
  NXIS_NO_BROWSER=1          Print URLs instead of opening a browser
  NXIS_NO_KEYCHAIN=1         Store credentials in a file instead of the OS keychain
  NXIS_AUTH_ISSUER           Sign in with nxis (NxisAI) or auth0; default: the build's

Exit codes
  0  done     2  needs you (sign-in or payment pending)     3  not authorized     1  failed
`;
