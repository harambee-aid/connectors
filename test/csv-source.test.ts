import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CsvSource } from '../src/sources/csv.js';
import { SourceError } from '../src/sources/source.js';
import type { Submission } from '@harambee-aid/core';

const dir = mkdtempSync(join(tmpdir(), 'harambee-csv-'));
let n = 0;

function file(content: string): string {
  const p = join(dir, `f${n++}.csv`);
  writeFileSync(p, content);
  return p;
}

async function collect(src: CsvSource): Promise<Submission[]> {
  const out: Submission[] = [];
  for await (const s of src.read()) out.push(s);
  return out;
}

describe('CsvSource', () => {
  it.each([',', ';', '\t'])('detects an opted-in %j delimiter from the header', async (delimiter) => {
    const p = file(`_id${delimiter}label\r\nsynthetic-1${delimiter}example\r\n`);
    const rows = await collect(new CsvSource({ path: p, delimiter: 'auto' }));
    expect(rows[0]).toMatchObject({ id: 'synthetic-1', fields: { label: 'example' } });
  });

  it('ignores commas, escaped quotes, and newlines inside a quoted header', async () => {
    const p = file('\uFEFF_id;"label, with ""quotes""\nand commas"\nsynthetic-1;example\n');
    const rows = await collect(new CsvSource({ path: p, delimiter: 'auto' }));
    expect(rows[0]?.fields['label, with "quotes"\nand commas']).toBe('example');
  });

  it('does not inspect delimiter-like content in the data rows', async () => {
    const p = file('_id;label\nsynthetic-1;"many,commas,in,the,data"\n');
    const rows = await collect(new CsvSource({ path: p, delimiter: 'auto' }));
    expect(rows[0]?.fields['label']).toBe('many,commas,in,the,data');
  });

  it('falls back to comma for a header without delimiter evidence', async () => {
    const rows = await collect(new CsvSource({ path: file('_id\nsynthetic-1\n'), delimiter: 'auto' }));
    expect(rows[0]?.id).toBe('synthetic-1');
  });

  it('falls back to comma when header delimiter counts tie', async () => {
    const p = file('_id,label;note\nsynthetic-1,example\n');
    const rows = await collect(new CsvSource({ path: p, delimiter: 'auto' }));
    expect(rows[0]?.fields['label;note']).toBe('example');
  });

  it('keeps comma as the default unless detection is explicitly requested', async () => {
    const p = file('_id;label\nsynthetic-1;example\n');
    await expect(collect(new CsvSource({ path: p }))).rejects.toThrow(/no "_id" column/);
  });

  it('reads rows with id, time and all fields', async () => {
    const p = file(
      '_id,_submission_time,name,phone\n' +
        '101,2026-11-02T08:30:00,Amina Okoye,+254700000001\n' +
        '102,2026-11-02T09:10:00,"Okoye, Brian",+254700000002\n',
    );
    const rows = await collect(new CsvSource({ path: p }));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: '101', fields: { name: 'Amina Okoye' } });
    expect(rows[0]?.submittedAt.toISOString()).toBe('2026-11-02T08:30:00.000Z');
    expect(rows[1]?.fields['name']).toBe('Okoye, Brian');
  });

  it('strips a byte order mark', async () => {
    const p = file('﻿_id,name\n1,Amina\n');
    const rows = await collect(new CsvSource({ path: p }));
    expect(rows[0]?.id).toBe('1');
  });

  it('supports a custom delimiter and id column', async () => {
    const p = file('uuid;name\nabc;Amina\n');
    const rows = await collect(new CsvSource({ path: p, delimiter: ';', idColumn: 'uuid' }));
    expect(rows[0]).toMatchObject({ id: 'abc', fields: { name: 'Amina' } });
  });

  it('falls back to the file time when there is no submission time', async () => {
    const p = file('_id,name\n1,Amina\n');
    const rows = await collect(new CsvSource({ path: p }));
    expect(rows[0]?.submittedAt.getTime()).toBeGreaterThan(0);
  });

  it('fails clearly when the id column is missing', async () => {
    const p = file('name,phone\nAmina,+254700000001\n');
    await expect(collect(new CsvSource({ path: p }))).rejects.toThrow(/no "_id" column/);
  });

  it('fails on an empty or repeated id', async () => {
    const empty = file('_id,name\n,Amina\n');
    await expect(collect(new CsvSource({ path: empty }))).rejects.toThrow(/row 1 has an empty/);
    const dup = file('_id,name\n1,Amina\n1,Brian\n');
    await expect(collect(new CsvSource({ path: dup }))).rejects.toThrow(/row 2 repeats/);
  });

  it('fails when the file does not exist', async () => {
    const src = new CsvSource({ path: join(dir, 'missing.csv') });
    await expect(collect(src)).rejects.toThrow(SourceError);
  });
});
