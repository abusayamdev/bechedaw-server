import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";

import { config } from "../../config/env.js";
import { getDb, mongoClient } from "../../database/client.js";

/**
 * Better Auth instance (latest installation docs, 2026-12-25):
 * - MongoDB adapter with the shared client (transactions on replica sets)
 * - Email/password enabled
 * - `users` collection is Better Auth's user table (modelName mapping)
 * - Privileged fields are server-owned via additionalFields `input: false`
 *   (role/sellerStatus/isBanned can never be set by a client payload)
 * - JWT plugin issues short-lived JWKS-verifiable tokens for our own APIs;
 *   payload is minimised to the subject only (ADR-004) — the plugin default
 *   embeds the whole user object, which would go stale and over-disclose.
 */
if (!mongoClient) {
  throw new Error("MONGODB_URI is required to initialise Better Auth");
}
if (!config.betterAuthSecret) {
  throw new Error("BETTER_AUTH_SECRET is required to initialise Better Auth");
}

export const auth = betterAuth({
  secret: config.betterAuthSecret,
  baseURL: config.betterAuthUrl,
  database: mongodbAdapter(getDb(), { client: mongoClient }),
  trustedOrigins: config.clientOrigin ? [config.clientOrigin] : [],
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 6,
  },
  user: {
    modelName: "users",
    additionalFields: {
      role: {
        type: ["admin", "user", "seller"],
        required: false,
        defaultValue: "user",
        input: false,
      },
      sellerStatus: {
        type: ["not_applied", "pending", "approved", "rejected"],
        required: false,
        defaultValue: "not_applied",
        input: false,
      },
      isBanned: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
      phone: { type: "string", required: false },
      address: { type: "string", required: false },
      businessName: { type: "string", required: false },
      businessDescription: { type: "string", required: false },
    },
  },
  plugins: [
    jwt({
      jwt: {
        definePayload: ({ user }) => ({
          id: user.id,
        }),
      },
    }),
  ],
});

export type Auth = typeof auth;
