import type { PoolConnection } from "mysql2/promise";
import type { SessionUser } from "../../shared/auth.js";

export async function recordStaffSession(
  connection: Pick<PoolConnection, "execute">,
  user: Pick<SessionUser, "id" | "fullName" | "role">,
  action: "SIGNED_IN" | "SIGNED_OUT",
) {
  await connection.execute(
    "INSERT INTO staff_session_events(actor_id,actor_name,actor_role,action) VALUES(?,?,?,?)",
    [user.id, user.fullName, user.role, action],
  );
}
