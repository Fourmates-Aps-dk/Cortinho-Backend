import { z } from "zod";
import { getProfile } from "../../services/profileService.js";
import { defineTool, ok, toolError } from "../registry.js";

export const profileTools = [
  defineTool({
    name: "get_profile",
    description:
      "Get the user's own profile: name, email, preferred display currency (USD, EUR, GBP or DKK), username, public-profile settings and bio.",
    input: z.object({}),
    policy: { permissions: ["read"], destructive: false },
    run: async (ctx) => {
      const p = await getProfile(ctx.dbUserId);
      if (!p) return toolError(`User ${ctx.dbUserId} not found.`, "not_found");
      const { clerkId: _c, ...profile } = p; // internal auth id, not useful to a model
      return ok({ profile }, `Profile for ${profile.username ?? profile.email}.`);
    },
  }),
];
