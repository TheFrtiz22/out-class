import { z } from "zod";

/** The two-step sign-in requests (lib/two-step-core.ts). Kept apart so the mobile operation list can
 * check input without loading the database and email code. */
const code = z.string().regex(/^\d{6}$/);
export const twoStepInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("enroll"), password: z.string().min(1).max(200).optional(), turnstileToken: z.string().max(2048).optional() }).strict(),
  z.object({ action: z.literal("confirm"), factorId: z.string().min(1).max(100), code }).strict(),
  z.object({ action: z.literal("challenge"), code }).strict(),
  z.object({ action: z.literal("disable"), code }).strict(),
]);
export type TwoStepInput = z.infer<typeof twoStepInput>;
