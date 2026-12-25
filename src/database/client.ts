import { MongoClient, type Db } from "mongodb";

import { config } from "../config/env.js";
import { logger } from "../shared/logger.js";

/**
 * One shared MongoClient for the whole server. Better Auth and the
 * repositories use the same client, which also enables MongoDB
 * transactions. Creating the client does not connect yet (lazy on first
 * operation), so /health works even before the DB is reachable.
 */
export const mongoClient: MongoClient | null = config.mongoUri
  ? new MongoClient(config.mongoUri)
  : null;

export function getDb(): Db {
  if (!mongoClient) throw new Error("MONGODB_URI is not configured");
  return mongoClient.db(config.mongoDb);
}

export async function pingDb(): Promise<boolean> {
  if (!mongoClient) return false;
  try {
    await mongoClient.db(config.mongoDb).command({ ping: 1 });
    return true;
  } catch (err) {
    logger.warn({ err }, "MongoDB ping failed");
    return false;
  }
}

export async function closeDb(): Promise<void> {
  if (!mongoClient) return;
  try {
    await mongoClient.close();
  } catch {
    // Already closed/failing — shutdown must not hang on it.
  }
}
