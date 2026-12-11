import { z } from "zod";

/** Browser-safe RPC input contract for immutable pick evidence. */
export const PickActionQuerySchema = z.union([
  z.object({ pick_id: z.string().min(1) }).strict(),
  z.object({ decision_id: z.string().min(1), generation: z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER), z.literal("latest")]) }).strict(),
  z.object({ card_key: z.string().min(1) }).strict(),
]);
export type PickActionQuery = z.infer<typeof PickActionQuerySchema>;

export type PickActionUnavailableReason =
  | "capture-absent"
  | "identity-conflict"
  | "declaration-conflict"
  | "relay-evidence-conflict";

export interface PickActionSummary {
  /** View-only count of participating picks outside this bounded history window. */
  earlier_count?: number;
  decision_id: string;
  generation: number;
  status: string;
  unavailable_reason?: PickActionUnavailableReason;
  observation_only: boolean;
  ordinary_continuation: boolean;
  target: string | null;
  deadline: string | null;
  deadline_outcome: string;
  first_failure: boolean;
  readback: string;
}
