/**
 * What an operator's rebuild of a check leaves behind in the new check.
 *
 * When a check is rebuilt on a new transcript, the work people did in the old
 * check is carried into the new text where it still applies. Nothing in the
 * application writes these rows; it only has to read them for what they are.
 */

/**
 * The actor key of the notes that credit a carried-over fix. The body names
 * the person. The key is not an account: a segment's history shows it under a
 * label of its own, and it is not one of the people who worked on a recording.
 */
export const CARRIED_OVER_ACTOR_KEY = "system:carried-over";

export function isCarriedOverActor(actorKey: string | null): boolean {
  return actorKey === CARRIED_OVER_ACTOR_KEY;
}

/**
 * The command name of an approval copied from the archived check, under the
 * approver's own key and with the time of the original, where the new
 * segment's words are the ones that person approved. It is the same listening
 * as the original, so it must not be counted beside it.
 */
export const CARRIED_APPROVE_COMMAND = "carried_approve";
