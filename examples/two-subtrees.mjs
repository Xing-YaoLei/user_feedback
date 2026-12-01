/**
 * Two sibling subtrees: the left subtree waits for a maintenance request
 * while the right subtree keeps being accessed, then the grant order of
 * requests inside the left subtree is printed for comparison.
 *
 * Run with: node examples/two-subtrees.mjs
 */
import { TreeLock } from '../index.js';

const lock = new TreeLock();

const log = (line) => console.log(line);
const track = (label, promise) =>
  promise.then((credential) => {
    log(`granted ${label.padEnd(22)} id=${credential.id} ` +
      `${credential.mode.padEnd(11)} ${credential.path}`);
    return credential;
  });

async function main() {
  // A reader already inside /left makes the maintenance request wait.
  const leftReader = await track('left read #0', lock.read('/left/item'));

  // This maintenance request now parks, waiting for leftReader.
  const maintenance = track('left maintenance', lock.maintain('/left'));

  // Readers submitted afterwards overlap the maintenance and queue behind it.
  const leftRead1 = track('left read #1', lock.read('/left/item'));
  const leftRead2 = track('left read #2', lock.read('/left/other'));

  // Sibling subtree: independent branch, granted immediately.
  const rightA = await track('right read #a', lock.read('/right/item'));
  const rightB = await track('right read #b', lock.read('/right/deep/leaf'));

  log('');
  log(`queue while /left waits: ${lock.pendingCount} request(s)`);
  log(`held credentials:        ${lock.holderCount}`);

  // The left reader lets go: maintenance is granted, its readers still wait.
  leftReader.release();
  const maintenanceCredential = await maintenance;
  log(`queue behind /left maintenance: ${lock.pendingCount} request(s)`);

  // Right subtree progress continues even while /left is maintained.
  const rightC = await track('right read #c', lock.read('/right/item'));
  log(`right subtree still flowing (holders=${lock.holderCount})`);

  // Maintenance finishes; the queued left readers are granted in order.
  maintenanceCredential.release();
  const leftOne = await leftRead1;
  const leftTwo = await leftRead2;

  log('');
  log('grant order inside /left (submission order wins):');
  for (const entry of lock.journal()) {
    if (entry.path.startsWith('/left') && entry.event === 'grant') {
      log(`  id=${entry.id} ${entry.mode} ${entry.path}`);
    }
  }

  leftOne.release();
  leftTwo.release();
  rightA.release();
  rightB.release();
  rightC.release();

  await lock.whenIdle();
  log('');
  log('all credentials released; lock is idle');
}

await main();
