import express from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { errorHandler, notFoundHandler } from "./errors";
import { loadUser, originCheck, requireAuth } from "./auth/middleware";
import { authRouter } from "./routes/auth";
import { conversationsRouter } from "./routes/conversations";
import { documentsRouter } from "./routes/documents";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  // One proxy in front of us (the Next.js server), so req.ip is the browser's IP for rate limiting.
  app.set("trust proxy", 1);

  app.use(helmet());
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());
  app.use(originCheck);
  app.use(loadUser);

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use("/auth", authRouter);
  app.use("/documents", requireAuth, documentsRouter);
  app.use("/conversations", requireAuth, conversationsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
