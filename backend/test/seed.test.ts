import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildDemoData, buildDemoSupplement, businessDate, demoPassword, demoSupplementTracking } from "../src/database/demo-data.js";
import { requirements, totalCents } from "../src/features/orders/sales.js";
import { packageCommission } from "../src/shared/money.js";

test("defense data respects business states, stock, ownership and Manila date boundaries", () => {
  for (const date of ["2026-10-04T07:00:00Z", "2027-01-01T00:01:00Z", "2028-02-29T10:00:00Z"]) {
    const data = buildDemoData(new Date(date));
    assert.deepEqual(data, buildDemoData(new Date(date)), "stable fixtures for the same anchor");
    assert.equal(data.products.length, 69);
    assert.equal(data.packages.length, 9);
    assert.equal(data.users.filter(u => u.role === "AGENT").length, 8);
    assert.equal(data.users.filter(u => u.role === "DELIVERY").length, 2);
    assert.equal(data.customers.length, 60);
    assert.equal(data.orders.length, 528);
    assert.equal(new Set(data.orders.map(o => o.trackingNumber)).size, data.orders.length);
    assert.deepEqual([...new Set(data.orders.map(o => o.orderStatus))].sort(), ["APPROVED", "CANCELLED", "COMPLETED", "PENDING", "REJECTED"]);
    const completed = data.orders.filter(o => o.saleCompletedAt);
    assert.equal(completed.length, 408);
    assert.equal(data.orders.filter(o => o.deliveryStatus === "DELIVERED" && !o.saleCompletedAt).length, 24);
    assert.equal(data.orders.filter(o => o.orderStatus === "APPROVED").length, 48);
    const salesMonths = new Set(completed.map(o => businessDate(o.saleCompletedAt!).slice(0, 7)));
    assert.equal(salesMonths.size, 13);
    assert.deepEqual([...salesMonths].sort(), data.periods);
    assert(data.orders.some(o => o.saleCompletedAt && businessDate(o.saleCompletedAt) === businessDate(data.now)));
    assert(data.orders.some(o => o.sale.items.length && o.sale.packages.length));
    assert(data.orders.some(o => o.saleCompletedAt && o.agentId === null));
    for (const o of data.orders) {
      const customer = data.customers[o.customerId - 1]!;
      assert.equal(o.agentId, customer.agentId);
      assert(o.createdAt >= customer.createdAt);
      assert(o.createdAt <= o.updatedAt && o.updatedAt <= data.now);
      assert(totalCents(o.sale) > 0);
      assert.equal(Boolean(o.saleCompletedAt), o.deliveryStatus === "DELIVERED" && o.paymentStatus === "PAID");
      if (o.approvedAt) assert(o.approvedAt >= o.createdAt && o.approvedAt <= o.deliveryChangedAt!);
      for (const p of o.sale.packages) assert(packageCommission(p) > 0);
    }
    for (const p of data.packages) {
      const componentPrice = p.components.reduce((sum, part) => sum + data.products[part.productId - 1]!.price * part.quantity, 0);
      assert(p.sellingPrice <= componentPrice, `${p.name} offers a sensible bundle price`);
    }
    for (const category of ["Robotics", "LED Displays", "Science Laboratory"]) {
      const componentIds = new Set(data.products.filter(p => p.category === category).map(p => p.id));
      const bundle = data.packages.find(p => p.components.every(part => componentIds.has(part.productId)));
      assert(bundle, `Missing package for ${category}`);
      assert(bundle.components.every(part => data.products[part.productId - 1]!.available >= part.quantity));
      assert(completed.some(o => o.sale.packages.some(p => p.packageId === bundle.packageId)));
    }
    for (const i of data.inventory) {
      const sold = data.orders.filter(o => o.deliveryStatus === "DELIVERED").reduce((sum, o) => sum + (requirements(o.sale).find(r => r.productId === i.productId)?.quantity ?? 0), 0);
      const reserved = data.orders.filter(o => o.orderStatus === "APPROVED").reduce((sum, o) => sum + (requirements(o.sale).find(r => r.productId === i.productId)?.quantity ?? 0), 0);
      assert.equal(i.sold, sold);
      assert.equal(i.reserved, reserved);
      assert.equal(i.opening - sold, i.onHand);
      assert(i.onHand >= i.reserved);
    }
    assert(data.inventory.some(i => i.sold === 0 && i.onHand > 0));
    assert(data.products.some(p => p.available === 0));
    const targets = data.targets.filter(t => t.period === data.periods.at(-1));
    assert(targets.some(t => t.approved));
    assert(targets.some(t => !t.approved && t.incentive > 0 && t.sales >= t.salesTarget));
    assert(targets.some(t => t.sales > 0 && t.sales < t.salesTarget));
    assert(targets.some(t => t.sales === 0));
    assert.equal(targets.find(t => t.agentId === 9)!.sales, 0);
  }
});

test("demo supplement has repeat buyers, varied purchases and 12 complete Manila months", () => {
  const baseline = buildDemoData(new Date("2026-12-01T00:00:00+08:00"));
  const data = buildDemoSupplement({ ...baseline, packages: [...baseline.packages].reverse() });
  assert.equal(data.packages.length, 3);
  assert.equal(data.products.length, 9);
  assert.equal(data.orders.length, 36);
  assert.equal(data.customers.length, 12);
  assert.equal(new Set(data.customers.map(customer => customer.name)).size, 12);
  assert(data.customers.every(customer => !customer.optedIn && customer.email.endsWith("@example.test")));
  assert.equal(data.users.length, 0);
  assert.deepEqual(data.periods, baseline.periods.slice(0, -1));
  assert.equal(new Set(data.orders.map(o => o.trackingNumber)).size, 36);
  const monthlyCounts = data.periods.map(month => {
    const sales = data.orders.filter(o => businessDate(o.createdAt).startsWith(month));
    assert(sales.length > 0);
    assert(sales.every(o => o.saleCompletedAt && businessDate(o.saleCompletedAt).startsWith(month)));
    return sales.length;
  });
  assert(new Set(monthlyCounts).size > 1);
  assert.equal(new Set(data.orders.map(o => o.customerId)).size, 12);
  assert.equal(new Set(data.orders.map(o => o.paymentMethod)).size, 4);
  assert(data.orders.some(o => o.sale.packages[0]!.quantity > 1));
  assert.deepEqual([...new Set(data.orders.map(o => o.sale.packages[0]!.packageId))].sort(), data.packages.map(p => p.packageId));
  assert(data.orders.every(o => Boolean(o.paymentReference) === ["Bank transfer", "Card"].includes(o.paymentMethod)));
  assert(data.orders.every(o => o.trackingNumber.startsWith(demoSupplementTracking) && o.agentId === null));
  assert(data.products.every(p => p.sku.startsWith("TNL-EDU-") && p.available > p.threshold));
  assert.doesNotMatch(JSON.stringify([data.customers, data.products, data.packages, data.orders]), /demo/i);
  assert(data.inventory.every(item => item.opening - item.sold === item.onHand && item.reserved === 0));
});

test("seed CLI refuses unconfirmed resets and production before connecting", () => {
  const path = fileURLToPath(new URL("../src/database/seed.ts", import.meta.url));
  const env = { ...process.env, DB_HOST: "127.0.0.1", DB_PORT: "1", DB_NAME: "tnl_seed_guard", DB_USER: "unused", DB_PASSWORD: "unused", JWT_SECRET: "seed-test-secret-with-at-least-32-characters", NODE_ENV: "test" };
  for (const args of [["--reset"], ["--reset", "--confirm=wrong"], ["--reset", "--append", "--confirm=tnl_seed_guard"], ["--unexpected"]]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", path, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert(!result.stderr.includes("ECONNREFUSED"), result.stderr);
  }
  const production = spawnSync(process.execPath, ["--import", "tsx", path, "--reset", "--confirm=tnl_seed_guard"], { env: { ...env, NODE_ENV: "production" }, encoding: "utf8" });
  assert.equal(production.status, 1);
  assert.match(production.stderr, /disabled in production/);
  const preview = spawnSync(process.execPath, ["--import", "tsx", path, "--check"], { env, encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /528 orders/);
  const appendPreview = spawnSync(process.execPath, ["--import", "tsx", path, "--append", "--check"], { env, encoding: "utf8" });
  assert.equal(appendPreview.status, 0, appendPreview.stderr);
  assert.match(appendPreview.stdout, /9 products, 3 packages, 12 customers, 36 orders/);
});

