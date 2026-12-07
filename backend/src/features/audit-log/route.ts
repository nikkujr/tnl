import { Router, type RequestHandler } from "express";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { db } from "../../database/connection.js";
import { authenticate, authorize } from "../../shared/auth.js";
import { HttpError } from "../../shared/http.js";
import { routineWrites } from "./activity.js";

const limit = 100;
const cursor = z.string().max(48).transform(value => value.split("/")).pipe(z.tuple([
  z.iso.datetime({ precision: 3 }),
  z.enum(["1", "2", "3", "4", "5"]).transform(Number),
  z.string().regex(/^[1-9]\d{0,19}$/).pipe(z.string().refine(value => BigInt(value) <= 18446744073709551615n)),
]));
const date = z.iso.date().refine(value => value >= "2000-01-01" && value <= "2100-12-31");
const filters = z.object({
  before: cursor.optional(),
  from: date.optional(),
  to: date.optional(),
  user: z.string().trim().max(160).optional(),
  action: z.string().trim().max(80).optional(),
}).refine(({ from, to }) => !from || !to || from <= to);

interface Source {
  rank: number;
  from: string;
  prefix: string;
  area: string;
  action: string;
  actorName?: string;
  actorRole?: string;
  recordId?: string;
  route?: string;
  status?: string;
  where?: string;
}

// Archived rows keep the cursor position and public ID of the original event.
const orderHistory = {
  rank: 2, prefix: "ORDER", recordId: "t.order_id",
};

const auditSources: Source[] = [
  {
    rank: 1, from: "inventory_movements t JOIN users u ON u.id=t.actor_id",
    prefix: "INVENTORY", area: "'INVENTORY'", action: "t.type",
    actorName: "u.full_name", actorRole: "u.role", recordId: "t.product_id",
  },
  {
    ...orderHistory, from: "order_events t JOIN users u ON u.id=t.actor_id",
    area: "'ORDER'", action: "t.type", actorName: "u.full_name", actorRole: "u.role",
  },
  { ...orderHistory, from: "archived_order_audit_events t", area: "'ARCHIVED_ORDER'", action: "t.action" },
  {
    rank: 4, from: "user_activity_events t", prefix: "ACTIVITY",
    area: "IF(t.status_code IS NULL, 'ACCOUNT', 'REQUEST')", action: "t.action",
    route: "t.request_route", status: "t.status_code",
    where: "(t.status_code IS NULL AND t.action NOT IN ('SIGNED_IN', 'SIGNED_OUT')) OR " +
      "(t.status_code BETWEEN 200 AND 299 AND t.action IN ('POST', 'PUT', 'PATCH', 'DELETE')" +
      " AND " + routineWrites.map(path => "t.request_route NOT LIKE '" + path + "'").join(" AND ") + ")",
  },
];

const accessSources: Source[] = [
  {
    rank: 3, from: "staff_session_events t", prefix: "SESSION", area: "'SESSION'", action: "t.action",
  },
  {
    rank: 4, from: "user_activity_events t", prefix: "ACTIVITY", area: "'SESSION'",
    action: "IF(t.status_code = 403, 'ACCESS_DENIED', t.action)", route: "t.request_route", status: "t.status_code",
    where: "(t.status_code IS NULL AND t.action IN ('SIGNED_IN', 'SIGNED_OUT')) OR t.status_code = 403",
  },
  {
    rank: 5, from: "access_events t", prefix: "ACCESS", area: "'SESSION'", action: "t.action",
    route: "t.request_route", status: "t.status_code",
  },
];

const dayStart = (day: string) => new Date(day + "T00:00:00+08:00");
const contains = (text: string) => "%" + text.replace(/[!%_]/g, "!$&") + "%";
const stockActionLabel = `CASE t.type WHEN 'ADD' THEN 'STOCK_ADDED'
  WHEN 'DEDUCT' THEN 'STOCK_DEDUCTED' WHEN 'RESERVE' THEN 'STOCK_RESERVED'
  WHEN 'RELEASE' THEN 'STOCK_RELEASED' END`;

interface LogRow extends RowDataPacket {
  cursorId: string;
  sourceRank: number;
  occurredAt: Date;
}

function listActivity(sources: Source[]): RequestHandler {
  return async (req, res) => {
    const parsed = filters.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, "Invalid log filters or cursor");
    const { before, from, to, user, action } = parsed.data;
    const account = user?.match(/^(ADMIN|AGENT|DELIVERY|CUSTOMER)\s+#?(\d+)$/i);
    const actionCode = action?.toUpperCase().replace(/[\s-]+/g, "_");
    const params: Array<string | number | Date> = [];
    const branches = sources.map(source => {
      const {
        rank, actorName = "t.actor_name", actorRole = "t.actor_role",
        recordId = "NULL", route = "NULL", status = "NULL",
      } = source;
      const bounds = source.where ? ["(" + source.where + ")"] : [];
      if (from) {
        bounds.push("t.created_at >= ?");
        params.push(dayStart(from));
      }
      if (to) {
        bounds.push("t.created_at < ?");
        params.push(new Date(dayStart(to).getTime() + 86400000));
      }
      if (account) {
        bounds.push(`${actorRole} = ? AND CAST(t.actor_id AS CHAR) = ?`);
        params.push(account[1]!.toUpperCase(), account[2]!);
      } else if (user) {
        bounds.push(`(LOWER(COALESCE(${actorName}, 'Unverified')) LIKE ? ESCAPE '!' OR CAST(t.actor_id AS CHAR) = ?)`);
        params.push(contains(user.toLowerCase()), user.replace(/^#/, ""));
      }
      if (actionCode) {
        const match = `${source.action} LIKE ? ESCAPE '!'`;
        const pattern = contains(actionCode);
        if (rank === 1) {
          bounds.push(`(${match} OR ${stockActionLabel} LIKE ? ESCAPE '!')`);
          params.push(pattern, pattern);
        } else {
          bounds.push(match);
          params.push(pattern);
        }
      }
      if (before) {
        const [timestamp, sourceRank, id] = before;
        const endedAt = new Date(timestamp);
        const comparison = rank < sourceRank ? "<=" : "<";
        bounds.push(`(t.created_at < ? OR (t.created_at = ? AND t.id ${comparison} CAST(? AS UNSIGNED)))`);
        params.push(endedAt, endedAt, id);
      }
      params.push(limit + 1);
      const where = bounds.length ? `WHERE ${bounds.join(" AND ")}` : "";
      return `(SELECT t.id eventId, ${rank} sourceRank, t.actor_id actorId,
        ${actorName} actorName, ${actorRole} actorRole, '${source.prefix}' idPrefix,
        ${source.area} area, ${source.action} action, ${recordId} recordId,
        ${route} route, ${status} statusCode, t.created_at occurredAt
        FROM ${source.from} ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT ?)`;
    });
    params.push(limit + 1);
    const [rows] = await db.query<LogRow[]>(
      `SELECT CONCAT(idPrefix, '-', eventId) id, CAST(actorId AS CHAR) actorId, actorName, actorRole,
        area, action, CAST(recordId AS CHAR) recordId, route, statusCode, occurredAt,
        CAST(eventId AS CHAR) cursorId, sourceRank
       FROM (${branches.join(" UNION ALL ")}) activity
       ORDER BY occurredAt DESC, eventId DESC, sourceRank DESC LIMIT ?`, params,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    res.set("Cache-Control", "no-store").json({
      data: page.map(({ cursorId, sourceRank, ...entry }) => entry),
      nextCursor: last && rows.length > limit
        ? [last.occurredAt.toISOString(), last.sourceRank, last.cursorId].join("/") : null,
    });
  };
}

export const auditLogRouter = Router();
export const accessLogRouter = Router();
auditLogRouter.get("/", authenticate, authorize("ADMIN"), listActivity(auditSources));
accessLogRouter.get("/", authenticate, authorize("ADMIN"), listActivity(accessSources));
