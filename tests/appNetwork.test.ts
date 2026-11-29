import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { createIdentity, createHostTransport, createClientTransport } from '../utils/secureTransport';
import { redactStateForSeat, sanitizeClientAction } from '../utils/multiplayer';
import { gameReducer, INITIAL_STATE, makeEmptyPlayer } from '../gameReducer';
import { EMPTY_SLOT_NAME } from '../constants';
import { Suit } from '../types';
import type { Card, GameState } from '../types';

const card = (rank: number, id: string): Card => ({ id, rank, suit: Suit.Hearts });

test('the actual App handlers seat authenticated peers, encrypt every view, and validate actions', async () => {
  const [identity, aliceIdentity, bobIdentity, spectatorIdentity] = await Promise.all(Array.from({ length: 4 }, () => createIdentity()));
  const host = createHostTransport(identity, 'SEEP');
  const peers = [aliceIdentity, bobIdentity, spectatorIdentity].map(peer => ({ identity: peer, channel: createClientTransport(peer, 'SEEP', identity.publicKey) }));
  for (const peer of peers) await peer.channel.receive((await host.receive(await peer.channel.hello())).reply!);
  const stateRef = { current: {
    ...INITIAL_STATE, roomId: 'SEEP', players: [makeEmptyPlayer(0, 'Host', true, identity.peerId), ...[1, 2, 3].map(index => makeEmptyPlayer(index, EMPTY_SLOT_NAME, false))],
  } as GameState };
  const wire: any[] = [];
  const handleDataRef = { current: null as any };
  const env = {
    mqttClientRef: { current: { publish: (topic: string, body: string) => {
      assert.equal(topic, 'seep_game_SEEP');
      const packet = JSON.parse(body);
      assert.equal(packet.type, 'SECURE_MESSAGE');
      wire.push(packet);
    } } },
    hostRoomIdRef: { current: 'SEEP' }, hostTransportRef: { current: host }, clientTransportRef: { current: null },
    secureIdentityRef: { current: identity }, stateRef, hostBootIdRef: { current: 'test-boot' }, hostBootTsRef: { current: 1 }, syncSeqRef: { current: 0 },
    peerLastSeenRef: { current: new Map() }, handleDataRef, isOrchestratingRef: { current: false },
    dispatch: (action: any) => { stateRef.current = gameReducer(stateRef.current, action); },
    flushSync: (commit: () => void) => commit(),
    executeOrchestratedMoveRef: { current: async (payload: any, commit: (payload: any) => void) => commit(payload) },
    redactStateForSeat, sanitizeClientAction, EMPTY_SLOT_NAME, makeEmptyPlayer,
  };
  // Compile the actual networking helpers and inbound handler from App. This
  // fake broker observes its output without creating an external game room.
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const sync = app.slice(app.indexOf('  const syncEnvelope'), app.indexOf('  const ensureIdentity'));
  const helpers = app.slice(app.indexOf('  const publishWire'), app.indexOf('  // Close any live client'));
  const handlerStart = app.indexOf('    handleDataRef.current = async');
  const handler = app.slice(handlerStart, app.indexOf('\n  });\n\n  const initHostWithRef', handlerStart));
  const source = ts.transpileModule(`${sync}\n${helpers}\n${handler}\nreturn { broadcastState, handle: handleDataRef.current };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const api = new Function(...Object.keys(env), source)(...Object.values(env));
  const send = async (peer: typeof peers[number], payload: any) => {
    const verified = (await host.receive(await peer.channel.seal(payload))).message!;
    assert.ok(verified);
    await api.handle(verified.payload, verified.peerId);
  };
  const drain = async () => {
    const messages = new Map<string, any[]>();
    for (const peer of peers) messages.set(peer.identity.peerId, []);
    for (const packet of wire.splice(0)) for (const peer of peers) {
      const message = (await peer.channel.receive(packet)).message;
      if (message) messages.get(peer.identity.peerId)!.push(message.payload);
    }
    return messages;
  };

  const [alice, bob, spectator] = peers;
  await send(alice, { type: 'PLAYER_JOINED', payload: { name: 'Alice', peerId: bobIdentity.peerId } });
  await send(bob, { type: 'PLAYER_JOINED', payload: { name: 'Bob', peerId: aliceIdentity.peerId } });
  assert.equal(stateRef.current.players[1].peerId, aliceIdentity.peerId);
  assert.equal(stateRef.current.players[2].peerId, bobIdentity.peerId);
  await drain();
  stateRef.current = {
    ...stateRef.current, gamePhase: 'PLAYING', currentTurn: 1, bidderIndex: 0,
    players: stateRef.current.players.map((p, index) => ({ ...p, hand: [card(index === 1 ? 11 : 12, `private-card-${index}`), card(10, `private-reserve-${index}`)] })),
    floor: [card(2, 'public-two')],
    houses: [{ id: 'public-house-nine', rank: 9, cards: [card(5, 'public-five'), card(4, 'public-four')], isCemented: false, ownerIndices: [0] }],
    allowFragileHouses: true, deck: [card(1, 'private-undealt')],
  };
  await api.broadcastState(stateRef.current);
  assert.equal(JSON.stringify(wire).includes('private-'), false);
  const views = await drain();
  for (const peer of [alice, bob]) {
    const view = views.get(peer.identity.peerId)!.slice().reverse().find(message => message.type === 'SYNC_STATE').payload;
    const seat = peer === alice ? 1 : 2;
    assert.equal(view.players[seat].hand[0].id, `private-card-${seat}`);
    assert.equal(view.players[1 + 2 - seat].hand[0].rank, 0);
    assert.deepEqual(view.deck, []);
  }
  // Complete the initial deal for this fixture before testing regular moves.
  stateRef.current = { ...stateRef.current, deck: [] };
  const before = stateRef.current;
  await send(alice, { type: 'MOVE_ANNOUNCE', payload: { playerIndex: 2, cardId: 'private-card-2', action: 'THROW' } });
  assert.equal(stateRef.current, before);
  await send(alice, { type: 'MOVE_ANNOUNCE', originatorPeerId: bobIdentity.peerId, payload: { playerIndex: 1, cardId: 'private-card-1', action: 'CAPTURE', capturedIds: ['public-two'], capturedHouseIds: ['public-house-nine'], playedCard: card(12, 'private-card-2') } });
  assert.equal(stateRef.current.currentTurn, 2);
  assert.equal(stateRef.current.players[1].capturedCards.length, 4);
  const announcements = await drain();
  const announced = announcements.get(bobIdentity.peerId)!.find(message => message.type === 'MOVE_ANNOUNCE');
  assert.equal(announced.originatorPeerId, aliceIdentity.peerId);
  assert.equal(announced.payload.playedCard.id, 'private-card-1');
  await send(bob, { type: 'PLAYER_OFFLINE', payload: { peerId: aliceIdentity.peerId } });
  assert.equal(stateRef.current.players[1].isOnline, true);
  assert.equal(stateRef.current.players[2].isOnline, false);
  await send(spectator, { type: 'PLAYER_JOINED', payload: { name: 'Watcher', peerId: aliceIdentity.peerId } });
  const spectatorMessages = (await drain()).get(spectatorIdentity.peerId)!;
  const view = spectatorMessages.slice().reverse().find(message => message.type === 'SYNC_STATE').payload;
  assert.ok(view.players.every((p: any) => p.hand.every((c: Card) => c.rank === 0)));
  assert.deepEqual(view.deck, []);
});
