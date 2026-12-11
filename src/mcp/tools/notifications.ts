import { z } from "zod";
import { listNotifications } from "../../services/notificationService.js";
import { defineTool, ok, toOutput } from "../registry.js";

export const notificationTools = [
  defineTool({
    name: "list_notifications",
    description:
      "List the user's most recent in-app notifications (e.g. wishlist price alerts), newest first, with the total unread count. Returns { items, unread }.",
    input: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
    policy: { permissions: ["read"], destructive: false },
    run: async (ctx, { limit }) => {
      const r = await listNotifications(ctx.dbUserId, limit);
      return ok({ items: r.items.map((n) => toOutput(n)), unread: r.unread }, `${r.items.length} notifications, ${r.unread} unread.`);
    },
  }),
];
