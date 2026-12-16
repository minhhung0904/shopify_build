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
        ? `${summary} More orders remain in range — click Preview, then Sync again to continue.`
        : `${summary} Done.`;
      return { ok: failed === 0, intent, message, dateFrom, dateTo, orderView };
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
        return {
          ok: false,
          intent,
          message: "That Shopify store is no longer available. Choose another store.",
        };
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

/** "PARTIALLY_REFUNDED" -> "Partially refunded", as the Orders page writes it. */
function formatStatusLabel(status) {
  if (!status) return "—";
  const words = status.toLowerCase().split("_").join(" ");
  return words[0].toUpperCase() + words.slice(1);
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso ?? "—";
  return date
    .toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    .replaceAll(" ", "\u00a0"); // keep the date on one line in the table
}

function formatMoney(amount, currency) {
  if (amount == null) return "—";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(Number(amount));
  } catch {
    // Missing or unknown currency code.
    return `${amount} ${currency ?? ""}`.trim();
  }
}

function formatCount(count, exact) {
  return `${count.toLocaleString("en-US")}${exact ? "" : "+"}`;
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

// Side by side when the card is wide enough, stacked on a phone. Needs an
// <s-query-container> around the grid.
const wide = (columns) => `@container (inline-size > 560px) ${columns}, 1fr`;

/** One line of the Connection card: icon, title, status and what it means, then actions. */
function SettingRow({ icon, title, badge, badgeTone, description, actions }) {
  return (
    <s-query-container>
      <s-grid gridTemplateColumns={wide("1fr auto")} gap="base" alignItems="center">
        <s-grid gridTemplateColumns="auto 1fr" gap="base" alignItems="center">
          <s-box padding="small-200" background="subdued" borderRadius="base">
            <s-icon type={icon}></s-icon>
          </s-box>
          <s-stack direction="block" gap="small-400">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text type="strong">{title}</s-text>
              <s-badge tone={badgeTone}>{badge}</s-badge>
            </s-stack>
            <s-text color="subdued">{description}</s-text>
          </s-stack>
        </s-grid>
        {actions && (
          <s-stack direction="inline" gap="small-200" alignItems="center">
            {actions}
          </s-stack>
        )}
      </s-grid>
    </s-query-container>
  );
}

/** A button that posts one intent, plus any hidden fields the action needs. */
function ActionButton({ intent, fields = {}, pending, busy, children, ...button }) {
  // React 18 stringifies props on custom elements, so disabled={false} renders
  // as disabled="false" — and to a web component any present attribute counts
  // as true, which leaves the button permanently unclickable. Only pass the
  // attribute when it should actually apply. (React 19 handles this itself.)
  const state = pending ? { loading: true } : busy ? { disabled: true } : {};
  return (
    <Form method="post">
      <input type="hidden" name="intent" value={intent} />
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value ?? ""} />
      ))}
      <s-button type="submit" {...button} {...state}>
        {children}
      </s-button>
    </Form>
  );
}

function OrdersTable({ orders }) {
  return (
    <s-table variant="auto">
      <s-table-header-row>
        <s-table-header listSlot="primary">Order</s-table-header>
        <s-table-header listSlot="labeled">Date</s-table-header>
        <s-table-header listSlot="labeled">Customer</s-table-header>
        <s-table-header listSlot="labeled">Items</s-table-header>
        <s-table-header listSlot="labeled">Payment</s-table-header>
        <s-table-header listSlot="labeled">Fulfillment</s-table-header>
        <s-table-header listSlot="labeled" format="currency">
          Total
        </s-table-header>
      </s-table-header-row>
      <s-table-body>
        {orders.map((order) => (
          <s-table-row key={order.id}>
            <s-table-cell>
              <s-text type="strong">{order.name}</s-text>
            </s-table-cell>
            <s-table-cell>{formatDate(order.createdAt)}</s-table-cell>
            <s-table-cell>{order.customerName || "—"}</s-table-cell>
            <s-table-cell>
              <s-text color="subdued">{order.items || "—"}</s-text>
            </s-table-cell>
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
            <s-table-cell>{formatMoney(order.total, order.currency)}</s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

/** What the last preview found: counts, one page of orders, and the sync action. */
function PreviewResults({ result, pendingIntent, pendingDirection, busy }) {
  const { preview, page, dateFrom, dateTo, orderView } = result;
  const { orders, pageInfo, breakdown, total, totalExact, pageSize } = preview;
  // Every button replays the filter the preview ran under, so paging and sync
  // never drift from what's on screen.
  const filter = { dateFrom, dateTo, orderView };
  const pageStart = (page - 1) * pageSize + 1;
  const pageEnd = pageStart + orders.length - 1;
  const count = formatCount(total, totalExact);

  if (orders.length === 0) {
    return (
      <s-section heading="Orders found">
        <s-stack direction="block" gap="small-200" alignItems="center" padding="large">
          <s-icon type="order" tone="neutral"></s-icon>
          <s-text type="strong">No orders match</s-text>
          <s-text color="subdued">Try a wider date range or another status.</s-text>
        </s-stack>
      </s-section>
    );
  }

  return (
    <s-section heading="Orders found">
      <s-query-container>
        <s-stack direction="block" gap="base">
          <s-grid gridTemplateColumns={wide("1fr auto")} gap="base" alignItems="center">
            <s-stack direction="inline" gap="small-200" alignItems="center">
              {breakdown.map((row) => (
                <s-badge key={row.key} tone={row.key === orderView ? "info" : "neutral"}>
                  {row.label} {formatCount(row.count, row.exact)}
                </s-badge>
              ))}
            </s-stack>
            <ActionButton
              intent="sync-range"
              fields={filter}
              variant="primary"
              pending={pendingIntent === "sync-range"}
              busy={busy}
            >
              Sync {count} {total === 1 ? "order" : "orders"}
            </ActionButton>
          </s-grid>

          <OrdersTable orders={orders} />

          <s-grid gridTemplateColumns={wide("1fr auto")} gap="base" alignItems="center">
            <s-text color="subdued">
              Showing {pageStart}–{pageEnd} of {count}
            </s-text>
            <s-stack direction="inline" gap="small-200">
              {pageInfo.hasPreviousPage && (
                <ActionButton
                  intent="preview-range"
                  fields={{ ...filter, page, direction: "prev", cursor: pageInfo.startCursor }}
                  icon="chevron-left"
                  pending={pendingDirection === "prev"}
                  busy={busy}
                >
                  Previous
                </ActionButton>
              )}
              {pageInfo.hasNextPage && (
                <ActionButton
                  intent="preview-range"
                  fields={{ ...filter, page, direction: "next", cursor: pageInfo.endCursor }}
                  icon="chevron-right"
                  pending={pendingDirection === "next"}
                  busy={busy}
                >
                  Next
                </ActionButton>
              )}
            </s-stack>
          </s-grid>
        </s-stack>
      </s-query-container>
    </s-section>
  );
}

export default function Index() {
  const { connection, stores, storesError } = useLoaderData();
  const result = useActionData();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  // Only the button that was pressed shows a spinner; the others are disabled.
  const pendingIntent = busy ? (navigation.formData?.get("intent") ?? null) : null;
  const pendingDirection = busy ? (navigation.formData?.get("direction") ?? null) : null;

  const isBackfill = result?.intent === "preview-range" || result?.intent === "sync-range";
  const backfillResult = isBackfill ? result : null;
  const connectionResult = isBackfill ? null : result;
  const previewResult = result?.intent === "preview-range" && result.ok ? result : null;

  // Locked (read-only) once a store is saved, until the merchant clicks Change.
  // A remove clears the saved store, so we drop straight back to the form.
  const savedStoreAvailable = stores.some(
    (store) => String(store.id) === String(connection.storeId),
  );
  const editing =
    !connection.storeId ||
    !savedStoreAvailable ||
    result?.intent === "edit-store" ||
    (result?.intent === "save-store" && !result.ok);
  const selectedStoreId = result?.storeId ?? connection.storeId ?? stores[0]?.id ?? "";
  const orderView = backfillResult?.orderView ?? "all";

  return (
    <s-page heading="Order Sync" inlineSize="base">
      <s-section heading="Connection">
        <s-stack direction="block" gap="base">
          {/* Without this, a rejected token fails silently and looks like the
            form simply didn't do anything. */}
          {connectionResult?.message && (
            <s-banner tone={connectionResult.ok ? "success" : "critical"}>
              {connectionResult.message}
            </s-banner>
          )}

          {connection.connected ? (
            <SettingRow
              icon="connect"
              title="Sellfern account"
              badge="Connected"
              badgeTone="success"
              description={`Integration token ending in ${connection.hint}`}
              actions={
                <ActionButton
                  intent="disconnect"
                  variant="tertiary"
                  tone="critical"
                  pending={pendingIntent === "disconnect"}
                  busy={busy}
                >
                  Disconnect
                </ActionButton>
              }
            />
          ) : (
            <>
              <SettingRow
                icon="connect"
                title="Sellfern account"
                badge="Not connected"
                badgeTone="warning"
                description="Connect to start sending new orders to Sellfern. Orders placed before you connect are not sent automatically."
              />
              <Form method="post">
                <s-stack direction="block" gap="base">
                  <s-text-field
                    name="token"
                    label="Integration token"
                    details="Create one in Sellfern under Settings → API Tokens, then paste it here."
                    icon="lock"
                  />
                  <s-stack direction="inline">
                    <s-button type="submit" variant="primary" {...(busy ? { loading: true } : {})}>
                      Connect
                    </s-button>
                  </s-stack>
                </s-stack>
              </Form>
            </>
          )}

          {connection.connected && (
            <>
              <s-divider></s-divider>
              <SettingRow
                icon="store"
                title="Sellfern store"
                badge={savedStoreAvailable ? connection.storeName : "Not selected"}
                badgeTone={savedStoreAvailable ? "success" : "warning"}
                description={
                  savedStoreAvailable
                    ? "New orders are saved to this store."
                    : "Choose where new orders should be saved."
                }
                actions={
                  !editing && (
                    <>
                      <ActionButton
                        intent="edit-store"
                        pending={pendingIntent === "edit-store"}
                        busy={busy}
                      >
                        Change
                      </ActionButton>
                      <ActionButton
                        intent="remove-store"
                        variant="tertiary"
                        tone="critical"
                        pending={pendingIntent === "remove-store"}
                        busy={busy}
                      >
                        Remove
                      </ActionButton>
                    </>
                  )
                }
              />

              {editing && storesError && (
                <s-banner tone="critical">Could not load Shopify stores: {storesError}</s-banner>
              )}
              {editing && !storesError && stores.length === 0 && (
                <s-banner tone="warning">
                  No active Shopify stores were found. Create one in Sellfern under Settings →
                  Stores first.
                </s-banner>
              )}
              {editing && stores.length > 0 && (
                <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="end">
                  <Form method="post" key={selectedStoreId}>
                    <input type="hidden" name="intent" value="save-store" />
                    <s-grid gridTemplateColumns="1fr auto" gap="small-200" alignItems="end">
                      <s-select
                        name="storeId"
                        label="Shopify store"
                        value={String(selectedStoreId)}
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
                        {...(pendingIntent === "save-store"
                          ? { loading: true }
                          : busy
                            ? { disabled: true }
                            : {})}
                      >
                        Save
                      </s-button>
                    </s-grid>
                  </Form>
                  {/* Only offer Cancel when there's a saved store to fall back to. */}
                  {savedStoreAvailable && (
                    <ActionButton
                      intent="cancel-store-edit"
                      variant="tertiary"
                      pending={pendingIntent === "cancel-store-edit"}
                      busy={busy}
                    >
                      Cancel
                    </ActionButton>
                  )}
                </s-grid>
              )}
            </>
          )}
        </s-stack>
      </s-section>

      {connection.connected && savedStoreAvailable && (
        <s-section heading="Sync past orders">
          <s-query-container>
            <s-stack direction="block" gap="base">
              <s-paragraph color="subdued">
                New orders sync on their own. Use this for orders placed before you connected, or to
                retry orders that failed. Orders already synced are skipped.
              </s-paragraph>
              {backfillResult?.message && (
                <s-banner tone={backfillResult.ok ? "success" : "critical"}>
                  {backfillResult.message}
                </s-banner>
              )}
              <Form method="post">
                <input type="hidden" name="intent" value="preview-range" />
                <s-stack direction="block" gap="base">
                  <s-grid
                    gridTemplateColumns={wide("1fr 1fr 1fr auto")}
                    gap="base"
                    alignItems="end"
                  >
                    <s-date-field
                      label="From"
                      name="dateFrom"
                      defaultValue={backfillResult?.dateFrom}
                      required
                    ></s-date-field>
                    <s-date-field
                      label="To"
                      name="dateTo"
                      defaultValue={backfillResult?.dateTo}
                      required
                    ></s-date-field>
                    <s-select label="Status" name="orderView" value={orderView} key={orderView}>
                      {ORDER_VIEWS.map((view) => (
                        <s-option key={view.key} value={view.key}>
                          {view.label}
                        </s-option>
                      ))}
                    </s-select>
                    <s-button
                      type="submit"
                      variant={previewResult ? "secondary" : "primary"}
                      {...(pendingIntent === "preview-range" && !pendingDirection
                        ? { loading: true }
                        : busy
                          ? { disabled: true }
                          : {})}
                    >
                      Preview
                    </s-button>
                  </s-grid>
                  <s-text color="subdued">
                    Orders older than 60 days appear only if this app has the read_all_orders
                    permission.
                  </s-text>
                </s-stack>
              </Form>
            </s-stack>
          </s-query-container>
        </s-section>
      )}

      {connection.connected && savedStoreAvailable && previewResult && (
        <PreviewResults
          result={previewResult}
          pendingIntent={pendingIntent}
          pendingDirection={pendingDirection}
          busy={busy}
        />
      )}

      <s-stack direction="inline" justifyContent="center" padding="base">
        <s-link href="/privacy" target="_blank">
          Privacy policy
        </s-link>
      </s-stack>
    </s-page>
  );
}
