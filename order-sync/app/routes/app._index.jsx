import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import { apiVersion, authenticate, sessionStorage } from "../shopify.server";
import { explainForbidden } from "../shopify-forbidden.server";
import { checkStore, listStores, verifyToken, PlatformError } from "../platform.server";
import { previewOrderRange, syncOrderRange } from "../backfill.server";
import { ORDER_VIEWS } from "../order-views";
import {
  deleteToken,
  getConnection,
  clearStore,
  getStore,
  getToken,
  saveStore,
  saveToken,
} from "../credentials.server";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);

  const connection = await getConnection(session.shop);
  let stores = [];
  let storesError = null;
  if (connection.connected) {
    try {
      const token = await getToken(session.shop);
      stores = token ? await listStores(token) : [];
    } catch (error) {
      storesError = error instanceof PlatformError ? error.message : "Could not load stores";
    }
  }

  return {
    connection,
    stores,
    storesError,
    shop: session.shop,
  };
};

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "preview-range" || intent === "sync-range") {
    if (!(await getStore(session.shop))?.id) {
      return { ok: false, intent, message: "Select and save a Shopify store first." };
    }
    const dateFrom = String(formData.get("dateFrom") || "").trim();
    const dateTo = String(formData.get("dateTo") || "").trim();

    if (!dateFrom || !dateTo) {
      return { ok: false, intent, message: "Pick both a start and end date." };
    }
    if (dateFrom > dateTo) {
      return { ok: false, intent, message: "Start date must be before end date." };
    }

    const orderView = String(formData.get("orderView") || "all");

    // Shopify refusing a query (throttled, over the per-query cost ceiling,
    // missing scope) surfaces as a thrown Error here. Report it instead of
    // letting it crash the route — an unhandled one renders a bare 500 with
    // no hint of what Shopify objected to. Responses are the library's own
    // re-auth redirects and must keep propagating.
    try {
      if (intent === "preview-range") {
        const cursor = formData.get("cursor") ? String(formData.get("cursor")) : null;
        const direction = formData.get("direction") === "prev" ? "prev" : "next";
        // Page number is display-only; it rides along so "Showing 21–40" stays
        // right while paging, and resets to 1 whenever the filter form is used.
        const fromPage = Number(formData.get("page")) || 1;
        const page = cursor ? (direction === "prev" ? fromPage - 1 : fromPage + 1) : 1;

        const preview = await previewOrderRange(admin, {
          from: dateFrom,
          to: dateTo,
          orderView,
          cursor,
          direction,
        });
        return { ok: true, intent, dateFrom, dateTo, orderView, page, preview };
      }

      const { scanned, synced, skipped, failed, truncated } = await syncOrderRange(
        admin,
        session.shop,
        { from: dateFrom, to: dateTo, orderView },
      );
      const summary = `Scanned ${scanned}: synced ${synced}, skipped ${skipped} already-synced, ${failed} failed.`;
      const message = truncated
        ? `${summary} More orders remain in range — click Sync again to continue.`
        : `${summary} Done.`;
      return { ok: failed === 0, intent, message };
    } catch (error) {
      if (error instanceof Response) {
        if (error.status !== 403) throw error;
        const message = await explainForbidden({ session, sessionStorage, apiVersion });
        return { ok: false, intent, message };
      }
      return { ok: false, intent, message: `Shopify rejected the request: ${error.message}` };
    }
  }

  if (intent === "disconnect") {
    await deleteToken(session.shop);
    return { ok: true, message: "Disconnected." };
  }

  // Once a store is saved the section is locked to a read-only view. These
  // intents drive it: Edit unlocks the form, Cancel re-locks it, Remove clears
  // the mapping. Edit/Cancel change no data — they just flip the view.
  if (intent === "edit-store") {
    return { ok: true, intent: "edit-store" };
  }
  if (intent === "cancel-store-edit") {
    return { ok: true, intent: "cancel-store-edit" };
  }
  if (intent === "remove-store") {
    await clearStore(session.shop);
    return { ok: true, intent: "remove-store", message: "Store selection removed." };
  }

  if (intent === "save-store") {
    const storeId = String(formData.get("storeId") || "").trim();
    const token = await getToken(session.shop);

    if (!token) {
      return { ok: false, intent, message: "Connect a token first." };
    }
    if (!storeId) {
      return { ok: false, intent, message: "Choose a Shopify store." };
    }

    try {
      const result = await checkStore(token, storeId);
      if (!result.exists || !result.store) {
        return { ok: false, intent, message: "That Shopify store is no longer available. Choose another store." };
      }
      await saveStore(session.shop, result.store);
      return {
        ok: true,
        intent,
        storeId: String(result.store.id),
        message: `Saved. Orders will sync to Shopify store "${result.store.name}".`,
      };
    } catch (error) {
      if (error instanceof PlatformError) {
        return { ok: false, intent, message: `Could not save store: ${error.message}` };
      }
      throw error;
    }
  }

  // Default: connect a token.
  const token = String(formData.get("token") || "").trim();
  if (!token) {
    return { ok: false, message: "Paste a token first." };
  }

  // Fail here rather than silently dropping orders later.
  try {
    await verifyToken(token);
  } catch (error) {
    if (error instanceof PlatformError) {
      return { ok: false, message: `Platform rejected that token: ${error.message}` };
    }
    throw error;
  }

  await saveToken(session.shop, token);
  return { ok: true, message: "Connected." };
};

/**
 * The filter a preview ran under, replayed as hidden fields by every button
 * that re-runs it — page back, page forward, and sync. Each preview response
 * echoes the filter back, so paging never drifts from what's on screen.
 */
function FilterFields({ result }) {
  return (
    <>
      <input type="hidden" name="dateFrom" value={result.dateFrom} />
      <input type="hidden" name="dateTo" value={result.dateTo} />
      <input type="hidden" name="orderView" value={result.orderView} />
    </>
  );
}

// Round icon swatch used as the visual anchor on a card — gives each card an
// identifiable accent instead of every section looking like the same flat box.
function IconBadge({ icon, tone }) {
  return (
    <s-box padding="small-200" background="subdued" borderRadius="large-100">
      <s-icon type={icon} tone={tone}></s-icon>
    </s-box>
  );
}

// Shopify's raw GraphQL enum values (e.g. PARTIALLY_REFUNDED) turned into
// merchant-facing labels, matching how the Orders page itself renders them.
function formatStatusLabel(status) {
  if (!status) return "—";
  return status
    .toLowerCase()
    .split("_")
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

function financialTone(status) {
  switch (status) {
    case "PAID":
    case "PARTIALLY_PAID":
      return "success";
    case "AUTHORIZED":
      return "info";
    case "PENDING":
      return "warning";
    case "PARTIALLY_REFUNDED":
    case "REFUNDED":
      return "caution";
    case "VOIDED":
    case "EXPIRED":
      return "critical";
    default:
      return "auto";
  }
}

function fulfillmentTone(status) {
  switch (status) {
    case "FULFILLED":
      return "success";
    case "PARTIALLY_FULFILLED":
    case "ON_HOLD":
      return "warning";
    case "SCHEDULED":
      return "info";
    case "UNFULFILLED":
    case "RESTOCKED":
      return "caution";
    default:
      return "auto";
  }
}

export default function Index() {
  const { connection, stores, storesError, shop } = useLoaderData();
  const result = useActionData();
  const navigation = useNavigation();
  const busy = navigation.state === "submitting";
  // React 18 stringifies props on custom elements, so disabled={false} renders
  // as disabled="false" — and to a web component any present attribute counts
  // as true, which leaves the button permanently unclickable. Only pass the
  // attribute when it should actually apply. (React 19 handles this itself.)
  const disabledWhenBusy = busy ? { disabled: true } : {};

  // Any store-section action result — kept out of the top-level banner and
  // shown inside the Sellfern store section instead.
  const STORE_INTENTS = [
    "save-store",
    "edit-store",
    "remove-store",
    "cancel-store-edit",
  ];
  const storeResult = result && STORE_INTENTS.includes(result.intent) ? result : null;
  const backfillResult =
    result?.intent === "preview-range" || result?.intent === "sync-range" ? result : null;
  const previewResult = result?.intent === "preview-range" && result.ok ? result : null;

  // Row range covered by the page on screen, e.g. "Showing 21–40 of 137".
  const pageStart = previewResult
    ? (previewResult.page - 1) * previewResult.preview.pageSize + 1
    : 0;
  const pageEnd = previewResult ? pageStart + previewResult.preview.orders.length - 1 : 0;

  // Locked (read-only) once a name is saved, until the merchant clicks Edit.
  // A remove clears the saved name, so we drop straight back to the form.
  const savedStoreAvailable = stores.some(
    (store) => String(store.id) === String(connection.storeId),
  );
  const editing =
    !connection.storeId ||
    !savedStoreAvailable ||
    storeResult?.intent === "edit-store" ||
    (storeResult?.intent === "save-store" && !storeResult.ok);

  const selectedStoreId = storeResult?.storeId ?? connection.storeId ?? stores[0]?.id ?? "";
  const storeBannerTone = storeResult?.ok ? "success" : "critical";

  return (
    <s-page heading="Order Sync" inlineSize="large">
      <s-section heading="Connection">
        {/* Without this, a rejected token fails silently and looks like the
            form simply didn't do anything. Store-name results carry an `intent`
            and get their own banner inside the store card below. */}
        {result?.message && !storeResult && !backfillResult ? (
          <s-banner tone={result.ok ? "success" : "critical"}>
            {result.message}
          </s-banner>
        ) : null}
        <s-grid gridTemplateColumns={connection.connected ? "1fr 1fr" : "1fr"} gap="base">
          <s-box padding="base" background="subdued" borderRadius="base" border="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <IconBadge
                  icon={connection.connected ? "check-circle" : "alert-circle"}
                  tone={connection.connected ? "success" : "warning"}
                />
                <s-stack direction="block" gap="small-100">
                  <s-text type="strong">Platform</s-text>
                  <s-badge tone={connection.connected ? "success" : "warning"}>
                    {connection.connected ? "Connected" : "Not connected"}
                  </s-badge>
                </s-stack>
              </s-stack>

              {connection.connected ? (
                <>
                  <s-text color="subdued">
                    Token ending in {connection.hint}.
                    {connection.storeId
                      ? " Shopify store selected."
                      : " Select a Shopify store to finish setup."}
                  </s-text>
                  <Form method="post">
                    <input type="hidden" name="intent" value="disconnect" />
                    <s-button type="submit" tone="critical" icon="delete" {...disabledWhenBusy}>
                      Disconnect
                    </s-button>
                  </Form>
                </>
              ) : (
                <>
                  <s-text color="subdued">
                    Orders placed before you connect are not synced.
                  </s-text>
                  <Form method="post">
                    <s-text-field
                      name="token"
                      label="Integration token"
                      details="Generate one on the platform, then paste it here."
                      icon="lock"
                    />
                    <s-button type="submit" variant="primary" icon="check-circle" {...disabledWhenBusy}>
                      {busy ? "Connecting…" : "Connect"}
                    </s-button>
                  </Form>
                </>
              )}
            </s-stack>
          </s-box>

          {connection.connected && (
            <s-box padding="base" background="subdued" borderRadius="base" border="base">
              <s-stack direction="block" gap="base">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <IconBadge icon="store" tone={savedStoreAvailable ? "success" : "info"} />
                  <s-stack direction="block" gap="small-100">
                    <s-text type="strong">Sellfern store</s-text>
                    <s-badge tone={savedStoreAvailable ? "success" : "info"}>
                      {savedStoreAvailable ? connection.storeName : "Select a Shopify store"}
                    </s-badge>
                  </s-stack>
                </s-stack>

                {editing ? (
                  <>
                    {storeResult?.message && (
                      <s-banner tone={storeBannerTone}>{storeResult.message}</s-banner>
                    )}
                    <s-text color="subdued">
                      Choose an active Shopify store from your Sellfern organization.
                      The selection is verified again when you save it.
                    </s-text>

                    {storesError && (
                      <s-banner tone="critical">
                        Could not load Shopify stores: {storesError}
                      </s-banner>
                    )}
                    {!storesError && stores.length === 0 && (
                      <s-banner tone="warning">
                        No active Shopify stores were found. Create one in Sellfern
                        Settings → Stores first.
                      </s-banner>
                    )}
                    {stores.length > 0 && (
                      <Form method="post" key={selectedStoreId}>
                        <input type="hidden" name="intent" value="save-store" />
                        <s-select
                          name="storeId"
                          label="Shopify store"
                          value={String(selectedStoreId)}
                          details={
                            connection.storeName
                              ? `Currently syncing to "${connection.storeName}".`
                              : "Select where Shopify orders should be saved."
                          }
                        >
                          {stores.map((store) => (
                            <s-option key={store.id} value={String(store.id)}>
                              {store.name}
                            </s-option>
                          ))}
                        </s-select>
                        <s-button
                          type="submit"
                          variant="primary"
                          icon="save"
                          {...disabledWhenBusy}
                        >
                          {busy ? "Saving…" : "Save store"}
                        </s-button>
                      </Form>
                    )}

                    {/* Only offer Cancel when there's a saved name to fall back to. */}
                    {connection.storeName && (
                      <Form method="post">
                        <input type="hidden" name="intent" value="cancel-store-edit" />
                        <s-button type="submit" variant="tertiary" {...disabledWhenBusy}>
                          Cancel
                        </s-button>
                      </Form>
                    )}
                  </>
                ) : (
                  <s-stack direction="inline" gap="base">
                    <Form method="post">
                      <input type="hidden" name="intent" value="edit-store" />
                      <s-button type="submit" icon="edit" {...disabledWhenBusy}>
                        Edit
                      </s-button>
                    </Form>
                    <Form method="post">
                      <input type="hidden" name="intent" value="remove-store" />
                      <s-button type="submit" tone="critical" icon="delete" {...disabledWhenBusy}>
                        Remove
                      </s-button>
                    </Form>
                  </s-stack>
                )}
              </s-stack>
            </s-box>
          )}
        </s-grid>
      </s-section>

      {connection.connected && connection.storeId && savedStoreAvailable && (
        <s-section heading="Backfill orders">
          <s-paragraph color="subdued">
            Resend orders Shopify already delivered in a date range — useful
            after connecting, or to recover a range that failed earlier.
            Ranges older than 60 days need the read_all_orders scope; without
            it Shopify silently omits those orders.
          </s-paragraph>
          {backfillResult?.message && (
            <s-banner tone={backfillResult.ok ? "success" : "critical"}>
              {backfillResult.message}
            </s-banner>
          )}
          <Form method="post">
            <input type="hidden" name="intent" value="preview-range" />
            <s-grid gridTemplateColumns="1fr 1fr" gap="base">
              <s-date-field
                label="From"
                name="dateFrom"
                defaultValue={previewResult?.dateFrom}
                required
              ></s-date-field>
              <s-date-field
                label="To"
                name="dateTo"
                defaultValue={previewResult?.dateTo}
                required
              ></s-date-field>
            </s-grid>
            <s-choice-list label="View" name="orderView" details="Same tabs as the Orders page.">
              {ORDER_VIEWS.map((view) => (
                <s-choice
                  key={view.key}
                  value={view.key}
                  selected={(previewResult?.orderView ?? "all") === view.key}
                >
                  {view.label}
                </s-choice>
              ))}
            </s-choice-list>
            <s-button type="submit" variant="primary" icon="search" {...disabledWhenBusy}>
              {busy ? "Loading…" : "Preview"}
            </s-button>
          </Form>

          {previewResult && (
            <>
              <s-divider></s-divider>

              <s-stack direction="inline" gap="base" alignItems="center">
                <s-box padding="base" background="subdued" borderRadius="base">
                  <s-stack direction="block" gap="small-100">
                    <s-text color="subdued">Matching orders</s-text>
                    <s-heading>
                      {previewResult.preview.total}
                      {previewResult.preview.totalExact ? "" : "+"}
                    </s-heading>
                  </s-stack>
                </s-box>

                <s-stack direction="inline" gap="small-200" alignItems="center">
                  {previewResult.preview.breakdown.map((row) => (
                    <s-chip key={row.key} accessibilityLabel={row.label}>
                      {row.label}: {row.count}
                      {row.exact ? "" : "+"}
                    </s-chip>
                  ))}
                </s-stack>
              </s-stack>

              {previewResult.preview.orders.length > 0 && (
                <s-table variant="auto">
                  <s-table-header-row>
                    <s-table-header listSlot="primary">Order</s-table-header>
                    <s-table-header listSlot="labeled">Date</s-table-header>
                    <s-table-header listSlot="labeled">Customer</s-table-header>
                    <s-table-header listSlot="labeled">Payment</s-table-header>
                    <s-table-header listSlot="labeled">Fulfillment</s-table-header>
                    <s-table-header listSlot="labeled">Items</s-table-header>
                    <s-table-header listSlot="labeled">Total</s-table-header>
                  </s-table-header-row>
                  <s-table-body>
                    {previewResult.preview.orders.map((order) => (
                      <s-table-row key={order.id}>
                        <s-table-cell>{order.name}</s-table-cell>
                        <s-table-cell>{order.createdAt}</s-table-cell>
                        <s-table-cell>{order.customerName ?? "—"}</s-table-cell>
                        <s-table-cell>
                          <s-badge tone={financialTone(order.financialStatus)}>
                            {formatStatusLabel(order.financialStatus)}
                          </s-badge>
                        </s-table-cell>
                        <s-table-cell>
                          <s-badge tone={fulfillmentTone(order.fulfillmentStatus)}>
                            {formatStatusLabel(order.fulfillmentStatus)}
                          </s-badge>
                        </s-table-cell>
                        <s-table-cell>{order.items}</s-table-cell>
                        <s-table-cell>
                          <s-text type="strong">
                            {order.total} {order.currency}
                          </s-text>
                        </s-table-cell>
                      </s-table-row>
                    ))}
                  </s-table-body>
                </s-table>
              )}

              {previewResult.preview.orders.length > 0 && (
                <s-stack direction="inline" gap="base" alignItems="center">
                  {previewResult.preview.pageInfo.hasPreviousPage && (
                    <Form method="post">
                      <input type="hidden" name="intent" value="preview-range" />
                      <FilterFields result={previewResult} />
                      <input type="hidden" name="page" value={previewResult.page} />
                      <input type="hidden" name="direction" value="prev" />
                      <input
                        type="hidden"
                        name="cursor"
                        value={previewResult.preview.pageInfo.startCursor ?? ""}
                      />
                      <s-button type="submit" icon="chevron-left" {...disabledWhenBusy}>
                        Previous
                      </s-button>
                    </Form>
                  )}

                  <s-text color="subdued">
                    Showing {pageStart}–{pageEnd} of {previewResult.preview.total}
                    {previewResult.preview.totalExact ? "" : "+"}
                  </s-text>

                  {previewResult.preview.pageInfo.hasNextPage && (
                    <Form method="post">
                      <input type="hidden" name="intent" value="preview-range" />
                      <FilterFields result={previewResult} />
                      <input type="hidden" name="page" value={previewResult.page} />
                      <input type="hidden" name="direction" value="next" />
                      <input
                        type="hidden"
                        name="cursor"
                        value={previewResult.preview.pageInfo.endCursor ?? ""}
                      />
                      <s-button type="submit" icon="chevron-right" {...disabledWhenBusy}>
                        Next
                      </s-button>
                    </Form>
                  )}
                </s-stack>
              )}

              {previewResult.preview.total > 0 && (
                <Form method="post">
                  <input type="hidden" name="intent" value="sync-range" />
                  <FilterFields result={previewResult} />
                  <s-button type="submit" variant="primary" icon="refresh" {...disabledWhenBusy}>
                    {busy ? "Syncing…" : `Sync ${previewResult.preview.total} order(s)`}
                  </s-button>
                </Form>
              )}
            </>
          )}
        </s-section>
      )}

      <s-section heading="Privacy" padding="base">
        <s-link href="/privacy" target="_blank">
          View our privacy policy
        </s-link>
      </s-section>
    </s-page>
  );
}
