import { Router } from "express";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { db } from "../../database/connection.js";
import { authenticate, authorize } from "../../shared/auth.js";
import { HttpError } from "../../shared/http.js";

const router = Router();
const limit = 100;
const cursorQuery = z.string().max(48).transform((value) => value.split("/")).pipe(z.tuple([
  z.iso.datetime({ precision: 3 }),
  z.enum(["1", "2", "3", "4"]).transform(Number),
  z.string().regex(/^[1-9]\d{0,19}$/).pipe(z.string().refine((value) => BigInt(value) <= 18446744073709551615n)),
])).optional();

const sources = [
  { rank: 1, fields: `u.full_name actorName, u.role actorRole, 'INVENTORY' idPrefix, 'INVENTORY' area,
      t.type action, CAST(t.product_id AS CHAR) recordId, NULL route, NULL statusCode`,
    from: "inventory_movements t JOIN users u ON u.id=t.actor_id" },
  { rank: 2, fields: "u.full_name, u.role, 'ORDER', 'ORDER', t.type, CAST(t.order_id AS CHAR), NULL, NULL", from: "order_events t JOIN users u ON u.id=t.actor_id" },
  { rank: 3, fields: "t.actor_name, t.actor_role, 'SESSION', 'SESSION', t.action, NULL, NULL, NULL", from: "staff_session_events t" },
  { rank: 4, fields: "t.actor_name, t.actor_role, 'ACTIVITY', IF(t.status_code IS NULL, 'SESSION', 'REQUEST'), t.action, NULL, t.request_route, t.status_code", from: "user_activity_events t" },
];

interface AuditRow extends RowDataPacket {
  cursorId: string;
  sourceRank: number;
  occurredAt: Date;
}

router.get("/", authenticate, authorize("ADMIN"), async (req, res) => {
  const before = cursorQuery.safeParse(req.query.before);
  if (!before.success) throw new HttpError(400, "Invalid audit log cursor");
  const params: Array<string | number | Date> = [];
  const branches = sources.map(({ rank, fields, from }) => {
    let boundary = "";
    if (before.data) {
      const [timestamp, sourceRank, id] = before.data;
      const date = new Date(timestamp);
      const comparison = rank < sourceRank ? "<=" : "<";
      boundary = `WHERE (t.created_at < ? OR (t.created_at = ? AND t.id ${comparison} CAST(? AS UNSIGNED)))`;
      params.push(date, date, id);
    }
    params.push(limit + 1);
    return `(SELECT t.id eventId, ${rank} sourceRank, t.actor_id actorId, ${fields}, t.created_at occurredAt FROM ${from}
      ${boundary} ORDER BY t.created_at DESC, t.id DESC LIMIT ?)`;
  });
  params.push(limit + 1);
  const [rows] = await db.query<AuditRow[]>(
    `SELECT CONCAT(idPrefix, '-', eventId) id, CAST(actorId AS CHAR) actorId,
       actorName, actorRole, area, action, recordId, route, statusCode, occurredAt,
       CAST(eventId AS CHAR) cursorId, sourceRank
     FROM (${branches.join(" UNION ALL ")}) AS activity
     ORDER BY occurredAt DESC, eventId DESC, sourceRank DESC LIMIT ?`, params,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = last && rows.length > limit
    ? `${last.occurredAt.toISOString()}/${last.sourceRank}/${last.cursorId}` : null;
  res.set("Cache-Control", "no-store").json({
    data: page.map(({ cursorId, sourceRank, ...entry }) => entry),
    nextCursor,
  });
});

export default router;
