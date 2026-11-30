import assert from "node:assert/strict";
import { test } from "node:test";
import { campaignBody } from "../src/features/campaigns/validation.js";

test("campaign dates and send time use the Philippine calendar", (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-30T17:00:00Z"));
  const draft = {
    name: "December offer",
    content: "New offer",
    startDate: "2026-12-01",
    endDate: "2026-12-02",
  };
  const scheduled = { ...draft, status: "SCHEDULED", scheduledAt: "2026-12-01T01:01:00+08:00" };
  assert.equal(campaignBody.safeParse(draft).success, true);
  assert.equal(campaignBody.safeParse(scheduled).success, true);

  for (const [input, field] of [
    [{ ...draft, startDate: "2026-11-30" }, "startDate"],
    [{ ...draft, endDate: draft.startDate }, "endDate"],
    [{ ...scheduled, scheduledAt: "2026-12-01T01:00:00+08:00" }, "scheduledAt"],
    [{ ...scheduled, scheduledAt: "2026-12-02T16:00:00Z" }, "scheduledAt"],
  ] as const) {
    const result = campaignBody.safeParse(input);
    assert.equal(result.success, false);
    assert.ok(result.error.issues.some((issue) => issue.path[0] === field));
  }
});
