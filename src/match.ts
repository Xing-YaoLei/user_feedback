/**
 * MQTT topic filter matching: `+` single-level wildcard, `#` trailing
 * multi-level wildcard, and the `$`-topic boundary rule (a filter whose first
 * level is a wildcard never matches a topic starting with `$`).
 */

export function isValidFilter(filter: string): boolean {
  if (filter.length === 0) return false;
  const levels = filter.split('/');
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i]!;
    if (level.includes('#') && !(level === '#' && i === levels.length - 1)) return false;
    if (level.includes('+') && level !== '+') return false;
  }
  return true;
}

export function isValidTopic(topic: string): boolean {
  return topic.length > 0 && !topic.includes('+') && !topic.includes('#');
}

export function matchFilter(filter: string, topic: string): boolean {
  const fLevels = filter.split('/');
  const tLevels = topic.split('/');

  // $-boundary: wildcard first levels (+/#) never match $-topics.
  const firstTopic = tLevels[0]!;
  if (firstTopic.startsWith('$') && (fLevels[0] === '+' || fLevels[0] === '#')) {
    return false;
  }

  for (let i = 0; i < fLevels.length; i++) {
    const f = fLevels[i]!;
    if (f === '#') {
      // Valid filters only have trailing '#'; it matches the remaining levels,
      // including zero (e.g. filter "a/#" matches topic "a").
      return i === fLevels.length - 1;
    }
    if (i >= tLevels.length) return false;
    if (f === '+') continue;
    if (f !== tLevels[i]) return false;
  }
  return fLevels.length === tLevels.length;
}

/**
 * A shared subscription filter is `$share/<group>/<topic-filter>`. The literal
 * `$share` prefix is case-sensitive and both `<group>` and `<topic-filter>` must
 * be non-empty. The group name is a single level (it may not contain `/`, `+`
 * or `#`); the remainder is validated as an ordinary topic filter.
 */
export interface SharedFilterParts {
  group: string;
  filter: string;
}

export function parseSharedFilter(filter: string): SharedFilterParts | null {
  if (!filter.startsWith('$share/')) return null;
  const rest = filter.slice('$share/'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return null; // missing topic-filter
  const group = rest.slice(0, slash);
  const topicFilter = rest.slice(slash + 1);
  if (group.length === 0) return null;
  if (group.includes('+') || group.includes('#')) return null;
  if (!isValidFilter(topicFilter)) return null;
  return { group, filter: topicFilter };
}

/** True when the filter text uses the (case-sensitive) `$share/` prefix. */
export function isSharedSubscriptionFilter(filter: string): boolean {
  return filter.startsWith('$share/');
}
