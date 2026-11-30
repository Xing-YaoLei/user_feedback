/**
 * Structured rejection raised anywhere in the planning pipeline.
 *
 * The planner throws `AdmissionError` internally and converts it into a
 * rejected `AdmissionResult` at the boundary, so callers never see an
 * exception for anticipated plan failures.
 */

import type { Rejection } from './types.ts';

export class AdmissionError extends Error {
  rejection: Rejection;

  constructor(rejection: Rejection) {
    super(rejection.message);
    this.name = 'AdmissionError';
    this.rejection = rejection;
  }
}
