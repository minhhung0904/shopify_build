/**
 * Per-shop platform tokens.
 *
 * Each merchant pastes their own integration token on the settings page, so a
 * token is scoped to one shop and is stored encrypted.
 */
import { getDb } from "./mongo.server";
import { decrypt, encrypt } from "./crypto.server";

const COLLECTION = "platform_credentials";

async function getCollection() {
  const db = await getDb();
  const collection = db.collection(COLLECTION);
  await collection.createIndex({ shop: 1 }, { unique: true });
  return collection;
}

/** Returns the decrypted token, or null when the shop hasn't connected yet. */
export async function getToken(shop) {
  const collection = await getCollection();
  const record = await collection.findOne({ shop });
  if (!record?.token) return null;

  try {
    return decrypt(record.token);
  } catch (error) {
    // Wrong/rotated ENCRYPTION_KEY, or a corrupted record. Treat as not
    // connected rather than crashing the webhook.
    console.error(`Could not decrypt token for ${shop}: ${error.message}`);
    return null;
  }
}

/** Safe for the UI: says whether a token exists and shows only its last 4 chars. */
export async function getConnection(shop) {
  const collection = await getCollection();
  const record = await collection.findOne({ shop });
  if (!record) return { connected: false, storeId: null, storeName: null };

  return {
    connected: true,
    hint: record.hint ?? null,
    connectedAt: record.connectedAt ?? null,
    storeId: record.storeId ?? null,
    // The Sellfern store name orders are filed under; null until the merchant sets it.
    storeName: record.storeName ?? null,
  };
}

/**
 * The Sellfern store to file this shop's orders under, or null when the merchant
 * hasn't set one (the platform then maps by shop domain, creating a store if needed).
 *
 * `id` is null for shops that typed a store name before stores were picked by id.
 * Their orders must keep going out under that name until they pick a store.
 */
export async function getStore(shop) {
  const collection = await getCollection();
  const record = await collection.findOne({ shop });
  if (!record?.storeName) return null;
  return {
    id: record.storeId ? String(record.storeId) : null,
    name: String(record.storeName),
  };
}

export async function saveStore(shop, store) {
  const collection = await getCollection();
  await collection.updateOne(
    { shop },
    { $set: { storeId: String(store.id), storeName: String(store.name) } },
    { upsert: true },
  );
}

export async function clearStore(shop) {
  const collection = await getCollection();
  await collection.updateOne(
    { shop },
    { $set: { storeId: null, storeName: null } },
    { upsert: true },
  );
}

export async function saveToken(shop, token) {
  const collection = await getCollection();
  await collection.updateOne(
    { shop },
    {
      $set: {
        token: encrypt(token),
        // Enough for a merchant to tell which token this is, useless to a thief.
        hint: token.slice(-4),
        connectedAt: new Date(),
      },
    },
    { upsert: true },
  );
}

export async function deleteToken(shop) {
  const collection = await getCollection();
  await collection.deleteOne({ shop });
}
