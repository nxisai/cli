/**
 * `nxis login` — device flow by default, loopback PKCE with --web.
 *
 * On NxisAI's issuer, `--web` opens the same device page in the browser and waits, as the
 * loopback flow isn't offered there yet; on Auth0 it is loopback PKCE as before.
 *
 * @remarks
 * The device code is what an agent can safely relay: a URL and eight characters, neither of
 * which is a credential. The agent reads them off stdout and tells the user; the user checks
 * the code on the page matches the one in the terminal, which is what makes this resistant to
 * a relayed-link attack.
 */

import { loginViaBrowser, pollForDeviceToken, requestDeviceCode, type SignInCredentials } from "../auth.js";
import { getAccount } from "../api/accounts.js";
import { openUrl } from "../browser.js";
import type { Ctx } from "../context.js";
import { saveCredentials } from "../credentials.js";
import { needsUser } from "../errors.js";
import { bold } from "../output.js";
import { refreshAccessToken } from "../auth.js";
import { accountIdFromClaims, decodeJwt, emailFromClaims } from "../tokens.js";

/** Arguments for `nxis login`. */
export interface LoginArgs {
  web?: boolean;
}

/**
 * Runs `nxis login`.
 *
 * @remarks
 * On a first-ever sign-in the token can be issued before the account claim is attached, so a
 * token without the claim is refreshed once.
 *
 * @throws CliError `no_account_claim` (exit 2) when the claim is still missing after a refresh.
 */
export async function cmdLogin(ctx: Ctx, args: LoginArgs): Promise<void> {
  const { io } = ctx;
  const creds = args.web && ctx.config.auth.issuer === "auth0" ? await loginViaBrowser(ctx.config) : await deviceLogin(ctx);
  const { accountId, email, newAccount } = await completeSignIn(ctx, creds);

  io.emit(
    { ok: true, account_id: accountId, email, new_account: newAccount },
    () => `Signed in${email ? ` as ${bold(email)}` : ""}.`,
  );
}

/** Who signed in. */
export interface SignedIn {
  accountId: string;
  email: string | null;
  newAccount: boolean;
}

/**
 * Finishes a sign-in: picks up the account claim if the first token lacks it, and stores the
 * credentials.
 *
 * @remarks
 * Only Auth0 can issue a first token without the account claim: NxisAI's issuer creates the
 * account before it signs anything, so its sign-ins skip the refresh, and say themselves whether
 * the account is new. Its tokens carry no email, so the account's profile supplies it.
 *
 * @throws CliError `no_account_claim` (exit 2) when the claim is still missing after a refresh.
 */
export async function completeSignIn(ctx: Ctx, first: SignInCredentials): Promise<SignedIn> {
  const { newAccount: issuerSaysNew, ...stored } = first;
  let creds = stored;
  let claims = decodeJwt(creds.accessToken);
  let accountId = accountIdFromClaims(claims);

  let newAccount = issuerSaysNew ?? false;
  if (!accountId && creds.refreshToken && creds.issuer !== "nxis") {
    ctx.io.note("Finishing account setup…");
    creds = await refreshAccessToken(ctx.config, creds.refreshToken);
    claims = decodeJwt(creds.accessToken);
    accountId = accountIdFromClaims(claims);
    newAccount = accountId !== null;
  }

  saveCredentials(creds);

  if (!accountId) {
    throw needsUser(
      "Signed in, but no NxisAI account is attached to this login. Run `nxis login` again; " +
        "if this keeps happening, contact NxisAI support.",
      "no_account_claim",
    );
  }
  let email = emailFromClaims(claims);
  if (!email && creds.issuer === "nxis") {
    email = (await getAccount(ctx.config, creds.accessToken, accountId).catch(() => null))?.email ?? null;
  }
  return { accountId, email, newAccount };
}

/**
 * Signs in with the device flow.
 *
 * @remarks
 * The URL and code are printed before a browser is opened, whether or not opening works. In a
 * container there is no browser, and the URL on screen is the entire mechanism.
 */
async function deviceLogin(ctx: Ctx) {
  const { config, io } = ctx;
  const grant = await requestDeviceCode(config);
  const url = grant.verification_uri_complete ?? grant.verification_uri;

  io.note("");
  io.note(`  Open ${bold(grant.verification_uri)}`);
  io.note(`  Enter the code ${bold(grant.user_code)}`);
  io.note("");
  io.note("Waiting for you to finish in the browser…");

  openUrl(url);

  return pollForDeviceToken(config, grant, (elapsed) => {
    if (elapsed > 0 && Math.round(elapsed / 1000) % 30 === 0) {
      io.note(`Still waiting — the code ${grant.user_code} is good for a few more minutes.`);
    }
  });
}
