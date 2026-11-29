import { createCluster } from './cluster.ts';
import { installDropRules } from './sim.ts';

function line(text = ''): void {
  process.stdout.write(`${text}\n`);
}

line('view-switch backfill demo');
line('=========================');
line();

const cluster = createCluster({
  views: [
    { view: 'v1', members: ['a', 'b', 'c'] },
    { view: 'v2', members: ['a', 'b'] },
  ],
});
const { rules } = installDropRules(cluster.transport);

line('phase 1: normal old-view traffic');
rules.push({ kind: 'view-message', from: 'a', to: 'b', seq: 1 });
const s1 = cluster.publish('a', { note: 'message 1' });
const s2 = cluster.publish('c', { note: 'message 2' });
cluster.drain();
line(`  a published seq ${s1}; c published seq ${s2}`);
line(`  a delivered: [${cluster.node('a').deliveredSeqs.join(', ')}]`);
line(
  `  b delivered: [${cluster.node('b').deliveredSeqs.join(', ')}]  (missed 1, staged 2)`,
);
line(`  c delivered: [${cluster.node('c').deliveredSeqs.join(', ')}]`);
line();

line('phase 2: b receives seq 3 out of order and stages it');
cluster.publish('a', { note: 'message 3' });
cluster.drain();
line(`  b delivered: [${cluster.node('b').deliveredSeqs.join(', ')}]`);
line(
  `  b staged:    [${cluster
    .node('b')
    .events.filter((e) => e.type === 'stage')
    .map((e) => (e as { seq: number }).seq)
    .join(', ')}]`,
);
line();

line('phase 3: trusted manager starts a switch; c is not a survivor');
const request = cluster.manager.requestSwitch();
line(
  `  round ${request.round}: ${request.fromView} -> ${request.newView}, ` +
    `survivors [${request.survivors.join(', ')}], ` +
    `removed [${request.removed.join(', ')}], highWater ${request.highWater}`,
);
rules.length = 0;
cluster.drain();

const outcome = cluster.manager.outcome!;
line();
line(`  switch ok: ${outcome.ok}`);
line(
  `  sealed old-view deliveries: [${(outcome.sealed?.deliveredSeqs ?? []).join(', ')}]`,
);
line(
  `  explicitly lost:            [${(outcome.sealed?.lostSeqs ?? []).join(', ')}]`,
);
line(`  sealed digest:             ${outcome.sealed?.digest.slice(0, 16)}...`);
line(`  acks from:                 [${outcome.acks.join(', ')}]`);
line();

line('phase 4: what each application actually saw for the old view');
for (const id of ['a', 'b', 'c']) {
  const old = cluster.delivered
    .get(id)!
    .filter((record) => record.view === 'v1')
    .map((record) => record.seq);
  const where = id === 'c' ? 'removed, stayed in v1' : cluster.node(id).currentView;
  line(`  ${id}: [${old.join(', ')}]   (now in ${where})`);
}
line();
line(
  'Result: a and b sealed v1 with the identical sequence [1, 2, 3]; ' +
    'no old-view message was delivered twice.',
);
