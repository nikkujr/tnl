import "dotenv/config";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomBytes, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

test(
  "self-service accounts enforce ownership and revoke old sessions",
  { skip: process.env.TNL_INTEGRATION !== "1", timeout: 120000 },
  async (t) => {
    const schema = `tnl_test_${randomBytes(8).toString("hex")}`;
    const admin = await mysql.createConnection({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? 3306),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
    });
    let db: any, server: any;
    const original = "Original-pass-123!";
    try {
      await admin.query(`CREATE DATABASE \`${schema}\``);
      process.env.DB_NAME = schema;
      ({ db } = await import("../src/database/connection.js"));
      const sql = await readFile(
        new URL("../src/database/schema.sql", import.meta.url),
        "utf8",
      );
      for (const statement of sql
        .split(/;\s*(?:\r?\n|$)/)
        .map((s) => s.trim())
        .filter(Boolean))
        await db.query(statement);
      const { upgrade } = await import("../src/database/upgrade.js");
      await upgrade();
      await upgrade();
      const hash = await bcrypt.hash(original, 12);
      await db.execute(
        "INSERT INTO users(id,email,password_hash,full_name,role,phone) VALUES(1,'admin@example.test',?,'Admin','ADMIN',NULL),(2,'agent@example.test',?,'Agent','AGENT','09171234567'),(3,'other@example.test',?,'Other agent','AGENT','09171234568')",
        [hash, hash, hash],
      );
      await db.query(
        "INSERT INTO customers(id,full_name,email,phone,address,assigned_agent_id,marketing_opt_in) VALUES(11,'Customer','customer@example.test','09171234567','Original address',2,TRUE),(12,'Other customer','other-customer@example.test','09171234568','Other address',3,FALSE)",
      );
      await db.execute(
        "INSERT INTO customer_accounts(id,customer_id,password_hash) VALUES(41,11,?),(42,12,?)",
        [hash, hash],
      );
      await db.query(
        "INSERT INTO orders(id,tracking_number,customer_id,agent_id,delivery_address,payment_method,sales_version) VALUES(1,'TNL-ACCOUNT-TEST',11,2,'Saved order address','Cash','PACKAGE')",
      );
      const rawReset = randomBytes(32).toString("hex");
      await db.execute(
        "INSERT INTO customer_auth_tokens(token_hash,purpose,email,payload,expires_at) VALUES(?,'RESET','customer@example.test',?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
        [
          createHash("sha256").update(rawReset).digest("hex"),
          JSON.stringify({ accountId: 41 }),
        ],
      );
      const { app } = await import("../src/app.js");
      server = app.listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      const base = `http://127.0.0.1:${server.address().port}/api/v1`;
      const staff = (id: number, role: string, version?: number) =>
        jwt.sign(
          {
            id,
            role,
            ...(version !== undefined ? { tokenVersion: version } : {}),
          },
          process.env.JWT_SECRET!,
          { expiresIn: "1h" },
        );
      const customer = (id: number, customerId: number) =>
        jwt.sign(
          { id, customerId, role: "CUSTOMER", tokenVersion: 0 },
          process.env.JWT_SECRET!,
          { audience: "customer", expiresIn: "1h" },
        );
      async function call(
        path: string,
        method = "GET",
        body: any = undefined,
        token = "",
        status = 200,
      ) {
        const r = await fetch(base + path, {
          method,
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const value = await r.json();
        assert.equal(r.status, status, JSON.stringify(value));
        return value.data;
      }
      await t.test(
        "anonymous, forged, inactive, and wrong-role tokens cannot edit accounts",
        async () => {
          await call("/account", "GET", undefined, "", 401);
          await call("/account", "GET", undefined, "malformed-token", 401);
          const forged = jwt.sign({ id: 1, role: "ADMIN" }, "wrong-secret", {
            expiresIn: "1h",
          });
          await call("/account", "GET", undefined, forged, 401);
          await call("/account", "GET", undefined, staff(1, "CUSTOMER"), 401);
          await db.query("UPDATE users SET active=FALSE WHERE id=3");
          await call("/account", "GET", undefined, staff(3, "AGENT"), 401);
          await db.query("UPDATE users SET active=TRUE WHERE id=3");
        },
      );
      for (const identity of [
        {
          role: "ADMIN",
          id: 1,
          token: staff(1, "ADMIN"),
          email: "admin@example.test",
        },
        {
          role: "AGENT",
          id: 2,
          token: staff(2, "AGENT"),
          email: "agent@example.test",
        },
        {
          role: "CUSTOMER",
          id: 41,
          token: customer(41, 11),
          email: "customer@example.test",
        },
      ]) {
        await t.test(
          `${identity.role} updates only permitted own profile fields and changes password`,
          async () => {
            const read = await call(
              "/account?customerId=12&userId=3",
              "GET",
              undefined,
              identity.token,
            );
            assert.equal(read.id, identity.id);
            assert.equal(read.email, identity.email);
            assert(!("passwordHash" in read));
            assert(!("tokenVersion" in read));
            const profile = {
              fullName: `${identity.role} Updated`,
              phone: "+639171234569",
              ...(identity.role === "CUSTOMER"
                ? { address: "Updated customer address" }
                : {}),
            };
            for (const field of [
              "id",
              "customerId",
              "role",
              "email",
              "assignedAgentId",
              "marketingOptIn",
              "commissionRate",
            ]) {
              await call(
                "/account/profile",
                "PATCH",
                {
                  ...profile,
                  [field]: field === "email" ? "taken@example.test" : 3,
                },
                identity.token,
                400,
              );
            }
            await call(
              "/account/profile",
              "PATCH",
              { ...profile, phone: "invalid" },
              identity.token,
              400,
            );
            if (identity.role !== "ADMIN")
              await call(
                "/account/profile",
                "PATCH",
                { ...profile, phone: null },
                identity.token,
                400,
              );
            if (identity.role !== "CUSTOMER")
              await call(
                "/account/profile",
                "PATCH",
                { ...profile, address: "Wrong staff address" },
                identity.token,
                400,
              );
            const changed = await call(
              "/account/profile",
              "PATCH",
              profile,
              identity.token,
            );
            assert.equal(changed.user.role, identity.role);
            assert.equal(changed.user.id, identity.id);
            assert.equal(changed.profile.phone, "09171234569");
            assert.equal(changed.profile.email, identity.email);
            assert.equal(
              (await call("/account", "GET", undefined, changed.token))
                .fullName,
              profile.fullName,
            );
            if (identity.role === "CUSTOMER") {
              const [contacts] = await db.query(
                "SELECT assigned_agent_id,marketing_opt_in FROM customers WHERE id=11",
              );
              assert.equal(contacts[0].assigned_agent_id, 2);
              assert.equal(contacts[0].marketing_opt_in, 1);
              const [orders] = await db.query(
                "SELECT delivery_address FROM orders WHERE id=1",
              );
              assert.equal(orders[0].delivery_address, "Saved order address");
              const [other] = await db.query(
                "SELECT full_name,address FROM customers WHERE id=12",
              );
              assert.equal(other[0].full_name, "Other customer");
              assert.equal(other[0].address, "Other address");
              await call("/agents", "GET", undefined, changed.token, 403);
            }
            await call(
              "/account/password",
              "PATCH",
              {
                currentPassword: "incorrect",
                newPassword: "New-valid-password!",
              },
              changed.token,
              400,
            );
            await call(
              "/account/password",
              "PATCH",
              { currentPassword: original, newPassword: original },
              changed.token,
              400,
            );
            await call(
              "/account/password",
              "PATCH",
              { currentPassword: original, newPassword: "😀".repeat(20) },
              changed.token,
              400,
            );
            const newPassword = `${identity.role}-new-password!`;
            const updated = await call(
              "/account/password",
              "PATCH",
              { currentPassword: original, newPassword },
              changed.token,
            );
            assert.equal(updated.user.tokenVersion, 1);
            assert.equal(
              (await call("/account", "GET", undefined, updated.token)).id,
              identity.id,
            );
            await call("/account", "GET", undefined, identity.token, 401);
            await call("/account", "GET", undefined, changed.token, 401);
            await call(
              identity.role === "CUSTOMER" ? "/customer/orders" : "/dashboard",
              "GET",
              undefined,
              identity.token,
              401,
            );
            const login =
              identity.role === "CUSTOMER"
                ? "/customer-auth/login"
                : "/auth/login";
            await call(
              login,
              "POST",
              { email: identity.email, password: original },
              "",
              401,
            );
            const fresh = await call(login, "POST", {
              email: identity.email,
              password: newPassword,
            });
            assert.equal(fresh.user.fullName, profile.fullName);
            assert.equal(fresh.user.tokenVersion, 1);
            if (identity.role === "CUSTOMER")
              await call(
                "/customer-auth/reset-password",
                "POST",
                { token: rawReset, password: "Another-password!" },
                "",
                400,
              );
          },
        );
      }
      await t.test(
        "concurrent password changes cannot both succeed using the old session",
        async () => {
          const credential = staff(3, "AGENT");
          const responses = await Promise.all(
            ["Concurrent-one!", "Concurrent-two!"].map((newPassword) =>
              fetch(base + "/account/password", {
                method: "PATCH",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${credential}`,
                },
                body: JSON.stringify({
                  currentPassword: original,
                  newPassword,
                }),
              }),
            ),
          );
          assert.deepEqual(responses.map((r) => r.status).sort(), [200, 401]);
          const [rows] = await db.query(
            "SELECT token_version FROM users WHERE id=3",
          );
          assert.equal(rows[0].token_version, 1);
        },
      );
      await t.test(
        "admin password replacement also revokes the agent's current session",
        async () => {
          const adminLogin = await call("/auth/login", "POST", {
            email: "admin@example.test",
            password: "ADMIN-new-password!",
          });
          const agentLogin = await call("/auth/login", "POST", {
            email: "agent@example.test",
            password: "AGENT-new-password!",
          });
          await call(
            "/agents/2",
            "PUT",
            {
              fullName: "Agent Updated",
              email: "agent@example.test",
              phone: "09171234569",
              password: "Admin-replaced-password!",
              commissionRate: 0,
            },
            adminLogin.token,
          );
          await call("/account", "GET", undefined, agentLogin.token, 401);
          const fresh = await call("/auth/login", "POST", {
            email: "agent@example.test",
            password: "Admin-replaced-password!",
          });
          assert.equal(fresh.user.tokenVersion, 2);
        },
      );
      await t.test(
        "admin resets agent and customer passwords without changing profiles or bypassing verification",
        async () => {
          const adminLogin = await call("/auth/login", "POST", {
            email: "admin@example.test",
            password: "ADMIN-new-password!",
          });
          const agentLogin = await call("/auth/login", "POST", {
            email: "agent@example.test",
            password: "Admin-replaced-password!",
          });
          const customerLogin = await call("/customer-auth/login", "POST", {
            email: "customer@example.test",
            password: "CUSTOMER-new-password!",
          });
          for (const path of [
            "/agents/2/reset-password",
            "/customers/11/reset-password",
          ]) {
            await call(
              path,
              "POST",
              { newPassword: "Reset-by-admin!" },
              "",
              401,
            );
            await call(
              path,
              "POST",
              { newPassword: "Reset-by-admin!" },
              agentLogin.token,
              403,
            );
            await call(
              path,
              "POST",
              { newPassword: "Reset-by-admin!" },
              customerLogin.token,
              403,
            );
            for (const body of [
              { newPassword: "short" },
              { newPassword: "😀".repeat(20) },
              { newPassword: "a".repeat(73) },
              {
                newPassword: "Reset-by-admin!",
                email: "override@example.test",
              },
            ])
              await call(path, "POST", body, adminLogin.token, 400);
          }
          await call(
            "/agents/1/reset-password",
            "POST",
            { newPassword: "Reset-by-admin!" },
            adminLogin.token,
            404,
          );
          await call(
            "/agents/999/reset-password",
            "POST",
            { newPassword: "Reset-by-admin!" },
            adminLogin.token,
            404,
          );
          await call(
            "/customers/999/reset-password",
            "POST",
            { newPassword: "Reset-by-admin!" },
            adminLogin.token,
            404,
          );
          await db.query("UPDATE users SET active=FALSE WHERE id=3");
          await call(
            "/agents/3/reset-password",
            "POST",
            { newPassword: "Reset-by-admin!" },
            adminLogin.token,
            409,
          );
          await db.query("UPDATE users SET active=TRUE WHERE id=3");
          await db.query(
            "INSERT INTO customers(id,full_name,email,phone,address) VALUES(13,'Contact only','contact@example.test','09171234567','Contact address')",
          );
          await call(
            "/customers/13/reset-password",
            "POST",
            { newPassword: "Reset-by-admin!" },
            adminLogin.token,
            409,
          );
          await db.query(
            "UPDATE customer_accounts SET verified_at=UTC_TIMESTAMP(),active=FALSE WHERE id=42",
          );
          await call(
            "/customers/12/reset-password",
            "POST",
            { newPassword: "Reset-by-admin!" },
            adminLogin.token,
            409,
          );
          const list = await call(
            "/customers",
            "GET",
            undefined,
            adminLogin.token,
          );
          assert.equal(
            Boolean(list.find((c: any) => c.id === 11).portalAccountActive),
            true,
          );
          assert.equal(
            Boolean(list.find((c: any) => c.id === 13).portalAccountActive),
            false,
          );
          const [before] = await db.query(
            "SELECT * FROM customers WHERE id=11",
          );
          const resetLink = randomBytes(32).toString("hex");
          await db.execute(
            "INSERT INTO customer_auth_tokens(token_hash,purpose,email,payload,expires_at) VALUES(?,'RESET','customer@example.test',?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))",
            [
              createHash("sha256").update(resetLink).digest("hex"),
              JSON.stringify({ accountId: 41 }),
            ],
          );
          for (const target of [
            {
              path: "/agents/2/reset-password",
              login: "/auth/login",
              email: "agent@example.test",
              oldPassword: "Admin-replaced-password!",
              token: agentLogin.token,
              version: 3,
            },
            {
              path: "/customers/11/reset-password",
              login: "/customer-auth/login",
              email: "customer@example.test",
              oldPassword: "CUSTOMER-new-password!",
              token: customerLogin.token,
              version: 2,
            },
          ]) {
            await call(
              target.path,
              "POST",
              { newPassword: target.oldPassword },
              adminLogin.token,
              400,
            );
            const result = await call(
              target.path,
              "POST",
              { newPassword: "Reset-by-admin!" },
              adminLogin.token,
            );
            assert.deepEqual(Object.keys(result).sort(), ["id", "reset"]);
            await call("/account", "GET", undefined, target.token, 401);
            await call(
              target.login,
              "POST",
              { email: target.email, password: target.oldPassword },
              "",
              401,
            );
            const fresh = await call(target.login, "POST", {
              email: target.email,
              password: "Reset-by-admin!",
            });
            assert.equal(fresh.user.tokenVersion, target.version);
            await call("/account", "GET", undefined, fresh.token);
          }
          await call(
            "/customer-auth/reset-password",
            "POST",
            { token: resetLink, password: "Expired-link-password!" },
            "",
            400,
          );
          const [after] = await db.query("SELECT * FROM customers WHERE id=11");
          assert.deepEqual(after, before);
          const [audits] = await db.query(
            "SELECT actor_id,payload FROM domain_events WHERE type='account.password_reset'",
          );
          assert.equal(audits.length, 2);
          for (const audit of audits) {
            assert.equal(audit.actor_id, 1);
            assert(!JSON.stringify(audit.payload).includes("Reset-by-admin"));
          }
          await call("/account", "GET", undefined, adminLogin.token);
        },
      );
      await t.test("admin-only logs separate staff access and business history", async () => {
        await db.execute(
          "INSERT INTO users(id,email,password_hash,full_name,role) VALUES(4,'audit-agent@example.test',?,'Audit Agent','AGENT')",
          [hash],
        );
        const credentials = { email: "audit-agent@example.test", password: original };
        await call("/auth/sign-in", "POST", { ...credentials, password: "Wrong-pass-123!" }, "", 401);
        const signedIn = await call("/auth/sign-in", "POST", credentials);
        await call("/audit-log", "GET", undefined, signedIn.token, 403);
        await call("/access-log", "GET", undefined, signedIn.token, 403);
        await call("/audit-log", "GET", undefined, customer(41, 11), 403);
        await call("/audit-log", "GET", undefined, "", 401);
        await call("/access-log", "GET", undefined, "", 401);
        await call("/auth/sign-out", "POST", undefined, customer(41, 11), 403);
        const signOut = await fetch(base + "/auth/sign-out", {
          method: "POST", headers: { authorization: `Bearer ${signedIn.token}` },
        });
        assert.equal(signOut.status, 204);
        await call("/account", "GET", undefined, signedIn.token);
        await call("/notifications/read", "POST", {}, signedIn.token);
        await call("/auth/logout", "POST", undefined, signedIn.token);
        await call("/account", "GET", undefined, signedIn.token, 401);
        await call("/auth/login", "POST", credentials);

        await db.query("INSERT INTO order_events(order_id,actor_id,type,message) VALUES(1,4,'CREATED','Private order note')");
        await db.query("INSERT INTO categories(id,name) VALUES(901,'Audit test category')");
        await db.query("INSERT INTO products(id,category_id,name,sku,price) VALUES(901,901,'Audit test product','AUDIT-901',100)");
        await db.query("INSERT INTO inventory_movements(product_id,actor_id,type,quantity,note) VALUES(901,4,'ADD',2,'Private stock note')");
        await db.query(`INSERT INTO user_activity_events(actor_id,actor_name,actor_role,action,request_route,status_code) VALUES
          (4,'Audit Agent','AGENT','GET','/api/v1/dashboard',200),
          (4,'Audit Agent','AGENT','POST','/api/v1/delivery/orders/1/positions',200),
          (4,'Audit Agent','AGENT','PATCH','/api/v1/customers/11',200)`);
        const [admins] = await db.query("SELECT token_version version FROM users WHERE id=1");
        const admin = staff(1, "ADMIN", admins[0].version);
        const response = await fetch(base + "/audit-log", {
          headers: { authorization: `Bearer ${admin}` },
        });
        const { data: entries } = await response.json();
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        const rows = entries.filter((entry: any) => entry.actorId === "4");
        assert.equal(rows.length, 3);
        assert(rows.every((entry: any) => entry.actorName === "Audit Agent" && entry.actorRole === "AGENT"));
        const access = await call("/access-log", "GET", undefined, admin);
        const sessions = access.filter((entry: any) => entry.actorId === "4" && ["SIGNED_IN", "SIGNED_OUT"].includes(entry.action));
        assert.deepEqual(sessions.map((entry: any) => [entry.action, entry.recordId]), [
          ["SIGNED_IN", null], ["SIGNED_OUT", null], ["SIGNED_OUT", null], ["SIGNED_IN", null],
        ]);
        assert(access.some((entry: any) => entry.actorId === "4" && entry.action === "ACCESS_DENIED" && entry.statusCode === 403));
        assert(access.some((entry: any) => entry.action === "SIGN_IN_FAILED" && entry.actorId === null && entry.statusCode === 401));
        const failed = await call("/access-log?user=Unverified&action=Sign%20in%20failed", "GET", undefined, admin);
        assert(failed.some((entry: any) => entry.actorId === null && entry.route === "/api/v1/auth/sign-in"));
        assert(access.some((entry: any) => entry.actorId === "4" && entry.action === "SESSION_REVOKED"));
        assert(rows.some((entry: any) => entry.area === "ORDER" && entry.action === "CREATED" && entry.recordId === "1"));
        assert(rows.some((entry: any) => entry.area === "INVENTORY" && entry.action === "ADD" && entry.recordId === "901"));
        const stock = await call("/audit-log?user=Audit%20Agent&action=Stock%20add", "GET", undefined, admin);
        assert.deepEqual(stock.map((entry: any) => entry.recordId), ["901"]);
        assert(rows.some((entry: any) => entry.area === "REQUEST" && entry.action === "PATCH" && entry.route === "/api/v1/customers/11"));
        assert.doesNotMatch(JSON.stringify([...rows, ...access]), /\/dashboard|\/positions|\/notifications\/read|Wrong-pass-123/);
        const [[{count: notificationWrites}]] = await db.query("SELECT COUNT(*) count FROM user_activity_events WHERE request_route='/api/v1/notifications/read'");
        assert.equal(Number(notificationWrites), 0);
        const [[{count}]] = await db.query("SELECT COUNT(*) count FROM user_activity_events WHERE request_route IN ('/api/v1/dashboard','/api/v1/delivery/orders/1/positions')");
        assert.equal(Number(count), 2);
        assert.doesNotMatch(JSON.stringify(rows), /Private .* note|audit-agent@example\.test/);
        assert.deepEqual(entries.map((entry: any) => entry.occurredAt), entries.map((entry: any) => entry.occurredAt).sort().reverse());
      });
      await t.test("customer and delivery access is separate from credential-free business activity", async () => {
        await db.query("INSERT INTO customers(id,full_name,email,phone,address) VALUES(91,'Audit Customer','audit-customer@example.test','09171234567','Audit address')");
        const activation = randomBytes(32).toString("hex");
        await db.execute(
          `INSERT INTO customer_auth_tokens(token_hash,purpose,email,payload,expires_at)
           VALUES(?,'INVITE','audit-customer@example.test',?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))`,
          [createHash("sha256").update(activation).digest("hex"), JSON.stringify({customerId: 91})],
        );
        const activated = await call("/customer-auth/verify", "POST", {token: activation, password: original});
        const credentials = {email: "audit-customer@example.test", password: original};
        await call("/auth/sign-in", "POST", credentials);
        const session = await call("/customer-auth/login", "POST", credentials);
        assert.equal(session.user.id, activated.user.id);
        await call("/access-log", "GET", undefined, session.token, 403);

        await call("/catalog?search=Private-search-phrase", "GET", undefined, session.token);
        await call("/catalog", "GET", undefined, "malformed-token");
        await call("/catalog");
        await call("/tracking/TNL-ACCOUNT-TEST", "GET", undefined, session.token);
        await call("/customer/preferences", "PATCH", {marketingOptIn: true}, session.token);
        const unsubscribe = randomBytes(32).toString("hex");
        await db.execute("UPDATE customers SET unsubscribe_token=? WHERE id=91", [unsubscribe]);
        await call("/customer-auth/unsubscribe", "POST", {token: unsubscribe}, session.token);
        await call("/customer/orders/1/delivery", "GET", undefined, session.token, 404);
        const signOut = await fetch(base + "/customer-auth/sign-out", {
          method: "POST", headers: {authorization: `Bearer ${session.token}`},
        });
        assert.equal(signOut.status, 204);
        await call("/customer-auth/sign-out", "POST", undefined, staff(2, "AGENT"), 401);
        const reset = randomBytes(32).toString("hex");
        await db.execute(
          `INSERT INTO customer_auth_tokens(token_hash,purpose,email,payload,expires_at)
           VALUES(?,'RESET','audit-customer@example.test',?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR))`,
          [createHash("sha256").update(reset).digest("hex"), JSON.stringify({accountId: session.user.id})],
        );
        await call("/customer-auth/reset-password", "POST", {token: reset, password: "Audit-new-pass-456!"});

        await db.execute(
          "INSERT INTO users(id,email,password_hash,full_name,role) VALUES(5,'audit-delivery@example.test',?,'Audit Delivery','DELIVERY')", [hash],
        );
        await db.execute("INSERT INTO staff_session_events(actor_id,actor_name,actor_role,action) VALUES(?,'Same ID Agent','AGENT','SIGNED_IN')", [session.user.id]);
        const delivery = await call("/auth/sign-in", "POST", {email: "audit-delivery@example.test", password: original});
        await call("/account", "GET", undefined, delivery.token);
        await call("/auth/logout", "POST", undefined, delivery.token);

        let requests: any[] = [];
        const deadline = Date.now() + 3000;
        do {
          [requests] = await db.execute("SELECT id FROM user_activity_events WHERE actor_id=? AND actor_role='CUSTOMER' AND request_route IS NOT NULL", [session.user.id]);
          if (requests.length >= 2) break;
          await delay(30);
        } while (Date.now() < deadline);
        assert.equal(requests.length, 2);
        const [[{version}]] = await db.query("SELECT token_version version FROM users WHERE id=1");
        const admin = staff(1, "ADMIN", version);
        const entries = await call("/audit-log", "GET", undefined, admin);
        const access = await call("/access-log", "GET", undefined, admin);
        const customerRows = entries.filter((entry: any) => entry.actorRole === "CUSTOMER" && entry.actorId === String(session.user.id));
        const customerAccess = access.filter((entry: any) => entry.actorRole === "CUSTOMER" && entry.actorId === String(session.user.id));
        assert.deepEqual(customerRows.filter((entry: any) => entry.area === "ACCOUNT").map((entry: any) => entry.action), ["PASSWORD_RESET", "ACCOUNT_ACTIVATED"]);
        assert.deepEqual(customerAccess.map((entry: any) => entry.action), ["SIGNED_OUT", "ACCESS_DENIED", "SIGNED_IN", "SIGNED_IN", "SIGNED_IN"]);
        assert(customerAccess.some((entry: any) => entry.action === "ACCESS_DENIED" && entry.route === "/api/v1/access-log" && entry.statusCode === 403));
        const byRole = await call(`/access-log?user=${encodeURIComponent(`Customer #${session.user.id}`)}`, "GET", undefined, admin);
        assert.deepEqual(byRole.map((entry: any) => entry.id), customerAccess.map((entry: any) => entry.id));
        assert.deepEqual(customerRows.filter((entry: any) => entry.area === "REQUEST").map((entry: any) => [entry.action, entry.route, entry.statusCode]).sort(), [
          ["PATCH", "/api/v1/customer/preferences", 200],
          ["POST", "/api/v1/customer-auth/unsubscribe", 200],
        ]);
        assert.doesNotMatch(JSON.stringify(customerRows), /Private-search-phrase|TNL-ACCOUNT-TEST|marketingOptIn|Original-pass|audit-customer@example/);
        assert(!JSON.stringify(customerRows).includes(unsubscribe));
        const deliveryRows = access.filter((entry: any) => entry.actorRole === "DELIVERY" && entry.actorId === "5");
        assert.deepEqual(deliveryRows.map((entry: any) => entry.action).sort(), ["SESSION_REVOKED", "SIGNED_IN", "SIGNED_OUT"]);
        assert(!entries.some((entry: any) => entry.actorRole === "DELIVERY" && entry.actorId === "5"));
      });
      await t.test("one account cannot use another account's sign-out quota on a shared IP", async () => {
        const staffOut = (token: string) => fetch(base + "/auth/sign-out", {
          method: "POST", headers: {authorization: `Bearer ${token}`},
        });
        const agent = staff(4, "AGENT", 1);
        for (let attempt = 0; attempt < 19; attempt++)
          assert.equal((await staffOut(agent)).status, 204);
        assert.equal((await staffOut(agent)).status, 429);
        const [[{version}]] = await db.query("SELECT token_version version FROM users WHERE id=1");
        assert.equal((await staffOut(staff(1, "ADMIN", version))).status, 204);
      });
      await t.test("access log filters before paging through timestamp ties in Manila time", async () => {
        const timestamp = "2030-01-01 00:00:00.000";
        await db.query("INSERT INTO user_activity_events(id,actor_id,actor_name,actor_role,action,created_at) VALUES ?", [
          Array.from({length: 100}, (_, index) => [80000 + index, 2, "Paged Agent", "AGENT", "SIGNED_IN", timestamp]),
        ]);
        await db.execute("INSERT INTO staff_session_events(id,actor_id,actor_name,actor_role,action,created_at) VALUES(80000,2,'Paged Agent','AGENT','SIGNED_IN',?)", [timestamp]);
        await db.execute(`INSERT INTO staff_session_events(actor_id,actor_name,actor_role,action,created_at) VALUES
          (2,'Paged Agent','AGENT','SIGNED_IN','2029-12-31 15:59:59.999'),
          (2,'Paged Agent','AGENT','SIGNED_IN','2030-01-01 16:00:00.000'),
          (3,'Other Agent','AGENT','SIGNED_IN','2030-01-01 15:59:59.999'),
          (2,'Paged Agent','AGENT','SIGNED_OUT','2030-01-01 15:59:59.999')`);
        const [[{version}]] = await db.query("SELECT token_version version FROM users WHERE id=1");
        const token = staff(1, "ADMIN", version);
        const path = "/access-log?from=2030-01-01&to=2030-01-01&user=Paged%20Agent&action=Signed%20in";
        const response = await fetch(base + path, {headers: {authorization: `Bearer ${token}`}});
        assert.equal(response.status, 200);
        const first = await response.json();
        assert.equal(first.data.length, 100);
        assert.equal(first.data.at(-1).id, "ACTIVITY-80000");
        assert.equal(typeof first.nextCursor, "string");
        await db.execute("INSERT INTO user_activity_events(id,actor_id,actor_name,actor_role,action,created_at) VALUES(90000,2,'Paged Agent','AGENT','SIGNED_IN',?)", [timestamp]);
        const next = await call(`${path}&before=${encodeURIComponent(first.nextCursor)}`, "GET", undefined, token);
        assert.deepEqual(next.map((entry: any) => entry.id), ["SESSION-80000"]);
        const skipped = new Set([...first.data.map((entry: any) => entry.id), "ACTIVITY-90000"]);
        assert(!next.some((entry: any) => skipped.has(entry.id)));
        await call("/access-log?before=2030-01-01T00:00:00.000Z/3/invalid", "GET", undefined, token, 400);
        await call("/access-log?from=2030-01-02&to=2030-01-01", "GET", undefined, token, 400);
      });
      await t.test("filterable order history survives a committed deletion", async () => {
        await db.query("INSERT INTO orders(id,tracking_number,customer_id,agent_id,delivery_address,payment_method,sales_version) VALUES(808,'TNL-DELETE-AUDIT',11,2,'Audit address','Cash','PACKAGE')");
        const [[{id, name, version}]] = await db.query("SELECT id,full_name name,token_version version FROM users WHERE id=1");
        await db.execute("INSERT INTO order_events(order_id,actor_id,type,message,created_at) VALUES(808,?,'CREATED','Private archived note','2030-01-01 16:00:00')", [id]);
        const token = staff(1, "ADMIN", version);
        const path = `/audit-log?from=2030-01-02&to=2030-01-02&user=${encodeURIComponent(name)}&action=Created`;
        const [entry] = await call(path, "GET", undefined, token);
        assert.equal(entry.recordId, "808");
        const deleted = await fetch(base + "/orders/808", {method: "DELETE", headers: {authorization: `Bearer ${token}`}});
        assert.equal(deleted.status, 204);
        const [archived] = await call(path, "GET", undefined, token);
        assert.equal(archived.id, entry.id);
        assert.equal(archived.area, "ARCHIVED_ORDER");
        assert.doesNotMatch(JSON.stringify(archived), /Private archived note/);
        const deletedEntries = await call("/audit-log?user=1&action=Deleted", "GET", undefined, token);
        assert(deletedEntries.some((row: any) => row.recordId === "808" && row.action === "DELETED"));
      });
    } finally {
      if (server)
        await new Promise<void>((resolve) => server.close(() => resolve()));
      if (db) await db.end();
      assert.match(schema, /^tnl_test_[a-f0-9]{16}$/);
      await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
      await admin.end();
    }
  },
);
