# Bechedaw.com — Server (API)

Express 5 + TypeScript + MongoDB API for **Bechedaw.com**, a community buy & sell
marketplace for pre-owned goods in Bangladesh. Pairs with the Next.js client in
[`../client`](https://github.com/abusayamdev/bechedaw-client).

- **Live URL:** https://bechedaw-server-mocha.vercel.app
- **Client URL:** https://bechedaw-client-orpin.vercel.app
- **Base path:** `/api/v1` (auth: `/api/auth/*`)
- **Health checks:** `GET /health`, `GET /ready`

## Features

- **Auth & RBAC** — Better Auth (email/password) with MongoDB adapter, JWT plugin + remote JWKS verification; actor role/ban is loaded fresh from the database. Roles: `user`, `seller`, `admin`.
- **Users** — profile read/update, wishlist add/remove, buyer overview aggregation.
- **Categories** — public list/detail; admin CRUD with delete guard when listings exist.
- **Listings** — seller CRUD (approved sellers only), ImgBB image uploads, public browse with search/filter/sort/pagination, detail with view counter, wishlist endpoint; admin approve/reject/remove/feature.
- **Seller applications** — apply, track own application, admin list/approve/reject.
- **Orders** — atomic single-unit reservation (15-minute hold), price snapshot, ship/deliver/cancel; admin order list with search, status/payment/date filters and refund handling.
- **Payments (Stripe Checkout)** — server creates a hosted Checkout Session from the database order amount (`mode: "payment"`, `price_data`, idempotency key = internal transaction id), one pending attempt per order. Fulfillment runs on the browser return (session retrieved and verified server-side) and on signed webhooks (`checkout.session.completed`, async payment events, failures, `charge.refunded`), with amount/currency re-checked and conditional transitions `pending → paid/failed/refunded` (replays are no-ops). Returns honest `503 NOT_READY` when Stripe keys are missing. The previous SSLCommerz implementation is kept commented out at the top of `src/modules/payments/routes.ts`.
- **Reviews** — delivered-orders only, one review per order, public reviews endpoint, admin moderation.
- **AI shopping assistant (Gemini)** — backend-only call; retrieves real approved listings first, sends only those to Gemini, and validates returned ids; never invents listings/prices. Falls back to a plain search summary when `GEMINI_API_KEY` is absent.
- **Analytics** — MongoDB aggregation pipelines for admin, seller and buyer dashboards: monthly orders/revenue/users, popular categories (`$lookup`), status breakdowns, top listings, monthly spending, pending seller applications.
- Standard JSON envelope `{ success, data | error, meta? }`, zod validation, pino logging, CORS for the client origin.

## Tech stack

Node.js 24 · Express 5 · TypeScript · MongoDB native driver · Better Auth ·
jose (JWKS) · zod · multer · pino · Stripe Checkout.

### npm packages

Dependencies (`package.json`):

| Package | Version |
|---|---|
| `better-auth` | ^1.7.32 |
| `@better-auth/mongo-adapter` | ^1.7.32 |
| `mongodb` | ^7.10.1 |
| `express` | ^5.3.0 |
| `cors` | ^2.8.6 |
| `dotenv` | ^18.0.10 |
| `jose` | ^6.3.1 |
| `multer` | ^2.5.0 |
| `pino` | ^10.4.0 |
| `stripe` | ^23.4.0 |
| `zod` | ^4.6.7 |

Dev dependencies: `typescript` ^5.9, `tsx` ^4.23, `eslint` ^10,
`typescript-eslint`, `@types/node`, `@types/express`, `@types/cors`, `@types/multer`.

## Getting started

```bash
npm install
cp .env.example .env   # fill values (never commit .env)
npm run dev            # tsx watch on http://localhost:4000
```

### Environment variables

| Variable | Required | Notes |
|---|---|---|
| `NODE_ENV` | prod | `development` / `test` / `production` |
| `PORT` | no | default `4000` |
| `MONGODB_URI` | yes | MongoDB / Atlas connection string |
| `MONGODB_DB` | yes | database name (e.g. `bechedaw`) |
| `BETTER_AUTH_SECRET` | yes | ≥ 32 chars, high entropy |
| `BETTER_AUTH_URL` | yes | public server URL (e.g. `http://localhost:4000`), also used for Stripe success/cancel URLs |
| `CLIENT_ORIGIN` | yes | exact frontend origin for CORS / Better Auth |
| `IMGBB_API_KEY` | yes | image uploads |
| `STRIPE_SECRET_KEY` | payments | Stripe secret key (`sk_test_...` in test mode) |
| `STRIPE_WEBHOOK_SECRET` | payments | webhook endpoint secret (`whsec_...`) |
| `GEMINI_API_KEY` | AI | Google AI Studio key |
| `GEMINI_MODEL` | no | default `gemini-2.0-flash` |

Missing Stripe keys keep `/payments/checkout` at `503 NOT_READY`; missing
Gemini key makes the assistant return its plain listing summary.

### Scripts

```bash
npm run dev        # tsx watch src/server.ts
npm run lint       # eslint src
npm run typecheck  # tsc --noEmit
npm run build      # tsc -> dist/
npm run start      # node dist/server.js
```

## API overview

| Area | Routes |
|---|---|
| Auth | `POST /api/v1/auth/register`, Better Auth `/api/auth/*`, `GET /api/auth/token` |
| Users | `GET/PATCH /api/v1/users/me`, `GET /api/v1/users/me/overview`, `POST/DELETE /api/v1/users/me/wishlist/:listingId` |
| Categories | `GET /api/v1/categories`, `GET /api/v1/categories/:id` |
| Listings | `GET /api/v1/listings`, `GET /api/v1/listings/:id`, `GET /api/v1/listings/wishlist`, `GET /api/v1/listings/seller/listings`, `POST/PATCH/DELETE /api/v1/listings[/:id]` |
| Orders | `POST /api/v1/orders`, `GET /api/v1/orders/me`, `GET /api/v1/orders/sales/me`, `GET /api/v1/orders/sales/analytics`, `GET /api/v1/orders/:id`, `POST /api/v1/orders/:id/{ship,deliver,cancel}` |
| Payments | `POST /api/v1/payments/checkout`, `POST /api/v1/payments/webhook` (Stripe), `GET/POST /api/v1/payments/return/:outcome`, `GET /api/v1/payments/me` |
| Reviews | `POST /api/v1/reviews`, `GET /api/v1/reviews/me`, `GET /api/v1/reviews/public`, `GET /api/v1/reviews/listing/:id` |
| AI | `POST /api/v1/ai/chat` |
| Uploads | `POST /api/v1/uploads/images` |
| Seller apps | `POST/GET /api/v1/sellers/applications[/me]` |
| Admin | `/api/v1/admin/{analytics,users,sellers,orders,listings,categories,reviews,payments}` + seller application review |

## Stripe test setup

1. Create a test-mode account at [stripe.com](https://dashboard.stripe.com/test/apikeys) and copy the secret key into `STRIPE_SECRET_KEY` (`sk_test_...`).
2. For webhooks: run `stripe listen --forward-to localhost:4000/api/v1/payments/webhook` locally and put the printed secret in `STRIPE_WEBHOOK_SECRET`, or create an endpoint in the Dashboard pointing to `https://bechedaw-server-mocha.vercel.app/api/v1/payments/webhook` (events: `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `payment_intent.payment_failed`, `charge.refunded`).
3. Set `BETTER_AUTH_URL` to a publicly reachable server URL — Stripe needs it for a valid `success_url`/`cancel_url`. For local testing this can be localhost; the webhook itself needs the CLI or a tunnel.
4. Test cards: `4242 4242 4242 4242` (succeeds), `4000 0025 0000 3155` (3DS), `4000 0000 0000 9995` (declined), any future expiry and CVC.

The previous SSLCommerz integration is preserved, commented out, at the top of `src/modules/payments/routes.ts`.

## Demo accounts

| Role | Email | Password |
|---|---|---|
| Admin | `admin@bechedaw.com` | `Admin123` |
| Seller (approved) | `seller@bechedaw.com` | `Seller123` |
| Buyer | `buyer@bechedaw.com` | `Buyer123` |

## Deployment

1. Deploy to Render / Railway with build `npm run build`, start `npm run start`.
2. Set all environment variables above; set `NODE_ENV=production`.
3. Set `BETTER_AUTH_URL` to the deployed server URL and `CLIENT_ORIGIN` to the deployed client URL.
4. Verify `GET /health` and `GET /ready`.
