import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { canCaptureWithRank, canPerfectlyPartition, canCaptureFromFloor, getBuildOptions } from '../utils/gameLogic';
import { MIN_HOUSE_RANK } from '../rules';
import { getRankLabel } from '../constants';
import type { GameState } from '../types';

// Exercise the actual button validation inside App, rather than copying its
// rules into the tests. No browser or component render is needed for getActions.
const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const start = app.indexOf('  const getActions = () => {');
const end = app.indexOf('  const { canThrow, canCapture, canBuild,', start);
if (start < 0 || end < 0) throw new Error('Cannot find App getActions');
const source = ts.transpileModule(`${app.slice(start, end)}\nreturn getActions();`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
const run = new Function('state', 'myIndex', 'selectedCardId', 'selectedFloorIds', 'selectedHouseIds',
  'canCaptureWithRank', 'canPerfectlyPartition', 'canCaptureFromFloor', 'getBuildOptions', 'MIN_HOUSE_RANK', 'getRankLabel', source);

export const humanActions = (state: GameState, cardId: string, floorIds: string[] = [], houseIds: string[] = []) =>
  run(state, state.currentTurn, cardId, new Set(floorIds), new Set(houseIds),
    canCaptureWithRank, canPerfectlyPartition, canCaptureFromFloor, getBuildOptions, MIN_HOUSE_RANK, getRankLabel);
