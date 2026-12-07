import type { Request, RequestHandler, Response } from "express";
import type { PoolConnection } from "mysql2/promise";
import { db } from "../../database/connection.js";
import type { SessionUser } from "../../shared/auth.js";
import type { CustomerSession } from "../customer-auth/session.js";

type Actor = Pick<SessionUser | CustomerSession, "id" | "fullName" | "role">;
type AccessAction = "SIGN_IN_FAILED" | "ACCESS_DENIED" | "SESSION_REVOKED";

export async function recordUserActivity(
  connection: Pick<PoolConnection, "execute">,
  actor: Actor,
  action: string,
  route: string | null = null,
  statusCode: number | null = null,
) {
  await connection.execute(
    `INSERT INTO user_activity_events(actor_id,actor_name,actor_role,action,request_route,status_code)
     VALUES(?,?,?,?,?,?)`,
    [actor.id, actor.fullName, actor.role, action, route, statusCode],
  );
}

export async function recordAccessEvent(
  connection: Pick<PoolConnection, "execute">,
  actor: Actor | null,
  action: AccessAction,
  route: string | null = null,
  statusCode: number | null = null,
) {
  await connection.execute(
    "INSERT INTO access_events(actor_id,actor_name,actor_role,action,request_route,status_code) VALUES(?,?,?,?,?,?)",
    [actor?.id ?? null, actor?.fullName ?? null, actor?.role ?? null, action, route, statusCode],
  );
}

const logWriteError = (error: { code?: string }) => {
  console.error("Unable to record activity", error.code ?? "UNKNOWN");
};

export const logSignInAttempt: RequestHandler = (req, res, next) => {
  const route = req.baseUrl.toLowerCase() + String(req.route.path);
  res.once("finish", () => {
    if (res.statusCode >= 400) {
      void recordAccessEvent(db, null, "SIGN_IN_FAILED", route, res.statusCode).catch(logWriteError);
    }
  });
  next();
};

const mounts = new WeakMap<Response, string>();
export const routineWrites = [
  "/api/v1/catalog/address-search", "/api/v1/notifications/read", "/api/v1/delivery/orders/%/positions",
];
const mutationMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const signOutRoutes = new Set([
  "/api/v1/auth/sign-out", "/api/v1/auth/logout", "/api/v1/customer-auth/sign-out",
]);

export function auditRequest(req: Request, res: Response, actor: Actor) {
  const tracking = mounts.has(res);
  mounts.set(res, req.baseUrl.toLowerCase());
  if (tracking) return;
  res.once("finish", () => {
    const mount = req.baseUrl.toLowerCase() || mounts.get(res) || "";
    const matchedPath: unknown = req.route?.path;
    const route = mount + (typeof matchedPath === "string" && matchedPath !== "/" ? matchedPath : "");
    // Only numeric record identifiers can supplement the route template.
    const resource = route.replace(/:([a-z][a-z0-9]*id|id)\b/gi, (parameter, key: string) => {
      const value = req.params?.[key];
      return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : parameter;
    });
    if (res.statusCode === 403) {
      void recordAccessEvent(db, actor, "ACCESS_DENIED", resource, res.statusCode).catch(logWriteError);
      return;
    }
    if (res.statusCode < 200 || res.statusCode >= 300 || !mutationMethods.has(req.method)) return;
    if (signOutRoutes.has(route) || routineWrites.some(path => {
      const [start, end] = path.split("%");
      return end === undefined ? resource === start : resource.startsWith(start!) && resource.endsWith(end);
    })) return;
    if (req.method === "DELETE" && route === "/api/v1/orders/:id") return;

    // shortcut: generic write activity follows the response, use transactional events for edits that require a durable audit trail.
    void recordUserActivity(db, actor, req.method, resource, res.statusCode).catch(logWriteError);
  });
}
