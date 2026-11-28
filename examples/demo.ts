import { Kernel } from '../src/index.ts';

// Minimal end-to-end demo against the wall-clock scheduler.
const kernel = new Kernel({
  onDiagnostic: (d) => console.error('diagnostic:', d.kind, 'op', d.opId, d.error),
});

const ch = kernel.channel<string>();

const receiver = ch.recv();
const sender = ch.send('hello');
console.log('receiver got:', await receiver.promise);
console.log('sender got:', await sender.promise);

// Multi-branch select with a deadline.
const a = kernel.channel<string>();
const b = kernel.channel<string>();
setTimeout(() => {
  b.send('from-b');
}, 20);
const winner = await kernel.select(
  [
    { kind: 'recv', channel: a },
    { kind: 'recv', channel: b },
  ],
  { deadline: Date.now() + 1000 },
).promise;
console.log('select outcome:', winner);
