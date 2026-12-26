// Purpose: Provide pure ChatGPT sign-in helpers shared by the job worker and auth bootstrap.
// Responsibilities: Build the in-page login probe, normalize its payloads, classify ChatGPT auth page states, and derive account chooser candidate labels.
// Scope: Pure worker/auth decision logic only; browser I/O, logging, and side effects stay in run-job.mjs and auth-bootstrap.mjs.
// Usage: Imported by run-job.mjs, auth-bootstrap.mjs, and sanity tests to exercise auth classification behavior without driving a browser.
// Invariants/Assumptions: Inputs are already captured snapshots/probe results from the live browser session; outputs are deterministic and side-effect free.

import { detectProviderSignals } from "./provider-page-signals.mjs";
import { isConversationPathUrl } from "./chatgpt-flow-helpers.mjs";
import { snapshotHasUsableComposerControls } from "./chatgpt-ui-helpers.mjs";

/** @typedef {import("./auth-flow-helpers.d.mts").OracleAuthLoginProbe} OracleAuthLoginProbe */
/** @typedef {import("./auth-flow-helpers.d.mts").OracleAuthPageClassification} OracleAuthPageClassification */

/**
 * @param {unknown} result
 * @returns {OracleAuthLoginProbe}
 */
export function normalizeLoginProbeResult(result) {
  if (!result || typeof result !== "object") {
    return { ok: false, status: 0, error: "invalid-probe-result" };
  }
  const value = /** @type {Record<string, unknown>} */ (result);
  return {
    ok: value.ok === true,
    status: typeof value.status === "number" ? value.status : 0,
    pageUrl: typeof value.pageUrl === "string" ? value.pageUrl : undefined,
    domLoginCta: value.domLoginCta === true,
    onAuthPage: value.onAuthPage === true,
    error: typeof value.error === "string" ? value.error : undefined,
    bodyKeys: Array.isArray(value.bodyKeys) ? value.bodyKeys.filter((entry) => typeof entry === "string") : [],
    bodyHasId: value.bodyHasId === true,
    bodyHasEmail: value.bodyHasEmail === true,
    bodyIsAnonymous: value.bodyIsAnonymous === true,
    name: typeof value.name === "string" ? value.name : undefined,
    responsePreview: typeof value.responsePreview === "string" ? value.responsePreview : undefined,
  };
}

/**
 * The in-page `/backend-api/me` login probe that the job worker and auth bootstrap evaluate inside their async JSON script.
 * Auth bootstrap also reads the account name and a response preview, for account selection and its diagnostics.
 * @param {number} timeoutMs
 * @param {{ includeAccount?: boolean }} [options]
 * @returns {string}
 */
export function chatGptLoginProbeBody(timeoutMs, { includeAccount = false } = {}) {
  const accountState = includeAccount ? `
    let resultName = '';
    let responsePreview = '';` : "";
  const accountCapture = includeAccount ? `
              const name = typeof data.name === 'string' ? data.name.trim() : '';
              if (name) resultName = name;
              try {
                responsePreview = JSON.stringify(data).slice(0, 2000);
              } catch (_error) {
                responsePreview = '[unserializable]';
              }` : "";
  const accountResult = includeAccount ? `
      name: resultName,
      responsePreview,` : "";
  return `
    const pageUrl = typeof location === 'object' && location?.href ? location.href : null;
    const onAuthPage =
      typeof location === 'object' &&
      ((typeof location.hostname === 'string' && /^auth\.openai\.com$/i.test(location.hostname)) ||
        (typeof location.pathname === 'string' && /^\\/(auth|login|signin|log-in)/i.test(location.pathname)));

    const hasLoginCta = () => {
      const candidates = Array.from(
        document.querySelectorAll(
          [
            'a[href*="/auth/login"]',
            'a[href*="/auth/signin"]',
            'button[type="submit"]',
            'button[data-testid*="login"]',
            'button[data-testid*="log-in"]',
            'button[data-testid*="sign-in"]',
            'button[data-testid*="signin"]',
            'button',
            'a',
          ].join(','),
        ),
      );
      const textMatches = (text) => {
        if (!text) return false;
        const normalized = text.toLowerCase().trim();
        return ['log in', 'login', 'sign in', 'signin', 'continue with'].some((needle) => normalized.startsWith(needle));
      };
      for (const node of candidates) {
        if (!(node instanceof HTMLElement)) continue;
        const label =
          node.textContent?.trim() ||
          node.getAttribute('aria-label') ||
          node.getAttribute('title') ||
          '';
        if (textMatches(label)) return true;
      }
      return false;
    };

    let status = 0;
    let error = null;
    let bodyKeys = [];
    let bodyHasId = false;
    let bodyHasEmail = false;
    let bodyIsAnonymous = false;${accountState}
    try {
      if (typeof fetch === 'function') {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), ${timeoutMs});
        try {
          const response = await fetch('/backend-api/me', {
            cache: 'no-store',
            credentials: 'include',
            signal: controller.signal,
          });
          status = response.status || 0;
          const contentType = response.headers.get('content-type') || '';
          if (contentType.includes('application/json')) {
            const data = await response.clone().json().catch(() => null);
            if (data && typeof data === 'object' && !Array.isArray(data)) {
              bodyKeys = Object.keys(data).slice(0, 12);
              bodyHasId = typeof data.id === 'string' && data.id.length > 0;
              bodyIsAnonymous = typeof data.id === 'string' && data.id.startsWith('ua-');
              bodyHasEmail = typeof data.email === 'string' && data.email.includes('@');${accountCapture}
            }
          }
        } finally {
          clearTimeout(timeout);
        }
      }
    } catch (err) {
      error = err ? String(err) : 'unknown';
    }

    const domLoginCta = hasLoginCta();
    const loginSignals = domLoginCta || onAuthPage;
    return {
      ok: !loginSignals && (status === 0 || status === 200),
      status,
      pageUrl,
      domLoginCta,
      onAuthPage,
      error,
      bodyKeys,
      bodyHasId,
      bodyHasEmail,
      bodyIsAnonymous,${accountResult}
    };
  `;
}

/**
 * CDP evaluations can be interrupted by normal redirects. Do not retry arbitrary
 * protocol failures or explicitly closed/disconnected browser errors.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAuthNavigationError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/i.test(message);
}

/**
 * @param {string | undefined} name
 * @returns {string[]}
 */
export function buildAccountChooserCandidateLabels(name) {
  const normalized = typeof name === "string" ? name.trim() : "";
  if (!normalized) return [];
  const firstToken = normalized.split(/\s+/)[0] || "";
  return firstToken && firstToken !== normalized ? [normalized, firstToken] : [normalized];
}

/**
 * @param {{
 *   url: string;
 *   snapshot: string;
 *   signals: import("./provider-page-signals.d.mts").ProviderPageSignals;
 *   probe?: OracleAuthLoginProbe;
 *   allowedOrigins: readonly string[];
 *   cookieSourceLabel: string;
 *   runtimeProfileDir: string;
 *   logPath: string;
 * }} args
 * @returns {OracleAuthPageClassification}
 */
export function classifyChatAuthPage(args) {
  const detected = detectProviderSignals(args);
  const onAllowedOrigin = args.allowedOrigins.some((origin) => args.url.startsWith(origin));
  // On the start page, this composer belongs to a separate surface with other models and tools.
  const onWorkSurface = args.snapshot.includes('textbox "Work with ChatGPT"') && !isConversationPathUrl(args.url);
  const hasUsableComposer = !onWorkSurface && snapshotHasUsableComposerControls(args.snapshot);

  if (detected.challenge) {
    if (detected.challenge === "settling") {
      return { state: "unknown", message: "ChatGPT verification is still settling." };
    }
    return {
      state: "challenge_blocking",
      message:
        `ChatGPT challenge detected after syncing cookies from ${args.cookieSourceLabel}. ` +
        `The isolated oracle browser was left open on profile ${args.runtimeProfileDir}; complete the challenge there, then rerun /oracle-auth. Logs: ${args.logPath}`,
    };
  }

  if (detected.headerTooLarge) {
    return {
      state: "login_required",
      message:
        `Imported auth hit HTTP 431 during ChatGPT auth resolution, which usually means the imported cookie set is too large or stale. ` +
        `Inspect ${args.logPath}.`,
    };
  }

  if (detected.transient) {
    return { state: "transient_outage_error", message: `ChatGPT is showing a transient outage/error page. Logs: ${args.logPath}` };
  }

  // /backend-api/me also returns HTTP 200 and an id for anonymous visitors.
  // Those ua-* identities must not drive account selection or auth reloads.
  if (args.probe?.bodyIsAnonymous && (args.probe?.onAuthPage || args.probe?.domLoginCta)) {
    return {
      state: "login_required",
      message:
        `Synced cookies from ${args.cookieSourceLabel}, but ChatGPT returned an anonymous visitor session, not a signed-in account. ` +
        `Sign in to ChatGPT in the source browser profile, quit that browser, then rerun /oracle-auth. Logs: ${args.logPath}`,
    };
  }

  const probeHasAccountIdentity = !args.probe?.bodyIsAnonymous && (args.probe?.bodyHasId === true || args.probe?.bodyHasEmail === true);

  // Cloudflare can make /backend-api/me return 403 before its challenge body or
  // the authenticated composer becomes observable. Only 401 is conclusive here;
  // explicit auth-page and login-control evidence is handled below.
  if (args.probe?.status === 401) {
    return {
      state: "login_required",
      message:
        `Synced cookies from ${args.cookieSourceLabel}, but ChatGPT still rejected the session ` +
        `(status=${args.probe?.status ?? 0}); the cookie DB may be stale, from the wrong browser profile, or for an account that is logged out. ` +
        `Check auth.chromeProfile/auth.chromeCookiePath/auth.chromiumKeychain and inspect ${args.logPath}.`,
    };
  }

  if (args.probe?.onAuthPage) {
    if (probeHasAccountIdentity) {
      return {
        state: "auth_transitioning",
        message:
          `ChatGPT is on /auth/login, but /backend-api/me returned a partial authenticated session. ` +
          `Trying to drive the login resolution flow. Logs: ${args.logPath}`,
      };
    }
    return {
      state: "login_required",
      message:
        `Synced cookies from ${args.cookieSourceLabel}, but ChatGPT still rejected the session ` +
        `(status=${args.probe?.status ?? 0}); the cookie DB may be stale, from the wrong browser profile, or for an account that is logged out. ` +
        `Check auth.chromeProfile/auth.chromeCookiePath/auth.chromiumKeychain and inspect ${args.logPath}.`,
    };
  }

  if (onAllowedOrigin && args.probe?.domLoginCta && !probeHasAccountIdentity) {
    return {
      state: "login_required",
      message:
        `ChatGPT still shows public login controls after syncing cookies from ${args.cookieSourceLabel}. ` +
        `The cookie DB may be stale, from the wrong browser profile, or for an account that is logged out. ` +
        `Check auth.chromeProfile/auth.chromeCookiePath/auth.chromiumKeychain and inspect ${args.logPath}.`,
    };
  }

  if (onAllowedOrigin && (args.probe?.status === 200 || args.probe?.status === 403) && hasUsableComposer) {
    if (!args.probe?.domLoginCta) {
      return {
        state: "authenticated_and_ready",
        message: `Imported ChatGPT auth from ${args.cookieSourceLabel} into the isolated oracle profile. Logs: ${args.logPath}`,
      };
    }

    // The public logged-out composer case returned above, so a remaining visible login CTA here still has account-like probe data.
    return {
      state: "auth_transitioning",
      message:
        `ChatGPT backend probe returned account-like fields, but the shell still shows public login controls. ` +
        `Trying to resolve the account shell. Logs: ${args.logPath}`,
    };
  }

  if (onAllowedOrigin && args.probe?.ok && hasUsableComposer) {
    return {
      state: "authenticated_and_ready",
      message: `Imported ChatGPT auth from ${args.cookieSourceLabel} into the isolated oracle profile. Logs: ${args.logPath}`,
    };
  }

  if (args.url && !onAllowedOrigin) {
    return { state: "login_required", message: `Imported auth redirected away from the expected ChatGPT origin. Logs: ${args.logPath}` };
  }

  return { state: "unknown", message: `ChatGPT page state is not yet ready. Logs: ${args.logPath}` };
}
