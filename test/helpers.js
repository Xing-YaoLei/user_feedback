import { MessageBroker, ManualClock } from '../src/index.js';

/**
 * Create a broker wired to a controllable manual clock.
 * @param {object} [options] Broker options overrides.
 * @returns {{broker: MessageBroker, clock: ManualClock}}
 */
export function createTestBroker(options = {}) {
  const clock = new ManualClock(options.start ?? 0);
  const broker = new MessageBroker({ now: clock.now, ...options });
  return { broker, clock };
}

/**
 * Publish `count` messages (`{ n: i }`) to a topic and return the publish
 * results in order.
 * @param {MessageBroker} broker
 * @param {string} topic
 * @param {number} count
 * @param {object} [base] Extra fields merged into each payload.
 */
export function publishMany(broker, topic, count, base = {}) {
  const results = [];
  for (let i = 1; i <= count; i += 1) {
    results.push(broker.publish(topic, { n: i, ...base }));
  }
  return results;
}
