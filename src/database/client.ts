import { MongoClient, type Db } from "mongodb";

import { config } from "../config/env.js";
import { logger } from "../shared/logger.js";

/**
 * Single shared MongoClient (SYSTEM_ARCHITECTURE §6.1, ADR-005/006).
 * The same client instance is passed to the Better Auth MongoDB adapter
 * (transactions enabled) and used by domain repositories. Creating the
 * client does not connect — MongoDB connects lazily on first operation,
 * so /health works even before the DB is reachable.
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
