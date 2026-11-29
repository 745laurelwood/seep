import assert from 'node:assert/strict';
import test from 'node:test';
import { getPossibleMoves, canCaptureFromFloor, getBuildOptions } from '../utils/gameLogic';
import { gameReducer, INITIAL_STATE, makeEmptyPlayer } from '../gameReducer';
import { Suit } from '../types';
import type { Card, GameState, House } from '../types';
import { humanActions } from './humanActions';

const card = (rank: number, id: string): Card => ({ id, rank, suit: Suit.Hearts });
const house = (rank: number, cards: Card[], isCemented = false, ownerIndices = [1]): House =>
  ({ id: `house-${rank}`, rank, cards, isCemented, ownerIndices });
const state = (hand: Card[], floor: Card[] = [], houses: House[] = [], allowFragileHouses = true): GameState => ({
  ...INITIAL_STATE, gamePhase: 'PLAYING', currentTurn: 0, bidderIndex: 1,
  players: Array.from({ length: 4 }, (_, index) => ({ ...makeEmptyPlayer(index, `P${index}`, true), hand: index === 0 ? hand : [card(2, `other-${index}`)] })),
  floor, houses, allowFragileHouses,
} as GameState);

for (const [playedRank, targetRank] of [[8, 10], [10, 11]]) {
  for (const fragile of [false, true]) {
    test(`Q(J+A) cannot be split by ${playedRank} into cemented ${targetRank} (fragile=${fragile})`, () => {
      const played = card(playedRank, 'played');
      const pocket = house(12, [card(11, 'jack'), card(1, 'ace')]);
      const s = state([played, card(targetRank, 'reserve')], [], [pocket], fragile);
      assert.equal(humanActions(s, played.id, [], [pocket.id]).canBuild, false);
    });
  }
}

test('Q(7+5) remains intact when 4 and loose 6 would split its cards into two Js', () => {
  const played = card(4, 'played');
  const loose = card(6, 'loose');
  const pocket = house(12, [card(7, 'seven'), card(5, 'five')]);
  assert.equal(humanActions(state([played, card(11, 'reserve')], [loose], [pocket]), played.id, [loose.id], [pocket.id]).canBuild, false);
});

test('the reported Q-house build keeps Q rather than lowering to 9', () => {
  const played = card(9, 'played');
  const loose = [card(3, 'three'), card(6, 'six-a'), card(6, 'six-b')];
  const pocket = house(12, [card(9, 'house-nine'), card(3, 'house-three')]);
  const s = state([played, card(9, 'reserve-nine'), card(12, 'reserve-queen')], loose, [pocket]);
  assert.deepEqual(humanActions(s, played.id, loose.map(c => c.id), [pocket.id]).buildTargets, [12]);
});

for (const fragile of [false, true]) {
  test(`a fragile 9 can rank up intact to K (fragile=${fragile})`, () => {
    const played = card(4, 'played');
    const pocket = house(9, [card(5, 'five'), card(4, 'four')]);
    const s = state([played, card(13, 'reserve')], [], [pocket], fragile);
    const actions = humanActions(s, played.id, [], [pocket.id]);
    assert.deepEqual(actions.buildTargets, [13]);
    const result = gameReducer(s, { type: 'PLAY_MOVE', payload: { playerIndex: 0, cardId: played.id, action: 'BUILD', buildRank: 13, capturedHouseIds: [pocket.id] } });
    assert.equal(result.houses[0].rank, 13);
    assert.deepEqual(result.houses[0].cards.map(c => c.id).sort(), ['five', 'four', 'played']);
    assert.deepEqual(result.houses[0].ownerIndices, [0]);
  });
}

test('same-rank cemented house can accept another complete group, but cannot rank up', () => {
  const pocket = house(9, [card(5, 'five-a'), card(4, 'four-a'), card(5, 'five-b'), card(4, 'four-b')], true);
  const s = state([card(9, 'played-nine'), card(9, 'reserve-nine'), card(4, 'played-four'), card(13, 'reserve-king')], [], [pocket]);
  assert.deepEqual(humanActions(s, 'played-nine', [], [pocket.id]).buildTargets, [9]);
  assert.equal(humanActions(s, 'played-four', [], [pocket.id]).canBuild, false);
});

test('a partner house permits building without a retained target card', () => {
  const played = card(4, 'played');
  const five = card(5, 'five');
  const pocket = house(9, [card(9, 'house-nine')], false, [2]);
  assert.deepEqual(humanActions(state([played], [five], [pocket]), played.id, [five.id], [pocket.id]).buildTargets, [9]);
});

test('the last card reserved for an owned house cannot be used to build', () => {
  const played = card(9, 'played');
  const pocket = house(9, [card(9, 'house-nine')], false, [0]);
  const loose = card(4, 'four');
  assert.equal(humanActions(state([played, card(13, 'reserve')], [loose], [pocket]), played.id, [loose.id], [pocket.id]).canBuild, false);
});

test('every valid rank is offered, and the first turn picks the bid rank before validating', () => {
  const played = card(9, 'played');
  const loose = [card(9, 'nine'), card(3, 'three-a'), card(3, 'three-b'), card(6, 'six-a'), card(6, 'six-b')];
  const s = state([played, card(9, 'reserve-nine'), card(12, 'reserve-queen')], loose);
  assert.deepEqual(humanActions(s, played.id, loose.map(c => c.id)).buildTargets, [9, 12]);
  const firstTurn = { ...s, bidderIndex: 0, bidRank: 12, deck: [card(1, 'undealt')] };
  const actions = humanActions(firstTurn, played.id, loose.map(c => c.id));
  assert.equal(actions.canBuild, true);
  assert.deepEqual(actions.buildTargets, [12]);
});

test('human and AI cannot throw J when fragile9 + loose2 is capturable', () => {
  const played = card(11, 'played');
  const loose = card(2, 'two');
  const pocket = house(9, [card(5, 'five'), card(4, 'four')]);
  for (const fragile of [false, true]) {
    const s = state([played], [loose], [pocket], fragile);
    assert.equal(humanActions(s, played.id).canThrow, !fragile);
    const moves = getPossibleMoves(s.players[0].hand, s.floor, s.houses, 0, s.players, fragile);
    assert.equal(moves.some(m => m.type === 'THROW'), !fragile);
    assert.equal(canCaptureFromFloor(s.floor, s.houses, 11, fragile), fragile);
  }
  assert.equal(humanActions(state([played], [loose], [{ ...pocket, isCemented: true }]), played.id).canThrow, true);
});

test('AI build absorbs fragileJ + 2 alongside the loose K group', () => {
  const played = card(13, 'played');
  const loose = [card(13, 'loose-king'), card(2, 'two')];
  const pocket = house(11, [card(6, 'six'), card(5, 'five')]);
  for (const fragile of [false, true]) {
    const s = state([played, card(13, 'reserve')], loose, [pocket], fragile);
    const builds = getPossibleMoves(s.players[0].hand, s.floor, s.houses, 0, s.players, fragile).filter(m => m.type === 'BUILD');
    assert.equal(builds.length, 2);
    for (const build of builds) {
      assert.deepEqual(build.capturedCards!.map(c => c.id).sort(), fragile ? ['loose-king', 'two'] : ['loose-king']);
      assert.deepEqual(build.capturedHouses!.map(h => h.id), fragile ? [pocket.id] : []);
      assert.equal(humanActions(s, build.card.id, build.capturedCards!.map(c => c.id), build.capturedHouses!.map(h => h.id)).canBuild, true);
    }
  }
  const cemented = state([played, card(13, 'reserve')], loose, [{ ...pocket, isCemented: true }]);
  const build = getPossibleMoves(cemented.players[0].hand, loose, cemented.houses, 0, cemented.players, true).find(m => m.type === 'BUILD')!;
  assert.deepEqual(build.capturedHouses, []);
  assert.deepEqual(build.capturedCards!.map(c => c.id), ['loose-king']);
});

test('human build must absorb every fragile sum group but cemented houses stay immune', () => {
  const played = card(13, 'played');
  const loose = [card(13, 'loose-king'), card(2, 'two')];
  const pocket = house(11, [card(6, 'six'), card(5, 'five')]);
  const s = state([played, card(13, 'reserve')], loose, [pocket]);
  assert.equal(humanActions(s, played.id, ['loose-king']).canBuild, false);
  assert.equal(humanActions(s, played.id, loose.map(c => c.id), [pocket.id]).canBuild, true);
  assert.equal(humanActions({ ...s, houses: [{ ...pocket, isCemented: true }] }, played.id, ['loose-king']).canBuild, true);
});

test('AI can use an intact lower house to complete its initial build group', () => {
  const played = card(4, 'played');
  const pocket = house(9, [card(5, 'five'), card(4, 'four')]);
  const s = state([played, card(13, 'reserve')], [], [pocket]);
  const build = getPossibleMoves(s.players[0].hand, [], [pocket], 0, s.players, true).find(m => m.card.id === played.id && m.type === 'BUILD')!;
  assert.equal(build.buildRank, 13);
  assert.deepEqual(build.capturedCards, []);
  assert.deepEqual(build.capturedHouses, [pocket]);
  assert.deepEqual(getBuildOptions({ hand: s.players[0].hand, card: played, floor: [], houses: [pocket], selectedFloor: [], selectedHouses: [pocket], myIndex: 0, players: s.players, allowFragileHouses: true }).ranks, [13]);
});
