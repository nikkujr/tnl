import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";

test("demo append preserves populated data, rolls back collisions and can be repeated", {
  skip: process.env.TNL_INTEGRATION !== "1",
  timeout: 60000,
}, async () => {
  const schema = `tnl_test_append_${randomBytes(8).toString("hex")}`;
  const admin = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
  });
  try {
    await admin.query(`CREATE DATABASE \`${schema}\``);
    process.env.DB_NAME = schema;
    const { migrate } = await import("../src/database/migrate.js");
    const { db } = await import("../src/database/connection.js");
    const { getReport } = await import("../src/features/reports/query.js");
    const { buildDemoData, demoSupplementTracking } = await import("../src/database/demo-data.js");
    const { seedDefenseData } = await import("../src/database/seed.js");
    try {
      await migrate();
      const [category] = await db.execute<mysql.ResultSetHeader>(
        "INSERT INTO categories(name,description) VALUES('Robotics','Existing category description')");
      const [buyer] = await db.execute<mysql.ResultSetHeader>(
        "INSERT INTO customers(full_name,email,phone,address) VALUES('TNL Demo Sample Buyer','tnl-panel-history@example.test','09175550998','Existing address')");
      await db.execute("INSERT INTO orders(tracking_number,customer_id,delivery_address,payment_method) VALUES('TNL-DEMO-EXTRA-0001',?,'Existing address','Cash')",
        [buyer.insertId]);
      await db.execute("INSERT INTO products(category_id,name,sku,price,stock_on_hand,stock_reserved) VALUES (?,'Existing robot','DEMO-TNL-061',100,10,3)",
        [category.insertId]);
      await db.execute("INSERT INTO packages(name,description,selling_price,commission_type,commission_value) VALUES('Classroom Robotics Starter (Demo)','Existing package',150,'FIXED',10)");
      await db.execute("UPDATE automation_settings SET enabled=TRUE WHERE workflow='LOW_STOCK'");
      const snapshot = async () => {
        const tables = [
          "SELECT * FROM categories WHERE name='Robotics'",
          "SELECT * FROM products WHERE sku='DEMO-TNL-061'",
          "SELECT * FROM packages WHERE name='Classroom Robotics Starter (Demo)'",
          "SELECT * FROM customers WHERE email='tnl-panel-history@example.test'",
          "SELECT * FROM orders WHERE tracking_number='TNL-DEMO-EXTRA-0001'",
          "SELECT * FROM users ORDER BY id",
          "SELECT * FROM customer_accounts ORDER BY id",
          "SELECT * FROM automation_settings ORDER BY workflow",
          "SELECT * FROM automation_runs ORDER BY id",
        ];
        return Promise.all(tables.map(async sql => (await db.query(sql))[0]));
      };
      const before = await snapshot();
      await db.execute("INSERT INTO products(category_id,name,sku,price) VALUES (?,'Conflicting SKU','TNL-EDU-063',250)", [category.insertId]);
      const data = buildDemoData();
      await assert.rejects(seedDefenseData(data, "append"), /Duplicate entry/);
      assert.deepEqual(await snapshot(), before);
      const [remaining] = await db.query<any[]>("SELECT COUNT(*) total FROM products WHERE sku LIKE 'TNL-EDU-%'");
      assert.equal(remaining[0].total, 1);
      await db.execute("DELETE FROM products WHERE sku='TNL-EDU-063'");

      const cli = fileURLToPath(new URL("../src/database/seed.ts", import.meta.url));
      const args = ["--import", "tsx", cli, "--append"];
      const applied = spawnSync(process.execPath, args, { env: process.env, encoding: "utf8" });
      assert.equal(applied.status, 0, applied.stderr);
      assert.match(applied.stdout, /products: 9, packages: 3, customers: 12, orders: 36/);
      const repeated = spawnSync(process.execPath, args, { env: process.env, encoding: "utf8" });
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.match(repeated.stdout, /already present/);
      assert.deepEqual(await snapshot(), before);

      const [orders] = await db.execute<any[]>(
        `SELECT COUNT(*) total,COUNT(DISTINCT DATE_FORMAT(DATE_ADD(sale_completed_at,INTERVAL 8 HOUR),'%Y-%m')) months,
           COUNT(DISTINCT customer_id) buyers,COUNT(DISTINCT payment_method) methods,SUM(amount_paid) paid,
           SUM((payment_method IN ('Bank transfer','Card')) <> (payment_reference IS NOT NULL)) invalidReferences,
           SUM(CASE WHEN payment_method IN ('Cash','Cash on delivery')
             THEN cash_received IS NULL OR cash_change IS NULL OR cash_received - cash_change <> amount_paid
             ELSE cash_received IS NOT NULL OR cash_change IS NOT NULL END) invalidCashFields
         FROM orders WHERE tracking_number LIKE ? AND order_status='COMPLETED' AND payment_status='PAID'`,
        [demoSupplementTracking + "%"]);
      const { total, months, buyers, methods, paid, invalidReferences, invalidCashFields } = orders[0];
      assert.deepEqual({ total, months, buyers, methods, invalidReferences, invalidCashFields }, {
        total: 36, months: 12, buyers: 12, methods: 4, invalidReferences: 0, invalidCashFields: 0,
      });
      const [stock] = await db.query<any[]>(
        "SELECT p.sku,p.stock_on_hand,SUM(CASE m.type WHEN 'ADD' THEN m.quantity WHEN 'DEDUCT' THEN -m.quantity ELSE 0 END) ledger FROM products p JOIN inventory_movements m ON m.product_id=p.id WHERE p.sku LIKE 'TNL-EDU-%' GROUP BY p.id");
      assert.equal(stock.length, 9);
      for (const p of stock) assert.equal(Number(p.ledger), p.stock_on_hand);
      const connection = await db.getConnection();
      try {
        const report = await getReport(connection, { period: "overall" });
        assert.equal(Number(report.totals.completedSales), 36);
        assert.equal(report.totals.revenue, paid);
        assert.equal(report.packages.length, 3);
        assert.equal(report.trend.length, 12);
      } finally { connection.release(); }
      const [orderNotes] = await db.execute(
        "SELECT d.exception_reason,e.message FROM orders o JOIN delivery_completions d ON d.order_id=o.id JOIN order_events e ON e.order_id=o.id WHERE o.tracking_number LIKE ?",
        [demoSupplementTracking + "%"]);
      assert.doesNotMatch(JSON.stringify(orderNotes), /demo|defense sample/i);
      const [catalogNotes] = await db.query(
        "SELECT c.description,m.note FROM products p JOIN categories c ON c.id=p.category_id JOIN inventory_movements m ON m.product_id=p.id WHERE p.sku LIKE 'TNL-EDU-%' AND m.type='ADD'");
      assert.doesNotMatch(JSON.stringify(catalogNotes), /demo|defense sample/i);
      const nextMonth = new Date(data.now.getTime() + 32 * 86400000);
      assert.equal((await seedDefenseData(buildDemoData(nextMonth), "append")).alreadyPresent, true);

      // Recreate the identifiers used by the prior release and verify it is still a no-op.
      await db.execute(
        "UPDATE customers SET email=CONCAT('demo.',email) WHERE id IN (SELECT customer_id FROM orders WHERE tracking_number LIKE ?)",
        [demoSupplementTracking + "%"]);
      await db.execute(
        "UPDATE orders SET tracking_number=CONCAT('TNL-DEMO-SALES-',SUBSTRING(tracking_number,?)) WHERE tracking_number LIKE ?",
        [demoSupplementTracking.length + 1, demoSupplementTracking + "%"]);
      assert.deepEqual(await seedDefenseData(buildDemoData(nextMonth), "append"), {
        products: 0, packages: 0, customers: 0, orders: 0, alreadyPresent: true,
      });
    } finally { await db.end(); }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await admin.end();
  }
});
