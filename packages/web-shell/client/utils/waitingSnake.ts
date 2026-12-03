/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Snake for the waiting card. The board is wide and short, matching the
// horizontal activity heatmap and the Tetris board.
// 待機カード用のスネークゲーム。盤面は横長で背が低く、横向きのアクティビティ・ヒートマップや
// テトリス盤面と同じ形にそろえている。
//
// 【補足】このファイルの役割: スネークゲームのロジック（純粋関数）。描画とキー入力は
// components/WaitingMinigame.tsx が担当する。waitingMinigame.ts と同じく、状態は不変として扱い、
// 各関数は新しい状態を返す（変化が無ければ同じ参照）。

export const WAITING_SNAKE_ROWS = 7;
export const WAITING_SNAKE_COLS = 44;
export const WAITING_SNAKE_LENGTH = 3;

export type WaitingSnakeDirection = 'up' | 'down' | 'left' | 'right';

export interface WaitingSnakeCell {
  row: number;
  col: number;
}

export interface WaitingSnakeState {
  rows: number;
  cols: number;
  /** Head first. （先頭要素が頭） */
  snake: readonly WaitingSnakeCell[];
  direction: WaitingSnakeDirection;
  /** Directions applied one per tick; at most two are queued. （1 ティックに 1 つずつ適用される方向転換の予約。最大 2 件まで） */
  // 【補足】キューにすることで、1 ティック内に素早く「上 → 左」と押した入力も取りこぼさずに順に反映できる。
  pending: readonly WaitingSnakeDirection[];
  food: WaitingSnakeCell | null;
  score: number;
  over: boolean;
  paused: boolean;
}

export interface WaitingSnakeOptions {
  rows?: number;
  cols?: number;
  random?: () => number;
}

// 【補足】方向ごとの 1 マスの移動量。
const VECTORS: Record<WaitingSnakeDirection, WaitingSnakeCell> = {
  up: { row: -1, col: 0 },
  down: { row: 1, col: 0 },
  left: { row: 0, col: -1 },
  right: { row: 0, col: 1 },
};

// 【補足】逆方向。真後ろへの方向転換（自分の体に即衝突する）を禁止するために使う。
const OPPOSITE: Record<WaitingSnakeDirection, WaitingSnakeDirection> = {
  up: 'down',
  down: 'up',
  left: 'right',
  right: 'left',
};

function sameCell(a: WaitingSnakeCell, b: WaitingSnakeCell): boolean {
  return a.row === b.row && a.col === b.col;
}

// 【補足】蛇がいない空きマスからランダムに餌の位置を選ぶ。空きが無ければ null（盤面が埋まった＝クリア扱い）。
function spawnFood(
  rows: number,
  cols: number,
  snake: readonly WaitingSnakeCell[],
  random: () => number,
): WaitingSnakeCell | null {
  const occupied = new Set(snake.map((cell) => `${cell.row}:${cell.col}`));
  const free: WaitingSnakeCell[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (!occupied.has(`${row}:${col}`)) free.push({ row, col });
    }
  }
  if (free.length === 0) return null;
  const index = Math.min(
    free.length - 1,
    Math.max(0, Math.floor(random() * free.length)),
  );
  return free[index]!;
}

// 【補足】初期状態: 盤面中央の行に長さ 3 の蛇を左端から右向きに置き、餌を 1 つ配置する。
export function createWaitingSnake(
  options: WaitingSnakeOptions = {},
): WaitingSnakeState {
  const rows = Math.max(2, options.rows ?? WAITING_SNAKE_ROWS);
  const cols = Math.max(4, options.cols ?? WAITING_SNAKE_COLS);
  const length = Math.min(WAITING_SNAKE_LENGTH, cols - 1);
  const row = Math.floor(rows / 2);
  const snake: WaitingSnakeCell[] = Array.from({ length }, (_, index) => ({
    row,
    col: length - 1 - index,
  }));
  return {
    rows,
    cols,
    snake,
    direction: 'right',
    pending: [],
    food: spawnFood(rows, cols, snake, options.random ?? Math.random),
    score: 0,
    over: false,
    paused: false,
  };
}

// 【補足】方向転換の予約。直前の（予約済みを含む）方向と同じか真逆なら無視、予約が 2 件あれば無視する。
export function turnWaitingSnake(
  state: WaitingSnakeState,
  direction: WaitingSnakeDirection,
): WaitingSnakeState {
  if (state.over || state.paused) return state;
  const last = state.pending.at(-1) ?? state.direction;
  if (direction === last || direction === OPPOSITE[last]) return state;
  if (state.pending.length >= 2) return state;
  return { ...state, pending: [...state.pending, direction] };
}

// 【補足】1 ティックの間隔（ミリ秒）。餌 1 個ごとに 5ms 速くなり、最速 100ms。
export function waitingSnakeTickMs(score: number): number {
  return Math.max(100, 240 - Math.max(0, score) * 5);
}

// 【補足】1 ティック進める処理:
//   1. 予約キューの先頭（無ければ現在の方向）で頭の次の位置を計算する。
//   2. 壁にぶつかればゲームオーバー。
//   3. 餌を食べるなら体は伸びる（尾を残す）。食べないなら尾が 1 つ進むので、衝突判定は尾を除いた体で行う。
//   4. 自分の体にぶつかればゲームオーバー。
//   5. 食べたらスコア +1 して餌を再配置。置き場所が無ければ（盤面が全部埋まった）終了。
export function tickWaitingSnake(
  state: WaitingSnakeState,
  random: () => number = Math.random,
): WaitingSnakeState {
  if (state.over || state.paused) return state;
  const direction = state.pending[0] ?? state.direction;
  const pending = state.pending.slice(1);
  const head = state.snake[0]!;
  const vector = VECTORS[direction];
  const next = { row: head.row + vector.row, col: head.col + vector.col };
  if (
    next.row < 0 ||
    next.row >= state.rows ||
    next.col < 0 ||
    next.col >= state.cols
  ) {
    return { ...state, direction, pending, over: true };
  }
  const eating = state.food !== null && sameCell(next, state.food);
  const body = eating ? state.snake : state.snake.slice(0, -1);
  if (body.some((cell) => sameCell(cell, next))) {
    return { ...state, direction, pending, over: true };
  }
  const snake = eating
    ? [next, ...state.snake]
    : [next, ...state.snake.slice(0, -1)];
  const score = state.score + (eating ? 1 : 0);
  if (!eating) {
    return { ...state, snake, direction, pending, score };
  }
  const food = spawnFood(state.rows, state.cols, snake, random);
  return {
    ...state,
    snake,
    direction,
    pending,
    food,
    score,
    over: food === null,
  };
}

// 【補足】一時停止の設定。ゲームオーバー後や値が変わらない場合は同じ参照を返す。
export function setWaitingSnakePaused(
  state: WaitingSnakeState,
  paused: boolean,
): WaitingSnakeState {
  if (state.over || state.paused === paused) return state;
  return { ...state, paused };
}

export function toggleWaitingSnakePause(
  state: WaitingSnakeState,
): WaitingSnakeState {
  return setWaitingSnakePaused(state, !state.paused);
}

// 【補足】同じ盤面サイズで最初からやり直す。
export function restartWaitingSnake(
  state: WaitingSnakeState,
  random: () => number = Math.random,
): WaitingSnakeState {
  return createWaitingSnake({
    rows: state.rows,
    cols: state.cols,
    random,
  });
}

/** 0 empty, 1 body, 2 head, 3 food. （描画用グリッド: 0=空、1=体、2=頭、3=餌） */
export function waitingSnakeRenderGrid(state: WaitingSnakeState): Uint8Array {
  const grid = new Uint8Array(state.rows * state.cols);
  for (const cell of state.snake) {
    if (
      cell.row < 0 ||
      cell.row >= state.rows ||
      cell.col < 0 ||
      cell.col >= state.cols
    ) {
      continue;
    }
    grid[cell.row * state.cols + cell.col] = 1;
  }
  const head = state.snake[0];
  if (head) grid[head.row * state.cols + head.col] = 2;
  if (state.food) {
    grid[state.food.row * state.cols + state.food.col] = 3;
  }
  return grid;
}
