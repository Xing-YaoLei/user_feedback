// Run with: npm run demo
import { createBus } from '../src/index.js';

const bus = createBus({
  now: () => 1_700_000_000_000,
  graph: {
    steps: [
      // Cheap direct route that would drop `amount`, so it can never serve a
      // subscriber that requires it.
      {
        id: 1,
        from: 'order.v1',
        to: 'order.v2',
        cost: 1,
        retains: ['orderId'],
        convert: (payload) => ({ orderId: payload.orderId }),
      },
      // A slightly pricier two-step route that keeps everything.
      {
        id: 2,
        from: 'order.v1',
        to: 'order.v3',
        cost: 2,
        retains: ['orderId', 'amount'],
        convert: (payload) => ({ ...payload, currency: 'EUR' }),
      },
      {
        id: 3,
        from: 'order.v3',
        to: 'order.v2',
        cost: 2,
        retains: ['orderId', 'amount'],
        convert: (payload) => ({ ...payload, compact: true }),
      },
    ],
  },
});

const audit = [];
bus.subscribe({
  id: 'audit',
  accepts: 'order.v3',
  requiredFields: ['amount'],
  mustDeliver: true,
  handler: (message, meta) => audit.push({ message, path: meta.path.map((s) => s.id) }),
});

bus.subscribe({
  id: 'legacy',
  accepts: 'order.v2',
  requiredFields: ['amount', 'orderId'],
});

bus.subscribe({
  id: 'raw',
  accepts: 'order.v1',
});

const publication = {
  version: 'order.v1',
  payload: { orderId: 'ORD-9001', amount: 199.5 },
  headers: { traceId: 'trace-abc' },
};

const result = bus.publish(publication);
console.log('status:', result.status);
for (const delivery of result.deliveries) {
  console.log(
    `  ${delivery.subscriberId} <- ${delivery.targetVersion} via [${delivery.path
      .map((s) => s.id)
      .join(', ')}]`,
    delivery.message,
  );
}
console.log('audit handler saw:', audit);
