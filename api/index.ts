import { createApp } from '../src/app.js';

// Vercel Node.js Function entry. vercel.json rewrites everything here; the
// Express app is a standard (req, res) handler so it is exported directly.
const app = createApp();
export default app;
