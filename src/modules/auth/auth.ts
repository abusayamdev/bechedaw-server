import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";

import { config } from "../../config/env.js";
import { getDb, mongoClient } from "../../database/client.js";

/**
 * Better Auth setup. Notes for future changes:
 * - Keep `input: false` on role/sellerStatus/isBanned so clients can
 *   never set them. They are written only by our register wrapper
 *   and admin actions on the server.
 * - The JWT payload is minimised to the user id on purpose: the plugin
 *   default embeds the whole user object, which goes stale quickly.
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
  // Client and API live on different domains in production (separate
  // Vercel projects), so the session cookie must be sent cross-site.
  advanced: {
    defaultCookieAttributes:
      process.env.NODE_ENV === "production"
        ? { sameSite: "none" as const, secure: true }
        : {},
  },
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
