import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { feedSseBuffer, parseSseEvent } from './sse';

/**
 * Property-based tests for the extension's parsers: invariants that must hold
 * for every input, not just the examples.
 */

/** Feeds a stream split at cumulative cut points through the SSE buffer and collects the parsed events. */
function parseStreamSplits(events: unknown[], cutPoints: number[]): unknown[] {
  const stream = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

  // split the stream at the cumulative cut points
  const cuts = new Set<number>();
  let total = 0;
  for (const cut of cutPoints) {
    total += cut;
    cuts.add(Math.min(total, stream.length));
  }
  const chunks: string[] = [];
  let start = 0;
  for (const end of [...cuts, stream.length].sort((a, b) => a - b)) {
    chunks.push(stream.slice(start, end));
    start = end;
  }

  const collected: unknown[] = [];
  let buffer = '';
  for (const chunk of chunks) {
    const frame = feedSseBuffer(buffer, chunk);
    buffer = frame.buffer;
    for (const raw of frame.events) {
      const event = parseSseEvent(raw);
      if (event !== null) {
        collected.push(event);
      }
    }
  }

  return collected;
}

describe('feedSseBuffer (property)', () => {
  it('collects the same events however a stream is split into chunks', async () => {
    const event = fc.oneof(
      fc.record({ type: fc.constant('downloadStart' as const), videoTitle: fc.string() }),
      fc.record({ type: fc.constant('downloadProgress' as const), progress: fc.nat(), message: fc.string() }),
      fc.record({ type: fc.constant('downloadComplete' as const), message: fc.string() }),
      fc.record({ type: fc.constant('downloadError' as const), error: fc.string() }),
    );

    await fc.assert(
      fc.property(
        fc.array(event, { maxLength: 10 }),
        fc.array(fc.integer({ min: 1, max: 20 }), { minLength: 1, maxLength: 20 }),
        (events, cutPoints) => {
          expect(parseStreamSplits(events, cutPoints)).toEqual(events);
        },
      ),
    );
  });
});

describe('parseSseEvent (property)', () => {
  it('never throws and returns null or a well-formed event', async () => {
    await fc.assert(
      fc.property(fc.string(), (raw) => {
        const event = parseSseEvent(raw);
        if (event !== null) {
          expect(['downloadStart', 'downloadProgress', 'downloadComplete', 'downloadError']).toContain(event.type);
        }
      }),
    );
  });
});
