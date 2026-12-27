// Vercel serverless entry: reuse the Express app as a function handler.
// The build step compiles src/ into dist/ first (see vercel.json).
import "dotenv/config";

import { createApp } from "../dist/app.js";

const app = createApp();

export default app;
