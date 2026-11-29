import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL_STATE, makeEmptyPlayer, gameReducer } from '../gameReducer';
import { getPossibleMoves } from '../utils/gameLogic';
import { isValidFirstTurnMove } from '../rules';
import { redactStateForSeat, revealPlayedCard, isLegalMove, sanitizeClientAction } from '../utils/multiplayer';
import { Suit } from '../types';
import type { Card, GameState } from '../types';

const card = (rank: number, id: string): Card => ({ id, rank, suit: Suit.Hearts });
const table = (): GameState => ({
  ...INITIAL_STATE, gamePhase: 'PLAYING', currentTurn: 0, bidderIndex: 0, allowFragileHouses: true,
  players: Array.from({ length: 4 }, (_, index) => ({ ...makeEmptyPlayer(index, `P${index}`, true, `peer-${index}`), hand: [card(11, `jack-${index}`), card(12, `queen-${index}`)] })),
  floor: [card(2, 'two')],
  houses: [{ id: 'house-nine', rank: 9, cards: [card(5, 'five'), card(4, 'four')], ownerIndices: [1], isCemented: false }],
});

test('seat views retain only their own hand and public counts, never the deck', () => {
  const state = { ...table(), deck: [card(1, 'secret-undealt')] };
  const view = redactStateForSeat(state, 2);
  assert.deepEqual(view.players[2].hand, state.players[2].hand);
  assert.deepEqual(view.deck, []);
  assert.equal(view.undealtCount, 1);
  for (const index of [0, 1, 3]) {
    assert.equal(view.players[index].hand.length, 2);
    assert.ok(view.players[index].hand.every(c => c.rank === 0 && c.id.startsWith('hidden-')));
    for (const hidden of state.players[index].hand) assert.equal(JSON.stringify(view).includes(hidden.id), false);
  }
  assert.equal(JSON.stringify(view).includes('secret-undealt'), false);
  const spectator = redactStateForSeat(state);
  assert.ok(spectator.players.every(p => p.hand.every(c => c.rank === 0)));
});

test('host announcements reveal only the played card in a hidden opponent hand', () => {
  const state = table();
  const view = redactStateForSeat(state, 1);
  const move = { playerIndex: 0, cardId: 'jack-0', action: 'CAPTURE' as const, playedCard: state.players[0].hand[0] };
  const revealed = revealPlayedCard(view, move);
  assert.equal(revealed.players[0].hand.length, 2);
  assert.equal(revealed.players[0].hand.filter(c => c.rank > 0).length, 1);
  assert.equal(revealed.players[0].hand[0].id, 'jack-0');
  assert.equal(JSON.stringify(revealed).includes('queen-0'), false);
  assert.equal(revealPlayedCard(view, { ...move, playedCard: card(11, 'wrong-card') }), view);
});

test('the host rejects illegal throws, incomplete captures, unknown IDs, and out-of-turn moves', () => {
  const state = table();
  const move = { playerIndex: 0, cardId: 'jack-0', action: 'CAPTURE' as const, capturedIds: ['two'], capturedHouseIds: ['house-nine'] };
  assert.equal(isLegalMove(state, move), true);
  assert.equal(isLegalMove(state, { ...move, action: 'THROW', capturedIds: [], capturedHouseIds: [] }), false);
  assert.equal(isLegalMove(state, { ...move, capturedHouseIds: [] }), false);
  assert.equal(isLegalMove(state, { ...move, capturedIds: ['two', 'missing'] }), false);
  assert.equal(isLegalMove(state, { ...move, capturedIds: ['two', 'two'] }), false);
  assert.equal(isLegalMove(state, { ...move, playerIndex: 1, cardId: 'jack-1' }), false);
});

test('the host independently rejects both Q-pocket rank-reduction exploits', () => {
  for (const [playedRank, buildRank] of [[8, 10], [10, 11]]) {
    const state = table();
    state.players[0].hand = [card(playedRank, 'played'), card(buildRank, 'reserve')];
    state.floor = [];
    state.houses = [{ id: 'queen-pocket', rank: 12, cards: [card(11, 'jack'), card(1, 'ace')], isCemented: false, ownerIndices: [1] }];
    assert.equal(isLegalMove(state, { playerIndex: 0, cardId: 'played', action: 'BUILD', buildRank, capturedHouseIds: ['queen-pocket'] }), false);
  }
});

test('authenticated senders cannot act for another seat or invoke host lifecycle actions', () => {
  const state = table();
  const action = { type: 'PLAY_MOVE' as const, payload: { playerIndex: 0, cardId: 'jack-0', action: 'CAPTURE' as const, capturedIds: ['two'], capturedHouseIds: ['house-nine'] } };
  assert.deepEqual(sanitizeClientAction(state, 'peer-0', action), action);
  assert.equal(sanitizeClientAction(state, 'peer-1', action), null);
  assert.equal(sanitizeClientAction(state, 'unknown-peer', action), null);
  assert.equal(sanitizeClientAction(state, 'peer-0', { type: 'START_ROUND' }), null);
  assert.equal(sanitizeClientAction(state, 'peer-0', { type: 'SET_GAME_STATE', payload: state }), null);
  assert.equal(sanitizeClientAction(state, 'peer-0', { type: 'END_ROUND' }), null);
});

test('bids and team changes must come from the correct seat and phase', () => {
  const state = { ...table(), gamePhase: 'BIDDING' as const };
  assert.equal(sanitizeClientAction(state, 'peer-0', { type: 'BID', payload: { rank: 11 } })?.type, 'BID');
  assert.equal(sanitizeClientAction(state, 'peer-1', { type: 'BID', payload: { rank: 11 } }), null);
  assert.equal(sanitizeClientAction(state, 'peer-0', { type: 'BID', payload: { rank: 13 } }), null);
  assert.equal(sanitizeClientAction(table(), 'peer-0', { type: 'BID', payload: { rank: 11 } }), null);
  assert.equal(sanitizeClientAction(table(), 'peer-0', { type: 'SET_PLAYER_TEAM', payload: { playerIndex: 0, team: 1 } }), null);
  assert.equal(sanitizeClientAction({ ...state, gamePhase: 'LOBBY' }, 'peer-0', { type: 'SET_PLAYER_TEAM', payload: { playerIndex: 1, team: 1 } }), null);
});

test('six seeded rounds offer only host-valid AI moves and conserve all cards and points', () => {
  const originalRandom = Math.random;
  try {
    for (let seed = 1; seed <= 6; seed++) {
      let randomState = seed;
      Math.random = () => {
        randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
        return randomState / 2 ** 32;
      };
      let state = gameReducer(INITIAL_STATE, { type: 'START_GAME', payload: { playerName: 'P0', allowFragileHouses: true } });
      while (state.players[state.bidderIndex].hand.length === 0) state = gameReducer(state, { type: 'START_ROUND' });
      const bid = Math.max(...state.players[state.bidderIndex].hand.map(c => c.rank));
      state = gameReducer(state, { type: 'BID', payload: { rank: bid } });
      for (let turn = 0; turn < 48; turn++) {
        const player = state.players[state.currentTurn];
        const first = state.currentTurn === state.bidderIndex && state.deck.length > 0;
        const moves = getPossibleMoves(player.hand, state.floor, state.houses, player.id, state.players, true)
          .filter(move => !first || isValidFirstTurnMove(move, state.bidRank!));
        assert.ok(moves.length > 0, `seed ${seed}, turn ${turn}: no move`);
        for (const move of moves) {
          assert.equal(isLegalMove(state, { playerIndex: player.id, cardId: move.card.id, action: move.type, capturedIds: move.capturedCards?.map(c => c.id), capturedHouseIds: move.capturedHouses?.map(h => h.id), buildRank: move.buildRank }), true,
            `seed ${seed}, turn ${turn}: illegal ${move.type}`);
        }
        const move = moves[Math.floor(Math.random() * moves.length)];
        state = gameReducer(state, { type: 'PLAY_MOVE', payload: { playerIndex: player.id, cardId: move.card.id, action: move.type, capturedIds: move.capturedCards?.map(c => c.id), capturedHouseIds: move.capturedHouses?.map(h => h.id), buildRank: move.buildRank } });
      }
      assert.ok(state.players.every(p => p.hand.length === 0));
      state = gameReducer(state, { type: 'END_ROUND' });
      const captured = state.players.flatMap(p => p.capturedCards);
      assert.equal(captured.length, 52);
      assert.equal(new Set(captured.map(c => c.id)).size, 52);
      assert.equal(state.roundScores.team0 + state.roundScores.team1, 100 + state.seeps.team0 + state.seeps.team1);
    }
  } finally { Math.random = originalRandom; }
});
