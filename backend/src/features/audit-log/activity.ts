import type { Request, Response } from "express";
import type { PoolConnection } from "mysql2/promise";
import { db } from "../../database/connection.js";
import type { SessionUser } from "../../shared/auth.js";
import type { CustomerSession } from "../customer-auth/session.js";

type Actor = Pick<SessionUser | CustomerSession, "id" | "fullName" | "role">;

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

const mounts = new WeakMap<Response, string>();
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
    if (req.method === "POST" && res.statusCode < 300 && signOutRoutes.has(route)) return;

    // Only numeric record identifiers can supplement the route template.
    const resource = route.replace(/:([a-z][a-z0-9]*id|id)\b/gi, (parameter, key: string) => {
      const value = req.params?.[key];
      return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : parameter;
    });
    // shortcut: request logging is best effort after the response, use transactional events if every request must survive an audit-store outage.
    void recordUserActivity(db, actor, req.method, resource, res.statusCode).catch((error: { code?: string }) => {
      console.error("Unable to record user activity", error.code ?? "UNKNOWN");
    });
  });
}
