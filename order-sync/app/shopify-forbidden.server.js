/**
 * Explains an HTTP 403 from the Admin API, and recovers when the cause is an old token.
 *
 * Shopify says why in the response body, but @shopify/graphql-client drops that body
 * (`"message": "GraphQL Client: Forbidden", "response": {}`). So ask once more without the
 * library and read it. Documented causes: a non-expiring offline token, or a missing scope.
 * https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens
 */
const NON_EXPIRING = "Non-expiring access tokens are no longer accepted";

async function readReason(session, apiVersion) {
  const response = await fetch(
    `https://${session.shop}/admin/api/${apiVersion}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": session.accessToken,
      },
      body: JSON.stringify({ query: "{ orders(first: 1) { nodes { id } } }" }),
      signal: AbortSignal.timeout(5000),
    },
  );
  const text = await response.text();
  let errors = null;
  try {
    errors = JSON.parse(text)?.errors;
  } catch {
    // Not JSON: report the raw text below.
  }
  const detail = (Array.isArray(errors) ? errors : [errors])
    .map((error) => (typeof error === "string" ? error : error?.message))
    .filter(Boolean)
    .join("; ");
  return {
    status: response.status,
    requestId: response.headers.get("x-request-id"),
    detail: (detail || (response.ok ? "" : text)).slice(0, 500),
  };
}

/** Returns the message to show the merchant. Never logs or returns the token. */
export async function explainForbidden({ session, sessionStorage, apiVersion }) {
  let reason;
  try {
    reason = await readReason(session, apiVersion);
  } catch (error) {
    reason = { status: null, requestId: null, detail: `could not read the reason: ${error.message}` };
  }
  console.error(
    `shopify 403 for ${session.shop}: ${JSON.stringify({
      ...reason,
      tokenExpires: session.expires ?? null,
      scope: session.scope ?? null,
    })}`,
  );

  if (reason.detail.includes(NON_EXPIRING)) {
    // Without a stored session the next request exchanges a new token, which expires
    // (expiringOfflineAccessTokens). A token without expiry is otherwise reused forever.
    await sessionStorage.deleteSession(session.id);
    return "Shopify no longer accepts this shop's old access token. It was cleared; click the button again to use a new one.";
  }

  const id = reason.requestId ? ` (request id ${reason.requestId})` : "";
  return `Shopify refused access (403): ${reason.detail || "no reason given"}${id}. Granted scopes: ${session.scope || "none"}.`;
}
