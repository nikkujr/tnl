import { Router } from "express";
import { db } from "../../database/connection.js";
import { authenticate, authorize } from "../../shared/auth.js";

const router = Router();
const limit = 100;

router.get("/", authenticate, authorize("ADMIN"), async (_req, res) => {
  const [rows] = await db.query(
    `SELECT CONCAT(area, '-', eventId) id, CAST(actorId AS CHAR) actorId,
       actorName, actorRole, area, action, recordId, occurredAt
     FROM (
       (SELECT id eventId, actor_id actorId, actor_name actorName, actor_role actorRole,
           'SESSION' area, action, NULL recordId, created_at occurredAt
        FROM staff_session_events ORDER BY created_at DESC, id DESC LIMIT ?)
       UNION ALL
       (SELECT e.id, e.actor_id, u.full_name, u.role, 'ORDER', e.type,
           CAST(e.order_id AS CHAR), e.created_at
        FROM order_events e JOIN users u ON u.id = e.actor_id
        ORDER BY e.created_at DESC, e.id DESC LIMIT ?)
       UNION ALL
       (SELECT m.id, m.actor_id, u.full_name, u.role, 'INVENTORY', m.type,
           CAST(m.product_id AS CHAR), m.created_at
        FROM inventory_movements m JOIN users u ON u.id = m.actor_id
        ORDER BY m.created_at DESC, m.id DESC LIMIT ?)
     ) activity
     ORDER BY occurredAt DESC, eventId DESC, area LIMIT ?`,
    [limit, limit, limit, limit],
  );
  res.set("Cache-Control", "no-store").json({ data: rows });
});

export default router;
