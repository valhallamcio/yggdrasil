import type { Db } from 'mongodb';
import { getClient } from '../../core/database/client.js';
import { escapeRegex } from './inv-store.js';

/** `bifrost.players` has one document per uuid with the name of the last login. */
interface PlayerNameDoc {
  uuid: string;
  username: string;
}

let dbProvider: () => Db = () => getClient().db('bifrost');

/** Test seam: mirror of inv-store's. */
export function setPlayerNamesDbProvider(provider: () => Db): void {
  dbProvider = provider;
}

/**
 * The uuids that have a name today, capitals aside. Two of them when an earlier holder has not
 * logged in since the name changed hands.
 */
export async function uuidsWithName(name: string): Promise<string[]> {
  const docs = await dbProvider()
    .collection<PlayerNameDoc>('players')
    .find({ username: { $regex: `^${escapeRegex(name)}$`, $options: 'i' } }, { projection: { uuid: 1 }, maxTimeMS: 5_000 })
    .toArray();
  return docs.map((d) => d.uuid.toLowerCase());
}
