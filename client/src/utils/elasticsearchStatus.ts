import { useSyncExternalStore } from 'react';

/**
 * Whether Elasticsearch is reachable, and whether it takes writes, as one
 * small store instead of a context.
 *
 * Three things decide whether Elasticsearch counts as reachable: the
 * `/api/health` poll (the banner owns that), the `elasticsearch` field of the
 * `/api/status` answer the channel console reads (useStatus), and any API
 * answer that comes back with `code: 'elasticsearch_unavailable'`. The last
 * one matters because a user who hits search while the cluster is down should
 * see the banner at once, not after the next poll. Whether writes are refused
 * comes from the poll alone: a cluster that refuses writes still answers every
 * read.
 */

export type ElasticsearchState = 'unknown' | 'ok' | 'down';

let state: ElasticsearchState = 'unknown';
let writesRefused = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getElasticsearchState(): ElasticsearchState {
  return state;
}

/**
 * The health probe's verdict. It is the authority in both directions: it is
 * the check that also rebuilds the server's client, and the banner's retry
 * drives it.
 */
export function setElasticsearchState(next: ElasticsearchState): void {
  if (next === state) {
    return;
  }
  state = next;
  emit();
}

/** A request found the cluster unreachable (503, or a status that says so) */
export function reportElasticsearchUnavailable(): void {
  setElasticsearchState('down');
}

/**
 * A request found the cluster reachable. Only evidence, never a clearance: a
 * single status read must not hide the banner while the probe still says the
 * dependency is gone.
 */
export function reportElasticsearchReachable(): void {
  if (state !== 'down') {
    setElasticsearchState('ok');
  }
}

export function getWritesRefused(): boolean {
  return writesRefused;
}

/**
 * What the health check says about writes: true while the cluster answers but
 * refuses them, as it does on a nearly full disk. Search keeps working then,
 * so the reachable or down state is left as it is.
 */
export function setWritesRefused(next: boolean): void {
  if (next === writesRefused) {
    return;
  }
  writesRefused = next;
  emit();
}

/**
 * One subscription for both values. Each hook compares only its own value (its
 * useSyncExternalStore snapshot), so a change to one value does not re-render
 * the readers of the other.
 */
export function subscribeElasticsearchState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tests, and a page that wants to start from a clean slate */
export function resetElasticsearchState(): void {
  state = 'unknown';
  writesRefused = false;
  emit();
}

/** Reactive read of the store, without polling */
export function useElasticsearchState(): ElasticsearchState {
  return useSyncExternalStore(subscribeElasticsearchState, getElasticsearchState, getElasticsearchState);
}

/** Reactive read of whether Elasticsearch refuses writes, on the same subscription */
export function useWritesRefused(): boolean {
  return useSyncExternalStore(subscribeElasticsearchState, getWritesRefused, getWritesRefused);
}
