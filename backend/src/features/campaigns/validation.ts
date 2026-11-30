import { z } from "zod";

const manilaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Manila",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const campaignBody = z
  .object({
    name: z.string().trim().min(2).max(180),
    targetAudience: z.string().max(500).default("All eligible customers"),
    content: z.string().min(2).max(100000),
    startDate: z.string().date(),
    endDate: z.string().date(),
    status: z.enum(["DRAFT", "SCHEDULED"]).default("DRAFT"),
    audienceType: z.enum(["ALL", "SELECTED"]).default("ALL"),
    customerIds: z.array(z.number().int().positive()).max(10000).default([]),
    scheduledAt: z.string().datetime({ offset: true }).nullable().default(null),
  })
  .refine((v) => v.endDate > v.startDate, {
    path: ["endDate"],
    message: "End date must be later than start date",
  })
  .refine(
    (v) => v.audienceType !== "SELECTED" || v.customerIds.length > 0,
    "Select at least one customer",
  )
  .refine((v) => v.status !== "SCHEDULED" || Boolean(v.scheduledAt), {
    path: ["scheduledAt"],
    message: "Scheduled campaigns require a send time",
  })
  .superRefine((v, ctx) => {
    const now = Date.now();
    if (v.startDate < manilaDate.format(now)) {
      ctx.addIssue({ code: "custom", path: ["startDate"], message: "Start date must be today or later in Philippine time" });
    }
    if (!v.scheduledAt) return;

    const sendTime = Date.parse(v.scheduledAt);
    if (!Number.isFinite(sendTime) || sendTime <= now) {
      ctx.addIssue({ code: "custom", path: ["scheduledAt"], message: "Send time must be in the future" });
      return;
    }
    const sendDate = manilaDate.format(sendTime);
    if (sendDate < v.startDate || sendDate > v.endDate) {
      ctx.addIssue({ code: "custom", path: ["scheduledAt"], message: "Send time must fall within the campaign date window" });
    }
  });
