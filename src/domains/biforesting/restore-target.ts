import type { OpTarget } from '../../plugins/biforesting-link/types.js';

/**
 * Who a `restore_inventory` goes to (pure, unit-tested). A snapshot belongs to the uuid it was
 * taken from, so the stored target always gets a uuid: the name in it can be somebody else's by the
 * time the op runs.
 *
 * Another player gets the snapshot only when the target has their uuid and `snapshotOwner`
 * (`flags.snapshotOwner` of the request) is the uuid of the snapshot. That shows the caller knows
 * whose snapshot it is. A name alone never goes to anybody but the owner.
 *
 * @param nameHolders The uuids that have `target.name` today. Read only when the target has no uuid.
 */
export function restoreTarget(
  snap: { id: string; uuid: string; name: string },
  target: OpTarget,
  nameHolders: string[],
  snapshotOwner?: string,
): { target: OpTarget } | { error: string } {
  const owner = snap.uuid.toLowerCase();
  const name = target.name ?? '';
  let uuid = target.uuid?.toLowerCase();
  if (!uuid) {
    if (nameHolders.length > 1) {
      return { error: `${nameHolders.length} players have the name ${name}: ${nameHolders.join(', ')}. Send the uuid of the player` };
    }
    uuid = nameHolders[0] ?? (name.toLowerCase() === snap.name.toLowerCase() ? owner : undefined);
    if (!uuid) return { error: `snapshot ${snap.id} is from ${snap.name} (${owner}), and nobody is known as ${name}. Send the uuid of the player` };
  }
  if (uuid !== owner && !(target.uuid && snapshotOwner?.toLowerCase() === owner)) {
    const other = target.uuid ? `the target is ${uuid}` : `the name ${name} belongs to ${uuid} today`;
    return {
      error:
        `snapshot ${snap.id} is from ${snap.name} (${owner}), but ${other}. ` +
        `To restore it to its owner, send that uuid as the target. To give it to the other player, send their uuid and flags.snapshotOwner: '${owner}'`,
    };
  }
  return { target: { ...target, uuid } };
}
