import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import multer from "multer";
import { MAX_UPLOAD_MB, type ApiError } from "@app/shared";

/** Throw from a route to send a specific status and message to the client. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  const body: ApiError = { error: { code: "not_found", message: "Route not found" } };
  res.status(404).json(body);
};

/** Every error leaves the API in one shape: { error: { code, message } }. Internals are never sent. */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  // Failed mid-stream (e.g. a file download): headers are gone, so let Express close the connection.
  if (res.headersSent) return next(err);

  let status = 500;
  let body: ApiError = { error: { code: "internal_error", message: "Something went wrong" } };

  if (err instanceof HttpError) {
    status = err.status;
    body = { error: { code: err.code, message: err.message } };
  } else if (err instanceof ZodError) {
    status = 400;
    body = {
      error: {
        code: "validation_error",
        message: err.issues[0]?.message ?? "Invalid request",
        details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      },
    };
  } else if (err instanceof multer.MulterError) {
    status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    const message = err.code === "LIMIT_FILE_SIZE" ? `File is larger than ${MAX_UPLOAD_MB} MB` : err.message;
    body = { error: { code: "upload_error", message } };
  } else if (err?.type === "entity.too.large") {
    status = 413;
    body = { error: { code: "payload_too_large", message: "Request body too large" } };
  } else if (err?.type === "entity.parse.failed") {
    status = 400;
    body = { error: { code: "invalid_json", message: "Request body is not valid JSON" } };
  }

  if (status >= 500) {
    // Log the method and path only: never request bodies (passwords, document content).
    console.error(`[${req.method} ${req.path}]`, err);
  }
  res.status(status).json(body);
};
