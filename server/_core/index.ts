import "dotenv/config";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { trpcServer } from "@hono/trpc-server";
import { appRouter } from "../routers";
import { restApi } from "../rest-api";
import { createContext } from "./context";
import { serveAppStorage } from "./storage";
import { getJob } from "./jobs";
import { mountClient } from "./serve";
import { env } from "./env";

const app = new Hono();

app.get("/api/health", (c) => c.json({ ok: true }));

// External REST API authenticated via owner API keys
app.route("/api/v1", restApi);

// tRPC — all app business endpoints live under /trpc
app.use(
  "/trpc/*",
  trpcServer({
    router: appRouter,
    createContext: (_opts, c) => createContext(c),
  }),
);

// Scoped per-app file storage
app.all("/app-storage/*", (c) => serveAppStorage(c));

// Platform-signed scheduled-job callback
app.post("/api/_jobs/:name", async (c) => {
  const signature = c.req.header("x-platform-signature");
  if (!signature) {
    return c.text("unauthorized (job callback signature required — DESIGN §8.4)", 401);
  }
  const handler = getJob(c.req.param("name"));
  if (!handler) return c.text("no such job", 404);
  try {
    await handler();
    return c.json({ ok: true });
  } catch (err) {
    console.error(`[jobs] "${c.req.param("name")}" failed`, err);
    return c.text("job failed", 500);
  }
});

mountClient(app);

const port = env.isProd ? env.port : env.apiPort;
serve({ fetch: app.fetch, port });
console.log(`[server] listening on :${port} (${env.isProd ? "prod" : "dev-api"})`);
if (!process.env.VERCEL) {
  serve({
    fetch: app.fetch,
    port: Number(process.env.PORT) || 3000,
  });
}

export default app;
