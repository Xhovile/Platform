import type { RequestHandler } from "express";
import type { IdempotencyStore } from "./contracts.js";
import {
  beginIdempotentOperation,
  completeIdempotentOperation,
  failIdempotentOperation,
  hashIdempotencyRequest,
} from "./idempotency.js";
import { IdempotencyKeyConflictError } from "./contracts.js";

export type IdempotencyMiddlewareOptions = {
  scope: string;
  store: IdempotencyStore;
  leaseDurationMs?: number;
  retentionMs?: number;
  userIdResolver?: (request: unknown) => string | undefined;
};

/**
 * Express adapter. For database-backed business mutations, prefer completing
 * the idempotency record inside the same transaction as the business write.
 */
export function createIdempotencyMiddleware(
  options: IdempotencyMiddlewareOptions,
): RequestHandler {
  return (request, response, next) => {
    void (async () => {
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
        next();
        return;
      }

      const rawKey = request.headers["idempotency-key"] ?? request.body?.idempotencyKey;
      const key = typeof rawKey === "string" ? rawKey.trim() : "";
      if (!key) {
        next();
        return;
      }

      const attachedUserId = (request as unknown as { user?: { uid?: unknown } }).user?.uid;
      const userId = options.userIdResolver
        ? options.userIdResolver(request)
        : typeof attachedUserId === "string" ? attachedUserId.trim() : "";

      if (!userId) {
        next();
        return;
      }

      const operation = await beginIdempotentOperation({
        store: options.store,
        scope: options.scope,
        key,
        userId,
        requestHash: hashIdempotencyRequest({
          method: request.method,
          path: request.path,
          body: request.body ?? null,
        }),
        leaseDurationMs: options.leaseDurationMs,
        retentionMs: options.retentionMs,
      });

      if (operation.kind === "replay") {
        response.setHeader("Cache-Control", "no-store");
        response.status(operation.status).json(operation.body);
        return;
      }

      if (operation.kind === "processing") {
        const retryAfter = Math.max(1, Math.ceil(operation.retryAfterMs / 1_000));
        response.setHeader("Retry-After", String(retryAfter));
        response.status(409).json({
          error: "This operation is already being processed. Retry with the same Idempotency-Key.",
          code: "IDEMPOTENCY_IN_PROGRESS",
          retryAfter,
        });
        return;
      }

      let finalized = false;
      const originalJson = response.json.bind(response);

      response.json = ((body: unknown) => {
        if (finalized) return originalJson(body);
        finalized = true;

        void (async () => {
          if (response.statusCode >= 200 && response.statusCode < 500) {
            await completeIdempotentOperation({
              store: options.store,
              id: operation.id,
              leaseToken: operation.leaseToken,
              status: response.statusCode,
              body,
              retentionMs: options.retentionMs,
            });
          } else {
            await failIdempotentOperation({
              store: options.store,
              id: operation.id,
              leaseToken: operation.leaseToken,
            });
          }

          originalJson(body);
        })().catch(next);

        return response;
      }) as typeof response.json;

      response.on("finish", () => {
        if (finalized) return;
        finalized = true;
        void failIdempotentOperation({
          store: options.store,
          id: operation.id,
          leaseToken: operation.leaseToken,
        }).catch(next);
      });

      next();
    })().catch((error: unknown) => {
      if (error instanceof IdempotencyKeyConflictError) {
        response.status(409).json({
          error: error.message,
          code: "IDEMPOTENCY_KEY_REUSED",
        });
        return;
      }
      next(error);
    });
  };
}
