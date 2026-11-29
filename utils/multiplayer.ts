import type { Action } from '../gameReducer';
import type { Card, GameState } from '../types';
import { Suit } from '../types';
import { VALID_HOUSE_RANKS } from '../rules';
import { CHAT_MAX_LEN } from '../constants';
import { canCaptureFromFloor, canPerfectlyPartition, getBuildOptions } from './gameLogic';

/** Preserve public hand sizes without sharing any hidden card identity or rank. */
export const redactStateForSeat = (state: GameState, seat?: number): GameState => ({
  ...state,
  players: state.players.map((player, index) => ({
    ...player,
    hand: index === seat ? player.hand : player.hand.map((_, position) => ({
      id: `hidden-${index}-${position}`, rank: 0, suit: Suit.Hearts,
    })),
  })),
  deck: [],
  undealtCount: state.deck.length,
});

export type MovePayload = Extract<Action, { type: 'PLAY_MOVE' }>['payload'];

/** The host checks the actual cards, turn, commitments, and greedy rules. */
export const isLegalMove = (state: GameState, move: MovePayload): boolean => {
  if (!move || state.gamePhase !== 'PLAYING' || move.playerIndex !== state.currentTurn) return false;
  const player = state.players[move.playerIndex];
  const card = player?.hand.find(c => c.id === move.cardId);
  if (!card) return false;
  const floorIds = move.capturedIds ?? [];
  const houseIds = move.capturedHouseIds ?? [];
  if (!Array.isArray(floorIds) || !Array.isArray(houseIds) || floorIds.length > 52 || houseIds.length > 5) return false;
  if (new Set(floorIds).size !== floorIds.length || new Set(houseIds).size !== houseIds.length) return false;
  const selectedFloor = state.floor.filter(c => floorIds.includes(c.id));
  const selectedHouses = state.houses.filter(h => houseIds.includes(h.id));
  if (selectedFloor.length !== floorIds.length || selectedHouses.length !== houseIds.length) return false;
  const firstTurn = state.currentTurn === state.bidderIndex && state.deck.length > 0;
  if (firstTurn && (move.action === 'BUILD' ? move.buildRank : card.rank) !== state.bidRank) return false;
  const reserved = player.hand.filter(c => c.rank === card.rank).length === 1
    && state.houses.some(h => h.rank === card.rank && h.ownerIndices.includes(move.playerIndex));
  if (move.action === 'THROW') {
    return !reserved && floorIds.length === 0 && houseIds.length === 0
      && !canCaptureFromFloor(state.floor, state.houses, card.rank, state.allowFragileHouses);
  }
  if (move.action === 'BUILD') {
    return getBuildOptions({
      hand: player.hand, card, floor: state.floor, houses: state.houses, selectedFloor, selectedHouses,
      myIndex: move.playerIndex, players: state.players, allowFragileHouses: state.allowFragileHouses,
      requiredRank: move.buildRank,
    }).ranks.includes(move.buildRank!);
  }
  if (move.action !== 'CAPTURE' || (floorIds.length === 0 && houseIds.length === 0)) return false;
  if (selectedHouses.some(h => (h.isCemented || !state.allowFragileHouses) && h.rank !== card.rank)) return false;
  const material = [
    ...selectedFloor,
    ...(state.allowFragileHouses ? selectedHouses.filter(h => !h.isCemented).map(h => ({ id: h.id, rank: h.rank } as Card)) : []),
  ];
  if (material.length > 0 && !canPerfectlyPartition(material, card.rank)) return false;
  return !canCaptureFromFloor(state.floor.filter(c => !floorIds.includes(c.id)), state.houses.filter(h => !houseIds.includes(h.id)), card.rank, state.allowFragileHouses);
};

/** Sender identity comes from authenticated transport, never the action body. */
export const sanitizeClientAction = (state: GameState, senderPeerId: string, action: Action): Action | null => {
  const sender = state.players.find(p => p.isHuman && p.peerId === senderPeerId);
  if (!sender || !action || typeof action !== 'object') return null;
  if (action.type === 'PLAY_MOVE') return action.payload?.playerIndex === sender.id && isLegalMove(state, action.payload) ? action : null;
  if (action.type === 'BID') {
    return state.gamePhase === 'BIDDING' && sender.id === state.bidderIndex
      && VALID_HOUSE_RANKS.includes(action.payload?.rank) && sender.hand.some(c => c.rank === action.payload.rank) ? action : null;
  }
  if (action.type === 'SET_PLAYER_TEAM') {
    return state.gamePhase === 'LOBBY' && action.payload?.playerIndex === sender.id && (action.payload.team === 0 || action.payload.team === 1) ? action : null;
  }
  if (action.type === 'RETURN_TO_LOBBY') return (state.gamePhase === 'GAME_OVER' || state.gamePhase === 'ROUND_OVER') && action.payload?.playerIndex === sender.id ? action : null;
  if (action.type === 'SEND_CHAT' && action.payload?.playerIndex === sender.id && typeof action.payload.text === 'string' && action.payload.text.trim()) {
    return { type: 'SEND_CHAT', payload: { ...action.payload, id: crypto.randomUUID(), name: sender.name, team: sender.team, text: action.payload.text.trim().slice(0, CHAT_MAX_LEN), ts: Date.now() } };
  }
  return null;
};

/** Only a host-authenticated announcement reveals the single card being played. */
export const revealPlayedCard = (state: GameState, move: MovePayload & { playedCard?: Card }): GameState => {
  const player = state.players[move.playerIndex];
  if (!player || !move.playedCard || move.playedCard.id !== move.cardId || player.hand.some(c => c.id === move.cardId)) return state;
  const hiddenIndex = player.hand.findIndex(c => c.rank === 0);
  if (hiddenIndex === -1) return state;
  return { ...state, players: state.players.map((p, index) => index !== move.playerIndex ? p : {
    ...p, hand: p.hand.map((c, position) => position === hiddenIndex ? move.playedCard! : c),
  }) };
};
