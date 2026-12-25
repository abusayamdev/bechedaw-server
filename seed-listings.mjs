// Temporary demo seed (deleted after use): categories + 3 approved listings.
import "dotenv/config";
import { MongoClient } from "mongodb";

const base = "http://localhost:4000";
const origin = "http://localhost:3000";

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db(process.env.MONGODB_DB);

const catNames = ["Electronics", "Furniture", "Vehicles", "Books", "Fashion", "Home Appliances"];
let cats = await db.collection("categories").find({}).toArray();
if (cats.length === 0) {
  const now = new Date();
  await db.collection("categories").insertMany(
    catNames.map((name) => ({ name, description: `${name} listings`, image: null, isActive: true, createdAt: now, updatedAt: now })),
  );
  cats = await db.collection("categories").find({}).toArray();
}
await client.close();
const catId = (name) => String(cats.find((c) => c.name === name)._id);
console.log("CATEGORIES", cats.length);

async function signIn(email, password) {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, password }),
  });
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const tokenRes = await fetch(`${base}/api/auth/token`, { headers: { cookie, origin } });
  const { token } = await tokenRes.json();
  return token;
}

const sellerToken = await signIn("seller@bechedaw.com", "Seller123");
const adminToken = await signIn("admin@bechedaw.com", "Admin123");
console.log("TOKENS", Boolean(sellerToken), Boolean(adminToken));

const demos = [
  {
    title: "iPhone 12 (128 GB) — battery health 89%",
    description: "Used for two years, always in a case. No scratches on screen; box and cable included. Selling because of an upgrade.",
    images: ["https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=900&q=80"],
    price: 28500, categoryId: catId("Electronics"), condition: "used", location: "Dhaka",
  },
  {
    title: "Three-seat fabric sofa, freshly cleaned",
    description: "Comfortable family sofa from a smoke-free home. Selling because of a house move — buyer to arrange pickup.",
    images: ["https://images.unsplash.com/photo-1555041469-a586c61ea9bc?auto=format&fit=crop&w=900&q=80"],
    price: 18000, categoryId: catId("Furniture"), condition: "like-new", location: "Chattogram", feature: true,
  },
  {
    title: "City bicycle — serviced and road-ready",
    description: "Single-tourer bike after upgrade. New brake pads, lights included, recently tuned and ready to ride.",
    images: ["https://images.unsplash.com/photo-1485965120184-e220f721d03e?auto=format&fit=crop&w=900&q=80"],
    price: 9500, categoryId: catId("Vehicles"), condition: "refurbished", location: "Sylhet",
  },
];

for (const d of demos) {
  const { feature, ...body } = d;
  const created = await fetch(`${base}/api/v1/listings`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${sellerToken}` },
    body: JSON.stringify(body),
  });
  const createdBody = await created.json().catch(() => ({}));
  const id = createdBody?.data?._id;
  console.log("CREATE", created.status, id, createdBody?.data?.status ?? createdBody?.error?.message ?? "");
  if (!id) continue;
  const approved = await fetch(`${base}/api/v1/admin/listings/${id}/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminToken}` },
  });
  console.log("APPROVE", approved.status);
  if (feature) {
    const featured = await fetch(`${base}/api/v1/admin/listings/${id}/feature`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    console.log("FEATURE", featured.status);
  }
}

const pub = await fetch(`${base}/api/v1/listings?page=1&limit=12`);
const pubBody = await pub.json().catch(() => ({}));
console.log("PUBLIC_LIST", pub.status, "total=", pubBody?.meta?.total, (pubBody?.data ?? []).map((l) => `${l.title} [${l.categoryName}]`).join(" | "));
