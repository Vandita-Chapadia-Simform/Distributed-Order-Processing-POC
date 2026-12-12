import { connectRabbit, declareTopology, deleteTopology, systemTopology, type Rabbit } from '@dop/messaging';
import { createTestDb, testPrefix, testUrls, waitFor, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startInventory, type RunningInventory } from './inventory';
import { inventoryMigrations } from './migrations';

let db: TestDb;
let admin: Rabbit;
let inventory: RunningInventory;
const lost: Error[] = [];
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });

beforeAll(async () => {
  db = await createTestDb(testUrls.inventory, inventoryMigrations());
  admin = await connectRabbit(testUrls.rabbit);
  await declareTopology(admin.channel, topo.spec);
  inventory = await startInventory({
    pool: db.pool,
    rabbit: await connectRabbit(testUrls.rabbit),
    topology: topo,
    relayPollMs: 20,
    onLost: (err) => lost.push(err),
  });
});
afterAll(async () => {
  await inventory.stop();
  await deleteTopology(admin.channel, topo.spec);
  await admin.close();
  await db.drop();
});

it('tells its host when the broker takes the commands queue away, so the host can restart it', async () => {
  await admin.channel.deleteQueue(topo.queues.inventoryCommands);
  await waitFor(async () => lost.length > 0);
  expect(lost[0]?.message).toMatch(/inventory\.commands/);
});
