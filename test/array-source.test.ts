import { describe, expect, it } from 'vitest';
import { ArraySource } from '../src/sources/array.js';
import type { Submission } from '@harambee-aid/core';

async function collect(src: ArraySource): Promise<Submission[]> {
  const out: Submission[] = [];
  for await (const s of src.read()) out.push(s);
  return out;
}

function sample(id: string): Submission {
  return { id, submittedAt: new Date('2026-01-01T00:00:00Z'), fields: { label: 'example' } };
}

describe('ArraySource', () => {
  it('yields the submissions in order', async () => {
    const subs = [sample('synthetic-1'), sample('synthetic-2')];
    expect(await collect(new ArraySource(subs))).toEqual(subs);
  });

  it('can be read more than once', async () => {
    const src = new ArraySource([sample('synthetic-1'), sample('synthetic-2')]);
    expect(await collect(src)).toEqual(await collect(src));
  });

  it('is not changed by edits to the array it was given', async () => {
    const subs = [sample('synthetic-1')];
    const src = new ArraySource(subs);
    subs.push(sample('synthetic-2'));
    expect((await collect(src)).map((s) => s.id)).toEqual(['synthetic-1']);
  });

  it('yields nothing for an empty array', async () => {
    expect(await collect(new ArraySource([]))).toEqual([]);
  });
});