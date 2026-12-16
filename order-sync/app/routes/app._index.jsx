import { useEffect, useState } from "react";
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
import stylesUrl from "../styles/order-sync.css?url";
import logoUrl from "../assets/sellfern-logo.webp";

export const links = () => [{ rel: "stylesheet", href: stylesUrl }];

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
    return {
      ok: true,
      intent: "remove-store",
      message: "Store removed. New orders will not sync until you choose a store.",
    };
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

// Lucide outlines, the icon set the Sellfern web app uses.
const ICONS = {
  plug: "M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z",
  store:
    "m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4M2 7h20M22 7v3a2 2 0 0 1-2 2 2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 16 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 12 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 8 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 4 12a2 2 0 0 1-2-2V7",
  search: "m21 21-4.3-4.3M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z",
  refresh:
    "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5",
  check: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 12l2 2 4-4",
  alert: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 8v4M12 16h.01",
  close: "M18 6 6 18M6 6l12 12",
  left: "m15 18-6-6 6-6",
  right: "m9 18 6-6-6-6",
  loader: "M21 12a9 9 0 1 1-6.219-8.56",
};

function Icon({ name, size = 16, className }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

function Pill({ tone, children }) {
  return <span className={`sf-pill${tone ? ` sf-pill-${tone}` : ""}`}>{children}</span>;
}

function Alert({ tone, children }) {
  return (
    <div className={`sf-alert sf-alert-${tone}`} role={tone === "critical" ? "alert" : "status"}>
      <Icon name={tone === "success" ? "check" : "alert"} />
      <div>{children}</div>
    </div>
  );
}

// Errors stay longer: they can be long, and the merchant may need to copy them.
const TOAST_MS = { success: 5000, critical: 12000 };

/**
 * Shows the message of the last action in the top right corner, then hides it.
 * Pauses while the pointer or keyboard focus is on it.
 */
function Toast({ result }) {
  const [toast, setToast] = useState(null);
  const [paused, setPaused] = useState(false);

  // Every action returns a new object, so repeating an action shows its message again.
  useEffect(() => {
    if (!result?.message) return;
    setPaused(false);
    setToast({ tone: result.ok ? "success" : "critical", message: result.message });
  }, [result]);

  useEffect(() => {
    if (!toast || paused) return undefined;
    const timer = setTimeout(() => setToast(null), TOAST_MS[toast.tone]);
    return () => clearTimeout(timer);
  }, [toast, paused]);

  return (
    // Always mounted: screen readers only announce changes inside an existing live region.
    <div className="sf sf-toast-area" aria-live="polite">
      {toast && (
        <div
          className={`sf-alert sf-alert-${toast.tone} sf-toast`}
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={() => setPaused(true)}
          onBlur={() => setPaused(false)}
        >
          <Icon name={toast.tone === "success" ? "check" : "alert"} />
          <div>{toast.message}</div>
          <button type="button" aria-label="Dismiss" onClick={() => setToast(null)}>
            <Icon name="close" />
          </button>
        </div>
      )}
    </div>
  );
}

/** Why new orders are not syncing right now, or null when they are. */
function notSyncingReason({ connection, savedStoreAvailable, storesError }) {
  const later = 'Orders placed until then can be sent later with "Sync past orders".';
  if (!connection.connected) {
    return `Connect your Sellfern account and choose a store to start. ${later}`;
  }
  // The list could not be loaded, so nothing is known about the saved store.
  if (savedStoreAvailable || storesError) return null;
  if (connection.storeId) {
    return `The store "${connection.storeName}" is no longer available in Sellfern. Choose another store. ${later}`;
  }
  // Shops that typed a store name before stores were picked by id still sync to it.
  if (connection.storeName) return null;
  return `Choose a store to start. ${later}`;
}

/** The pressed button shows a spinner; every other button is disabled meanwhile. */
function SubmitButton({ variant, icon, iconEnd, pending, busy, children }) {
  return (
    <button
      type="submit"
      className={`sf-btn${variant ? ` sf-btn-${variant}` : ""}`}
      disabled={busy}
      aria-busy={pending || undefined}
    >
      {pending ? <Icon name="loader" className="sf-spin" /> : icon && <Icon name={icon} />}
      {children}
      {iconEnd && !pending && <Icon name={iconEnd} />}
    </button>
  );
}

/** A button that posts one intent, plus any hidden fields the action needs. */
function ActionButton({ intent, fields = {}, ...button }) {
  return (
    <Form method="post">
      <input type="hidden" name="intent" value={intent} />
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value ?? ""} />
      ))}
      <SubmitButton {...button} />
    </Form>
  );
}

/** "PARTIALLY_REFUNDED" -> "Partially refunded", as the Orders page writes it. */
function formatStatusLabel(status) {
  if (!status) return "—";
  const words = status.toLowerCase().split("_").join(" ");
  return words[0].toUpperCase() + words.slice(1);
}

function formatDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso ?? "—";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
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

const FINANCIAL_TONES = {
  PAID: "success",
  PARTIALLY_PAID: "warning",
  AUTHORIZED: "info",
  PENDING: "warning",
  VOIDED: "critical",
  EXPIRED: "critical",
};

const FULFILLMENT_TONES = {
  FULFILLED: "success",
  PARTIALLY_FULFILLED: "warning",
  ON_HOLD: "warning",
  UNFULFILLED: "warning",
  SCHEDULED: "info",
};

/** One line of the Connection card: icon, title, status and what it means, then actions. */
function SettingRow({ icon, title, badge, badgeTone, description, children }) {
  return (
    <div className="sf-row">
      <div className="sf-row-icon">
        <Icon name={icon} size={20} />
      </div>
      <div className="sf-row-text">
        <div className="sf-row-title">
          {title}
          <Pill tone={badgeTone}>{badge}</Pill>
        </div>
        <p>{description}</p>
      </div>
      {children && <div className="sf-actions">{children}</div>}
    </div>
  );
}

function OrdersTable({ orders }) {
  return (
    <div className="sf-table-wrap">
      <table className="sf-table">
        <thead>
          <tr>
            <th scope="col">Order</th>
            <th scope="col">Date</th>
            <th scope="col">Customer</th>
            <th scope="col">Items</th>
            <th scope="col">Payment</th>
            <th scope="col">Fulfillment</th>
            <th scope="col">Total</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((order) => (
            <tr key={order.id}>
              <td data-label="Order" className="sf-strong sf-nowrap">
                {order.name}
              </td>
              <td data-label="Date" className="sf-nowrap">
                {formatDate(order.createdAt)}
              </td>
              <td data-label="Customer">{order.customerName || "—"}</td>
              <td data-label="Items" className="sf-muted">
                {order.items || "—"}
              </td>
              <td data-label="Payment">
                <Pill tone={FINANCIAL_TONES[order.financialStatus]}>
                  {formatStatusLabel(order.financialStatus)}
                </Pill>
              </td>
              <td data-label="Fulfillment">
                <Pill tone={FULFILLMENT_TONES[order.fulfillmentStatus]}>
                  {formatStatusLabel(order.fulfillmentStatus)}
                </Pill>
              </td>
              <td data-label="Total" className="sf-strong sf-nowrap">
                {formatMoney(order.total, order.currency)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
      <section className="sf-card">
        <div className="sf-empty">
          <h3>No orders match</h3>
          <p>Try a wider date range or another status.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="sf-card">
      <div className="sf-card-head">
        <h2>Orders found</h2>
        <ActionButton
          intent="sync-range"
          fields={filter}
          variant="primary"
          icon="refresh"
          pending={pendingIntent === "sync-range"}
          busy={busy}
        >
          Sync {count} {total === 1 ? "order" : "orders"}
        </ActionButton>
        <div className="sf-actions" style={{ flexBasis: "100%" }}>
          {breakdown.map((row) => (
            <Pill key={row.key} tone={row.key === orderView ? "current" : undefined}>
              {row.label} {formatCount(row.count, row.exact)}
            </Pill>
          ))}
        </div>
      </div>

      <OrdersTable orders={orders} />

      <div className="sf-pager">
        <span>
          {pageStart}–{pageEnd} of {count} orders
        </span>
        <div className="sf-actions">
          {pageInfo.hasPreviousPage && (
            <ActionButton
              intent="preview-range"
              fields={{ ...filter, page, direction: "prev", cursor: pageInfo.startCursor }}
              icon="left"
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
              iconEnd="right"
              pending={pendingDirection === "next"}
              busy={busy}
            >
              Next
            </ActionButton>
          )}
        </div>
      </div>
    </section>
  );
}

export default function Index() {
  const { connection, stores, storesError } = useLoaderData();
  const result = useActionData();
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const pendingIntent = busy ? (navigation.formData?.get("intent") ?? null) : null;
  const pendingDirection = busy ? (navigation.formData?.get("direction") ?? null) : null;
  const connecting = busy && Boolean(navigation.formData?.has("token"));

  const isBackfill = result?.intent === "preview-range" || result?.intent === "sync-range";
  const backfillResult = isBackfill ? result : null;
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
  const selectedStoreId = String(result?.storeId ?? connection.storeId ?? stores[0]?.id ?? "");
  const orderView = backfillResult?.orderView ?? "all";
  const notSyncing = notSyncingReason({ connection, savedStoreAvailable, storesError });

  return (
    <>
      {/* Outside s-page, whose layout would otherwise pin "fixed" to the page content. */}
      <Toast result={result} />
      <s-page heading="Order Sync" inlineSize="base">
        <div className="sf">
          <header className="sf-header">
            <img src={logoUrl} alt="Sellfern" width="360" height="113" />
            <p>Send Shopify orders to Sellfern automatically</p>
          </header>

          <section className="sf-card">
            <div className="sf-card-head">
              <h2>Connection</h2>
            </div>

            {notSyncing && (
              <Alert tone="warning">
                <strong>New orders are not syncing yet.</strong> {notSyncing}
              </Alert>
            )}

            {connection.connected ? (
              <SettingRow
                icon="plug"
                title="Sellfern account"
                badge="Connected"
                badgeTone="success"
                description={`Integration token ending in ${connection.hint}`}
              >
                <ActionButton
                  intent="disconnect"
                  variant="danger"
                  pending={pendingIntent === "disconnect"}
                  busy={busy}
                >
                  Disconnect
                </ActionButton>
              </SettingRow>
            ) : (
              <>
                <SettingRow
                  icon="plug"
                  title="Sellfern account"
                  badge="Not connected"
                  badgeTone="warning"
                  description="Paste an integration token to connect."
                />
                <div className="sf-form-panel">
                  <div className="sf-inline-form">
                    <Form method="post">
                      <label className="sf-field">
                        <span>Integration token</span>
                        <input type="text" name="token" autoComplete="off" spellCheck="false" />
                      </label>
                      <SubmitButton variant="primary" pending={connecting} busy={busy}>
                        Connect
                      </SubmitButton>
                    </Form>
                  </div>
                  <p className="sf-hint">
                    Create one in Sellfern under Settings → API Tokens, then paste it here.
                  </p>
                </div>
              </>
            )}

            {connection.connected && (
              <SettingRow
                icon="store"
                title="Sellfern store"
                badge={savedStoreAvailable ? connection.storeName : "Not selected"}
                badgeTone={savedStoreAvailable ? "current" : "warning"}
                description={
                  savedStoreAvailable
                    ? "New orders are saved to this store."
                    : !connection.storeId && connection.storeName
                      ? `New orders still go to "${connection.storeName}". Choose a store to confirm it.`
                      : "Choose where new orders should be saved."
                }
              >
                {!editing && (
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
                      variant="danger"
                      pending={pendingIntent === "remove-store"}
                      busy={busy}
                    >
                      Remove
                    </ActionButton>
                  </>
                )}
              </SettingRow>
            )}

            {connection.connected && editing && (
              <div className="sf-form-panel">
                {storesError && (
                  <Alert tone="critical">Could not load Shopify stores: {storesError}</Alert>
                )}
                {!storesError && stores.length === 0 && (
                  <Alert tone="warning">
                    No active Shopify stores were found. Create one in Sellfern under Settings →
                    Stores first.
                  </Alert>
                )}
                {stores.length > 0 && (
                  <div className="sf-inline-form">
                    <Form method="post">
                      <input type="hidden" name="intent" value="save-store" />
                      <label className="sf-field">
                        <span>Shopify store</span>
                        <select name="storeId" defaultValue={selectedStoreId} key={selectedStoreId}>
                          {stores.map((store) => (
                            <option key={store.id} value={String(store.id)}>
                              {store.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <SubmitButton
                        variant="primary"
                        pending={pendingIntent === "save-store"}
                        busy={busy}
                      >
                        Save
                      </SubmitButton>
                    </Form>
                    {/* Only offer Cancel when there's a saved store to fall back to. */}
                    {savedStoreAvailable && (
                      <ActionButton
                        intent="cancel-store-edit"
                        pending={pendingIntent === "cancel-store-edit"}
                        busy={busy}
                      >
                        Cancel
                      </ActionButton>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          {connection.connected && savedStoreAvailable && (
            <section className="sf-card">
              <div className="sf-card-head">
                <div>
                  <h2>Sync past orders</h2>
                  <p>
                    New orders sync on their own. Use this for older orders or to retry failed ones.
                    Orders already synced are skipped.
                  </p>
                </div>
              </div>
              <div className="sf-card-body">
                <Form method="post" className="sf-filter">
                  <input type="hidden" name="intent" value="preview-range" />
                  <label className="sf-field">
                    <span>From</span>
                    <input
                      type="date"
                      name="dateFrom"
                      defaultValue={backfillResult?.dateFrom}
                      required
                    />
                  </label>
                  <label className="sf-field">
                    <span>To</span>
                    <input
                      type="date"
                      name="dateTo"
                      defaultValue={backfillResult?.dateTo}
                      required
                    />
                  </label>
                  <label className="sf-field">
                    <span>Status</span>
                    <select name="orderView" defaultValue={orderView}>
                      {ORDER_VIEWS.map((view) => (
                        <option key={view.key} value={view.key}>
                          {view.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <SubmitButton
                    variant={previewResult ? undefined : "primary"}
                    icon="search"
                    pending={pendingIntent === "preview-range" && !pendingDirection}
                    busy={busy}
                  >
                    Preview
                  </SubmitButton>
                </Form>
                <p className="sf-hint">
                  Orders older than 60 days appear only if this app has the read_all_orders
                  permission.
                </p>
              </div>
            </section>
          )}

          {connection.connected && savedStoreAvailable && previewResult && (
            <PreviewResults
              result={previewResult}
              pendingIntent={pendingIntent}
              pendingDirection={pendingDirection}
              busy={busy}
            />
          )}

          <footer className="sf-footer">
            <a href="/privacy" target="_blank" rel="noreferrer">
              Privacy policy
            </a>
          </footer>
        </div>
      </s-page>
    </>
  );
}
