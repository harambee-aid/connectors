import { createReadStream, statSync } from 'node:fs';
import { parse } from 'csv-parse';
import type { Submission } from '@harambee-aid/core';
import { SourceError, parseSubmissionTime, type SubmissionSource } from './source.js';

export interface CsvSourceOptions {
  path: string;
  idColumn?: string;
  /** Use 'auto' to detect comma, semicolon, or tab from the header. */
  delimiter?: string;
}

const TIME_COLUMN = '_submission_time';

async function detectDelimiter(path: string): Promise<string> {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  let hasContent = false;
  const choose = (): string => {
    const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const [delimiter, count] = ranked[0]!;
    return count > 0 && count > ranked[1]![1] ? delimiter : ',';
  };

  // Stop after the first non-empty logical record, not the first physical
  // line: a quoted header may contain newlines. Doubled quotes toggle twice,
  // keeping their enclosed delimiters out of the counts, even across chunks.
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    for (const char of chunk as string) {
      if (char === '"') {
        quoted = !quoted;
        hasContent = true;
      } else if (!quoted && (char === '\n' || char === '\r')) {
        if (hasContent) return choose();
      } else {
        if (/\S/.test(char)) hasContent = true;
        if (!quoted && Object.hasOwn(counts, char)) counts[char]! += 1;
      }
    }
  }
  return choose();
}

export class CsvSource implements SubmissionSource {
  private readonly path: string;
  private readonly idColumn: string;
  private readonly delimiter: string;

  constructor(opts: CsvSourceOptions) {
    this.path = opts.path;
    this.idColumn = opts.idColumn ?? '_id';
    this.delimiter = opts.delimiter ?? ',';
  }

  async *read(): AsyncIterable<Submission> {
    let fallbackTime: Date;
    try {
      fallbackTime = statSync(this.path).mtime;
    } catch (err) {
      throw new SourceError(`cannot read csv at ${this.path}: ${(err as Error).message}`);
    }

    const delimiter = this.delimiter === 'auto' ? await detectDelimiter(this.path) : this.delimiter;
    const parser = createReadStream(this.path).pipe(
      parse({
        columns: true,
        bom: true,
        trim: true,
        skip_empty_lines: true,
        delimiter,
      }),
    );

    const seen = new Set<string>();
    let row = 0;
    for await (const record of parser as AsyncIterable<Record<string, string>>) {
      row += 1;
      if (row === 1 && !(this.idColumn in record)) {
        throw new SourceError(`csv has no "${this.idColumn}" column`);
      }

      const id = record[this.idColumn];
      if (!id) throw new SourceError(`row ${row} has an empty "${this.idColumn}"`);
      if (seen.has(id)) throw new SourceError(`row ${row} repeats submission id ${id}`);
      seen.add(id);

      const submittedAt = parseSubmissionTime(record[TIME_COLUMN], fallbackTime);
      yield { id, submittedAt, fields: record };
    }
  }
}
