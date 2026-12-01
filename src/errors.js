/**
 * Raised when the bus configuration (graph, subscriber contract, or call
 * arguments) is invalid. Configuration problems are always thrown synchronously
 * so that a bad graph can never silently produce wrong deliveries.
 */
export class BusConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BusConfigError';
    this.code = 'BUS_CONFIG_INVALID';
  }
}

/**
 * Internal helper: is the value a plain object (not null, not an array)?
 */
export function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

/**
 * Internal helper: describe a thrown value without losing information.
 */
export function describeError(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
