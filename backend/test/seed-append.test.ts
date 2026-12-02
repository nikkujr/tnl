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
        "INSERT INTO customers(full_name,email,phone,address) VALUES('Existing demo buyer','existing@example.test','09175550123','Existing address')");
      await db.execute("INSERT INTO orders(tracking_number,customer_id,delivery_address,payment_method) VALUES('EXISTING-01',?,'Existing address','Cash')",
        [buyer.insertId]);
      await db.execute("INSERT INTO products(category_id,name,sku,price,stock_on_hand,stock_reserved) VALUES (?,'Existing robot','EXISTING-SKU',100,10,3)",
        [category.insertId]);
      await db.execute("INSERT INTO packages(name,description,selling_price,commission_type,commission_value) VALUES('Classroom Robotics Starter','Existing package',150,'FIXED',10)");
      await db.execute("UPDATE automation_settings SET enabled=TRUE WHERE workflow='LOW_STOCK'");
      const snapshot = async () => {
        const tables = [
          "SELECT * FROM categories WHERE name='Robotics'",
          "SELECT * FROM products WHERE sku='EXISTING-SKU'",
          "SELECT * FROM packages WHERE name='Classroom Robotics Starter'",
          "SELECT * FROM customers WHERE email='existing@example.test'",
          "SELECT * FROM orders WHERE tracking_number='EXISTING-01'",
          "SELECT * FROM users ORDER BY id",
          "SELECT * FROM customer_accounts ORDER BY id",
          "SELECT * FROM automation_settings ORDER BY workflow",
          "SELECT * FROM automation_runs ORDER BY id",
        ];
        return Promise.all(tables.map(async sql => (await db.query(sql))[0]));
      };
      const before = await snapshot();
      await db.execute("INSERT INTO products(category_id,name,sku,price) VALUES (?,'Conflicting SKU','DEMO-TNL-063',250)", [category.insertId]);
      const data = buildDemoData();
      await assert.rejects(seedDefenseData(data, "append"), /Duplicate entry/);
      assert.deepEqual(await snapshot(), before);
      const [remaining] = await db.query<any[]>("SELECT COUNT(*) total FROM products WHERE sku LIKE 'DEMO-%'");
      assert.equal(remaining[0].total, 1);
      await db.execute("DELETE FROM products WHERE sku='DEMO-TNL-063'");

      const cli = fileURLToPath(new URL("../src/database/seed.ts", import.meta.url));
      const args = ["--import", "tsx", cli, "--append"];
      const applied = spawnSync(process.execPath, args, { env: process.env, encoding: "utf8" });
      assert.equal(applied.status, 0, applied.stderr);
      assert.match(applied.stdout, /products: 9, packages: 3, customers: 1, orders: 36/);
      const repeated = spawnSync(process.execPath, args, { env: process.env, encoding: "utf8" });
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.match(repeated.stdout, /already present/);
      assert.deepEqual(await snapshot(), before);

      const [orders] = await db.execute<any[]>(
        "SELECT COUNT(*) total,COUNT(DISTINCT DATE_FORMAT(DATE_ADD(sale_completed_at,INTERVAL 8 HOUR),'%Y-%m')) months FROM orders WHERE tracking_number LIKE ? AND order_status='COMPLETED' AND payment_status='PAID'",
        [demoSupplementTracking + "%"]);
      assert.deepEqual({ ...orders[0] }, { total: 36, months: 12 });
      const [stock] = await db.query<any[]>(
        "SELECT p.sku,p.stock_on_hand,SUM(CASE m.type WHEN 'ADD' THEN m.quantity WHEN 'DEDUCT' THEN -m.quantity ELSE 0 END) ledger FROM products p JOIN inventory_movements m ON m.product_id=p.id WHERE p.sku LIKE 'DEMO-%' GROUP BY p.id");
      assert.equal(stock.length, 9);
      for (const p of stock) assert.equal(Number(p.ledger), p.stock_on_hand);
      const connection = await db.getConnection();
      try {
        const report = await getReport(connection, { period: "overall" });
        assert.equal(Number(report.totals.completedSales), 36);
        assert.equal(report.packages.length, 3);
        assert.equal(report.trend.length, 12);
      } finally { connection.release(); }
    } finally { await db.end(); }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await admin.end();
  }
});
