import { test } from 'node:test';
import assert from 'node:assert/strict';

import { restoreTarget } from '../src/domains/biforesting/restore-target.ts';

/** A restore goes to the uuid its snapshot was taken from. Anybody else needs snapshotOwner. */

const OWNER = 'aaaaaaaa-1111-4777-8666-555555555555';
const OTHER = 'bbbbbbbb-1111-4777-8666-555555555555';
const SNAP = { id: '65a000000000000000000001', uuid: OWNER, name: 'Old' };

function errorOf(r: ReturnType<typeof restoreTarget>): string {
  assert.ok('error' in r, 'refused');
  return r.error;
}

test('restore target: the uuid of the snapshot goes through, in any capitals, and is stored in small letters', () => {
  assert.deepEqual(restoreTarget(SNAP, { uuid: OWNER, name: 'New' }, []), { target: { uuid: OWNER, name: 'New' } });
  assert.deepEqual(restoreTarget(SNAP, { uuid: OWNER.toUpperCase() }, []), { target: { uuid: OWNER } });
  assert.deepEqual(restoreTarget({ ...SNAP, uuid: OWNER.toUpperCase() }, { uuid: OWNER }, []), { target: { uuid: OWNER } });
});

test('restore target: another uuid is refused, unless snapshotOwner is the uuid of the snapshot', () => {
  const refused = errorOf(restoreTarget(SNAP, { uuid: OTHER, name: 'Old' }, []));
  for (const part of [SNAP.id, OWNER, OTHER, 'flags.snapshotOwner']) assert.ok(refused.includes(part), `the text names ${part}`);
  errorOf(restoreTarget(SNAP, { uuid: OTHER }, [], OTHER));
  assert.deepEqual(restoreTarget(SNAP, { uuid: OTHER }, [], OWNER.toUpperCase()), { target: { uuid: OTHER } });
});

test('restore target: a name becomes the uuid of its holder today, or of the snapshot when nobody has it now', () => {
  assert.deepEqual(restoreTarget(SNAP, { name: 'New' }, [OWNER]), { target: { name: 'New', uuid: OWNER } }, 'renamed since');
  assert.deepEqual(restoreTarget(SNAP, { name: 'old' }, []), { target: { name: 'old', uuid: OWNER } }, 'given up');
});

test('restore target: a name somebody else has today is refused, unless snapshotOwner is the uuid of the snapshot', () => {
  assert.match(errorOf(restoreTarget(SNAP, { name: 'Old' }, [OTHER])), /the name Old belongs to bbbbbbbb-/);
  assert.deepEqual(restoreTarget(SNAP, { name: 'Old' }, [OTHER], OWNER), { target: { name: 'Old', uuid: OTHER } });
});

test('restore target: a name of nobody or of two players needs the uuid, also with snapshotOwner', () => {
  assert.match(errorOf(restoreTarget(SNAP, { name: 'Typo' }, [], OWNER)), /nobody is known as Typo/);
  assert.match(errorOf(restoreTarget(SNAP, { name: 'Old' }, [OWNER, OTHER], OWNER)), /2 players have the name Old/);
});
