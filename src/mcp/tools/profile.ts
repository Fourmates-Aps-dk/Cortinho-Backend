import { z } from "zod";
import { getProfile, updateProfile, updateProfileSchema } from "../../services/profileService.js";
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
  defineTool({
    name: "update_profile",
    description:
      "Change the user's own profile (only the fields you pass): name, preferred display currency (USD, EUR, GBP or DKK; stored prices stay USD), username, public-profile settings, bio, avatar. Returns the updated profile.",
    input: updateProfileSchema,
    policy: { permissions: ["write"], destructive: false, idempotent: true },
    run: async (ctx, patch) => {
      const r = await updateProfile(ctx.dbUserId, patch);
      if ("error" in r) return toolError("That username is taken.", "conflict");
      const p = await getProfile(ctx.dbUserId); // same public shape as get_profile; the write cleared the cache
      if (!p) return toolError(`User ${ctx.dbUserId} not found.`, "not_found");
      const { clerkId: _c, ...profile } = p;
      return ok({ profile, targetIds: { userId: ctx.dbUserId } }, "Updated the profile.");
    },
  }),
];
