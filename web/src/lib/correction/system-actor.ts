/**
 * Actor keys that stand for the system rather than an account.
 *
 * When a check is rebuilt on a new transcript, the fixes people made in the
 * old check are carried into the new text, and each such segment gets a note
 * under this key whose body names the person. The key is not an account: a
 * segment's history shows it under a label of its own, and it is not one of
 * the people who worked on a recording.
 */
export const CARRIED_OVER_ACTOR_KEY = "system:carried-over";

export function isCarriedOverActor(actorKey: string | null): boolean {
  return actorKey === CARRIED_OVER_ACTOR_KEY;
}
