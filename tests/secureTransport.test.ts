import assert from 'node:assert/strict';
import test from 'node:test';
import { createIdentity, serializeIdentity, restoreIdentity, makeInvite, parseInvite, createHostTransport, createClientTransport } from '../utils/secureTransport';

const identities = Promise.all([createIdentity(), createIdentity(), createIdentity()]);
const connected = async () => {
  const [hostIdentity, aliceIdentity, bobIdentity] = await identities;
  const host = createHostTransport(hostIdentity, 'SEEP');
  const alice = createClientTransport(aliceIdentity, 'SEEP', hostIdentity.publicKey);
  const bob = createClientTransport(bobIdentity, 'SEEP', hostIdentity.publicKey);
  const aliceHello = await alice.hello();
  const welcome = (await host.receive(aliceHello)).reply!;
  assert.equal((await alice.receive(welcome)).ready, true);
  assert.equal((await bob.receive((await host.receive(await bob.hello())).reply!)).ready, true);
  return { hostIdentity, aliceIdentity, bobIdentity, host, alice, bob, aliceHello, welcome };
};

test('complete invitations preserve the host key and identities survive reload', async () => {
  const [hostIdentity] = await identities;
  const invite = makeInvite('SEEP', hostIdentity.publicKey);
  assert.deepEqual(parseInvite(invite), { roomId: 'SEEP', hostPublicKey: hostIdentity.publicKey });
  assert.deepEqual(parseInvite(`https://seep.example/#${invite}`), parseInvite(invite));
  assert.equal(parseInvite('SEEP'), null);
  assert.equal(parseInvite(`SEEP.${hostIdentity.publicKey.toUpperCase()}.extra`), null);
  const restored = await restoreIdentity(await serializeIdentity(hostIdentity));
  assert.equal(restored.peerId, hostIdentity.peerId);
  assert.equal(restored.publicKey, hostIdentity.publicKey);
});

test('private state is readable only by its intended authenticated peer', async () => {
  const { host, alice, bob, aliceIdentity, bobIdentity } = await connected();
  const payload = { type: 'SYNC_STATE', secret: 'private-jack-spades-card', large: 'x'.repeat(140_000) };
  const packet = await host.seal(aliceIdentity.peerId, payload);
  assert.equal(JSON.stringify(packet).includes(payload.secret), false);
  assert.deepEqual(await bob.receive(packet), {});
  assert.deepEqual(await bob.receive({ ...packet, to: bobIdentity.peerId }), {});
  assert.deepEqual((await alice.receive(packet)).message?.payload, payload);
});

test('plaintext fallback, claimed peer IDs, tampered data, and unpinned hosts are rejected', async () => {
  const { host, alice, bob, hostIdentity, aliceIdentity, bobIdentity } = await connected();
  assert.deepEqual(await host.receive({ type: 'CLIENT_ACTION', originatorPeerId: aliceIdentity.peerId, payload: {} }), {});
  assert.deepEqual(await alice.receive({ type: 'SYNC_STATE', payload: { deck: [1, 2, 3] } }), {});
  const bobPacket = await bob.seal({ type: 'PLAYER_LEAVE', payload: { peerId: aliceIdentity.peerId } });
  assert.deepEqual(await host.receive({ ...bobPacket, from: aliceIdentity.peerId, publicKey: aliceIdentity.publicKey }), {});
  const verified = (await host.receive(bobPacket)).message!;
  assert.equal(verified.peerId, bobIdentity.peerId);
  const packet = await host.seal(aliceIdentity.peerId, { type: 'SYNC_STATE' });
  assert.deepEqual(await alice.receive({ ...packet, sequence: packet.sequence + 1000 }), {});
  assert.equal((await alice.receive(packet)).message?.payload.type, 'SYNC_STATE');
  const impostorHost = createHostTransport(bobIdentity, 'SEEP');
  const client = createClientTransport(aliceIdentity, 'SEEP', hostIdentity.publicKey);
  assert.deepEqual(await impostorHost.receive(await client.hello()), {});
  assert.equal(client.ready, false);
});

test('counters reject replayed actions and state without poisoning valid messages', async () => {
  const { host, alice, aliceIdentity } = await connected();
  const action = await alice.seal({ type: 'CLIENT_ACTION', payload: { type: 'BID', payload: { rank: 12 } } });
  assert.ok((await host.receive(action)).message);
  assert.deepEqual(await host.receive(action), {});
  const state = await host.seal(aliceIdentity.peerId, { type: 'SYNC_STATE' });
  assert.ok((await alice.receive(state)).message);
  assert.deepEqual(await alice.receive(state), {});
});

test('fresh client sessions reject retired hello, welcome, and action replays', async () => {
  const { host, alice, aliceHello, welcome } = await connected();
  const oldAction = await alice.seal({ type: 'CLIENT_ACTION' });
  const nextWelcome = (await host.receive(await alice.hello())).reply!;
  assert.deepEqual(await alice.receive(welcome), {});
  assert.equal((await alice.receive(nextWelcome)).ready, true);
  assert.deepEqual(await host.receive(aliceHello), {});
  assert.deepEqual(await host.receive(oldAction), {});
  assert.ok((await host.receive(await alice.seal({ type: 'PRESENCE' }))).message);
});

test('host reload retains its pinned identity while retiring old action epochs', async () => {
  const { hostIdentity, alice, aliceHello } = await connected();
  const oldAction = await alice.seal({ type: 'CLIENT_ACTION' });
  const restoredHost = createHostTransport(await restoreIdentity(await serializeIdentity(hostIdentity)), 'SEEP');
  // A captured hello cannot authenticate a fresh action to the new host epoch.
  assert.ok((await restoredHost.receive(aliceHello)).reply);
  assert.deepEqual(await restoredHost.receive(oldAction), {});
  const welcome = (await restoredHost.receive(await alice.hello())).reply!;
  assert.equal((await alice.receive(welcome)).ready, true);
  assert.ok((await restoredHost.receive(await alice.seal({ type: 'PRESENCE' }))).message);
});
