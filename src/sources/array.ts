import type { Submission } from '@harambee-aid/core';
import type { SubmissionSource } from './source.js';

// Serves submissions from memory, so the pipeline can be tried without a file or a server.
export class ArraySource implements SubmissionSource {
  private readonly submissions: Submission[];

  constructor(submissions: readonly Submission[]) {
    // copied so that later edits to the caller's array can't change what a read yields
    this.submissions = [...submissions];
  }

  async *read(): AsyncIterable<Submission> {
    for (const submission of this.submissions) yield submission;
  }
}