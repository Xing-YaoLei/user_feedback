'use strict';

/**
 * Runnable walkthrough of the discovery-directory projection.
 *
 *   node examples/basic.js
 *
 * Everything here is deterministic: the document is fixed, and the only
 * "clock" is the directory's own revision counter, which advances once per
 * accepted update.
 */

const { createDirectory } = require('../src');

const document = {
  regions: {
    eu: { relay: { capability: 'edge', channel: 'eu-relay-1' } },
    us: { relay: { capability: 'edge', channel: 'us-relay-1' } },
  },
  instances: [
    {
      id: 'alpha',
      endpoints: [
        // Internal address: reachable by every caller.
        { id: 'alpha-direct', transport: 'direct', address: '10.0.0.10:443' },
        // Relayed address: only callers that can use relaying.
        { id: 'alpha-relay', transport: 'relay', region: 'eu', address: 'relay://eu/alpha' },
        // New-protocol entry: only callers that advertise `next`.
        { id: 'alpha-next', transport: 'next', address: 'tls://alpha.internal:443' },
      ],
    },
    {
      id: 'beta',
      endpoints: [
        // A direct address that still depends on the EU edge relay being up.
        {
          id: 'beta-direct',
          transport: 'direct',
          region: 'eu',
          requires: 'edge',
          address: '10.0.0.20:443',
        },
      ],
    },
  ],
};

const directory = createDirectory(document);

const legacy = [];
const modern = [];
directory.subscribe(['direct'], (event) => legacy.push(event));
directory.subscribe(['direct', 'relay', 'next'], (event) => modern.push(event));

console.log('legacy client view:');
console.log(JSON.stringify(legacy[0].view, null, 2));

console.log('\nmodern client view:');
console.log(JSON.stringify(modern[0].view, null, 2));

// One update: the EU relay goes away and alpha's internal address moves.
const next = structuredClone(document);
next.regions.eu.relay.available = false;
next.instances[0].endpoints[0].address = '10.0.0.11:443';

const result = directory.update(next);
console.log(`\nupdate accepted at revision ${result.revision}, ${result.notifications} subscriber(s) notified`);

console.log('\nlegacy diff:');
console.log(JSON.stringify(legacy.at(-1).changes, null, 2));

console.log('\nmodern diff:');
console.log(JSON.stringify(modern.at(-1).changes, null, 2));
