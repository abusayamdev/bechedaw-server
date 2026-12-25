import { MongoClient, type Db } from "mongodb";

import { config } from "../config/env.js";
import { logger } from "../shared/logger.js";

/**
 * Single shared MongoClient (SYSTEM_ARCHITECTURE §6.1, ADR-005/006).
 * Lazy: importing this module never opens a connection — /health works
 * without a DB; /ready and repositories connect on first use.
 * Better Auth (Prompt 08) will receive this same client for transactions.
 */
let clientPromise: Promise<MongoClient> | null = null;

export function getMongoClient(): Promise<MongoClient> {
  if (!config.mongoUri) {
    return Promise.reject(new Error("MONGODB_URI is not configured"));
  }
  clientPromise ??= MongoClient.connect(config.mongoUri).catch((err: unknown) => {
    clientPromise = null;
    throw err;
  });
  return clientPromise;
}

export async function getDb(): Promise<Db> {
  const client = await getMongoClient();
  return client.db(config.mongoDb);
}

export async function pingDb(): Promise<boolean> {
  if (!config.mongoUri) return false;
  try {
    const client = await getMongoClient();
    await client.db(config.mongoDb).command({ ping: 1 });
    return true;
  } catch (err) {
    logger.warn({ err }, "MongoDB ping failed");
    return false;
  }
}

export async function closeDb(): Promise<void> {
  if (!clientPromise) return;
  const pending = clientPromise;
  clientPromise = null;
  try {
    const client = await pending;
    await client.close();
  } catch {
    // Already failing/closed — shutdown must not hang on it.
  }
}
