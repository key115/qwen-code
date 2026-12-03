/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Horizontal Tetris for the streaming wait indicator: gravity falls toward
// increasing columns, and a column clears once every row in it is filled.
// ストリーミング待機インジケーター用の「横向きテトリス」。重力は列番号が増える方向（右）へ働き、
// ある列の全行が埋まるとその列が消える。
//
// 【補足】このファイルの役割: 待機カードのミニゲーム（テトリス）のゲームロジック。描画や入力処理は
// components/WaitingMinigame.tsx が担当し、ここは React に依存しない純粋関数だけを置く。
// 状態（WaitingMinigameState）は不変（immutable）として扱い、各操作関数は新しい状態オブジェクトを
// 返す（変化が無ければ同じ参照を返す）。React の useState/useReducer と相性が良い書き方。
// 盤面は rows×cols の 1 次元 Uint8Array で、セル (row, col) の添字は row * cols + col。

export const WAITING_MINIGAME_ROWS = 7;
export const WAITING_MINIGAME_COLS = 44;
export const WAITING_MINIGAME_CLEAR_SCORE = 50;

export type WaitingMinigamePieceType = 'I' | 'O' | 'T' | 'S' | 'Z' | 'J' | 'L';

// 【補足】落下中のピース。row/col は形状オフセットの基準点（左上）の位置、rotation は 0〜3。
export interface WaitingMinigamePiece {
  type: WaitingMinigamePieceType;
  row: number;
  col: number;
  rotation: number;
}

// 【補足】ゲーム全体の状態。board は固定済みブロック（0=空, 1=埋まり）、cleared は消した列数の累計
// （落下速度の計算に使う）、over はゲームオーバー、paused は一時停止。
export interface WaitingMinigameState {
  rows: number;
  cols: number;
  board: Uint8Array;
  piece: WaitingMinigamePiece | null;
  score: number;
  cleared: number;
  over: boolean;
  paused: boolean;
}

export interface WaitingMinigameOptions {
  rows?: number;
  cols?: number;
  random?: () => number;
  /** Board indices that start settled, e.g. the random right-side cluster. （最初から埋まっているセルの添字。例: 右端のランダムな塊） */
  initialSettled?: readonly number[];
}

const PIECE_TYPES: readonly WaitingMinigamePieceType[] = [
  'I',
  'O',
  'T',
  'S',
  'Z',
  'J',
  'L',
];

// 【補足】[行, 列] の相対位置を表す読み取り専用タプル型。
type Offset = readonly [number, number];

// 【補足】7 種類のテトロミノ（4 ブロックのピース）の基本形。各要素はピース基準点からの [行, 列]。
const BASE_OFFSETS: Record<WaitingMinigamePieceType, readonly Offset[]> = {
  I: [
    [1, 0],
    [1, 1],
    [1, 2],
    [1, 3],
  ],
  O: [
    [0, 0],
    [0, 1],
    [1, 0],
    [1, 1],
  ],
  T: [
    [0, 1],
    [1, 0],
    [1, 1],
    [1, 2],
  ],
  S: [
    [0, 1],
    [0, 2],
    [1, 0],
    [1, 1],
  ],
  Z: [
    [0, 0],
    [0, 1],
    [1, 1],
    [1, 2],
  ],
  J: [
    [0, 0],
    [1, 0],
    [1, 1],
    [1, 2],
  ],
  L: [
    [0, 2],
    [1, 0],
    [1, 1],
    [1, 2],
  ],
};

// 【補足】形状を「最小の行・列が 0」になるよう平行移動する（左上詰め）。
function normalize(offsets: readonly Offset[]): readonly Offset[] {
  const minRow = Math.min(...offsets.map(([row]) => row));
  const minCol = Math.min(...offsets.map(([, col]) => col));
  return offsets.map(([row, col]) => [row - minRow, col - minCol] as const);
}

function rotate(offsets: readonly Offset[]): readonly Offset[] {
  // Clockwise 90 degrees, then normalized to the top-left. Casual play does
  // not need the standard SRS kick table.
  // 時計回りに 90 度回転し、左上へ正規化する。カジュアルなプレイなので、標準的な SRS
  // （Super Rotation System）の壁蹴り（kick）テーブルは不要。
  // 【補足】画面座標（行は下向き、列は右向き）で (row, col) → (col, -row) は時計回りの回転になる。
  return normalize(offsets.map(([row, col]) => [col, -row] as const));
}

// 【補足】各ピースの 4 回転分の形状をモジュール読み込み時に前計算しておく（毎フレームの計算を省く）。
const ROTATIONS = PIECE_TYPES.reduce(
  (result, type) => {
    const states: (readonly Offset[])[] = [];
    let current = normalize(BASE_OFFSETS[type]);
    for (let index = 0; index < 4; index++) {
      states.push(current);
      current = rotate(current);
    }
    result[type] = states;
    return result;
  },
  {} as Record<WaitingMinigamePieceType, readonly (readonly Offset[])[]>,
);

// 【補足】ピース種別と回転数から形状を返す。`((r % n) + n) % n` は負の回転数でも 0〜n-1 に収める定番の式。
export function waitingMinigameShape(
  type: WaitingMinigamePieceType,
  rotation: number,
): readonly Offset[] {
  const states = ROTATIONS[type];
  return states[((rotation % states.length) + states.length) % states.length]!;
}

function maxOf(offsets: readonly Offset[], axis: 0 | 1): number {
  return Math.max(...offsets.map((offset) => offset[axis]));
}

// 【補足】0〜max-1 の乱数を返す。random() が NaN 等の異常値を返しても範囲内に収める
// （テストで決定的な疑似乱数を差し込めるよう random は引数で受け取る）。
function pickRandom(random: () => number, max: number): number {
  const value = Math.floor(random() * max);
  return Math.min(max - 1, Math.max(0, Number.isFinite(value) ? value : 0));
}

// 【補足】形状を (row, col) に置けるか。盤面外にはみ出すか、既存ブロックと重なれば false。
function canPlace(
  board: Uint8Array,
  rows: number,
  cols: number,
  offsets: readonly Offset[],
  row: number,
  col: number,
): boolean {
  for (const [offsetRow, offsetCol] of offsets) {
    const targetRow = row + offsetRow;
    const targetCol = col + offsetCol;
    if (
      targetRow < 0 ||
      targetRow >= rows ||
      targetCol < 0 ||
      targetCol >= cols
    )
      return false;
    if (board[targetRow * cols + targetCol]) return false;
  }
  return true;
}

// 【補足】新しいピースを左端（col=0）に出現させる。種類と出現行はランダム。最初に選んだ行から
// 順に全候補行を試し、どこにも置けなければゲームオーバー（over: true）。
function spawned(
  state: WaitingMinigameState,
  random: () => number,
): WaitingMinigameState {
  const type = PIECE_TYPES[pickRandom(random, PIECE_TYPES.length)]!;
  const offsets = waitingMinigameShape(type, 0);
  const maxRowStart = state.rows - 1 - maxOf(offsets, 0);
  if (maxRowStart < 0) return { ...state, piece: null, over: true };
  const start = pickRandom(random, maxRowStart + 1);
  for (let attempt = 0; attempt <= maxRowStart; attempt++) {
    const row = (start + attempt) % (maxRowStart + 1);
    if (canPlace(state.board, state.rows, state.cols, offsets, row, 0)) {
      return { ...state, piece: { type, row, col: 0, rotation: 0 } };
    }
  }
  return { ...state, piece: null, over: true };
}

// 【補足】新しいゲーム状態を作る。initialSettled のセルを埋めた盤面に最初のピースを出現させる。
export function createWaitingMinigame(
  options: WaitingMinigameOptions = {},
): WaitingMinigameState {
  const rows = Math.max(1, options.rows ?? WAITING_MINIGAME_ROWS);
  const cols = Math.max(1, options.cols ?? WAITING_MINIGAME_COLS);
  const board = new Uint8Array(rows * cols);
  for (const index of options.initialSettled ?? []) {
    if (index >= 0 && index < board.length) board[index] = 1;
  }
  const initial: WaitingMinigameState = {
    rows,
    cols,
    board,
    piece: null,
    score: 0,
    cleared: 0,
    over: false,
    paused: false,
  };
  return spawned(initial, options.random ?? Math.random);
}

/**
 * A sparse settled cluster in the rightmost columns. The intro blocks fly to
 * these cells, then the game starts with the same cluster on the board.
 *
 * 日本語
 * 右端の数列に置く、まばらな固定ブロックの塊。開始演出でブロックがこれらのセルへ飛んでいき、
 * その後、同じ塊が盤面に置かれた状態でゲームが始まる。
 * 【補足】右端 4 列それぞれに、ランダムな開始行から 3〜6 個の連続セル（行方向に折り返す）を置く。
 * 戻り値は盤面の添字配列で、createWaitingMinigame の initialSettled に渡される。
 */
export function buildWaitingMinigameStartCluster(
  random: () => number = Math.random,
  rows = WAITING_MINIGAME_ROWS,
  cols = WAITING_MINIGAME_COLS,
): number[] {
  const cluster: number[] = [];
  const firstCol = Math.max(0, cols - 4);
  for (let col = firstCol; col < cols; col++) {
    const count = 3 + Math.floor(random() * 4);
    const startRow = Math.floor(random() * rows);
    for (let offset = 0; offset < count; offset++) {
      const row = (startRow + offset) % rows;
      cluster.push(row * cols + col);
    }
  }
  return cluster;
}

// 【補足】重力 1 ステップの間隔（ミリ秒）。消した列 1 つごとに 6ms 速くなり、最速 60ms。
export function waitingMinigameTickMs(cleared: number): number {
  return Math.max(60, 140 - Math.max(0, cleared) * 6);
}

// 【補足】ピースを (row, col) へ動かした状態を返す。置けなければ元の state をそのまま返す
// （呼び出し側は参照比較 `next !== state` で移動成功を判定する）。
function moved(
  state: WaitingMinigameState,
  row: number,
  col: number,
): WaitingMinigameState {
  const piece = state.piece!;
  const offsets = waitingMinigameShape(piece.type, piece.rotation);
  if (!canPlace(state.board, state.rows, state.cols, offsets, row, col))
    return state;
  return { ...state, piece: { ...piece, row, col } };
}

// 【補足】プレイヤー操作による上下移動（横向きテトリスなので、通常の左右移動に相当）。
export function moveWaitingMinigamePiece(
  state: WaitingMinigameState,
  deltaRow: number,
): WaitingMinigameState {
  if (state.over || state.paused || !state.piece || deltaRow === 0)
    return state;
  return moved(state, state.piece.row + deltaRow, state.piece.col);
}

// 【補足】ピースを回転する。回転後に右端からはみ出す場合は列を内側へ寄せ、さらに行を
// 0, -1, +1, -2, +2, -3, +3 の順にずらして置ける位置を探す（簡易的な壁蹴り）。どこも駄目なら回転しない。
export function rotateWaitingMinigamePiece(
  state: WaitingMinigameState,
): WaitingMinigameState {
  if (state.over || state.paused || !state.piece) return state;
  const piece = state.piece;
  const rotation = (piece.rotation + 1) % 4;
  const offsets = waitingMinigameShape(piece.type, rotation);
  let col = piece.col;
  const maxCol = maxOf(offsets, 1);
  if (col + maxCol >= state.cols) col = state.cols - 1 - maxCol;
  if (col < 0) col = 0;
  for (const deltaRow of [0, -1, 1, -2, 2, -3, 3]) {
    const row = piece.row + deltaRow;
    if (canPlace(state.board, state.rows, state.cols, offsets, row, col)) {
      return { ...state, piece: { ...piece, row, col, rotation } };
    }
  }
  return state;
}

// 【補足】ピースを盤面に固定する処理。
//   1. ピースのセルを盤面のコピーに書き込む（元の board は変更しない）。
//   2. 全行が埋まった列を数える。
//   3. 消える列があれば、残りの列を左へ詰めた新しい盤面を作る（右端は空列になる）。
//   4. スコア（1 列 50 点）と消去数を加算し、次のピースを出現させる。
function locked(
  state: WaitingMinigameState,
  random: () => number,
): WaitingMinigameState {
  const piece = state.piece;
  if (!piece) return state;
  const offsets = waitingMinigameShape(piece.type, piece.rotation);
  const board = state.board.slice();
  for (const [offsetRow, offsetCol] of offsets) {
    board[(piece.row + offsetRow) * state.cols + piece.col + offsetCol] = 1;
  }

  const fullColumns: boolean[] = [];
  let clearedColumns = 0;
  for (let col = 0; col < state.cols; col++) {
    let full = true;
    for (let row = 0; row < state.rows; row++) {
      if (!board[row * state.cols + col]) {
        full = false;
        break;
      }
    }
    fullColumns.push(full);
    if (full) clearedColumns++;
  }

  let nextBoard = board;
  if (clearedColumns > 0) {
    // Remaining columns shift left; pad empty columns at the right edge.
    // 残った列を左へ詰め、右端に空の列を補う。
    nextBoard = new Uint8Array(state.rows * state.cols);
    let target = 0;
    for (let col = 0; col < state.cols; col++) {
      if (fullColumns[col]) continue;
      for (let row = 0; row < state.rows; row++) {
        nextBoard[row * state.cols + target] = board[row * state.cols + col];
      }
      target++;
    }
  }

  return spawned(
    {
      ...state,
      board: nextBoard,
      piece: null,
      score: state.score + clearedColumns * WAITING_MINIGAME_CLEAR_SCORE,
      cleared: state.cleared + clearedColumns,
    },
    random,
  );
}

/** One gravity step: move right, or lock and clear. （重力 1 ステップ: 右へ 1 列進めるか、進めなければ固定して列を消す） */
// 【補足】components/WaitingMinigame.tsx がタイマー（waitingMinigameTickMs の間隔）で繰り返し呼ぶ。
export function tickWaitingMinigame(
  state: WaitingMinigameState,
  random: () => number = Math.random,
): WaitingMinigameState {
  if (state.over || state.paused || !state.piece) return state;
  const next = moved(state, state.piece.row, state.piece.col + 1);
  if (next !== state) return next;
  return locked(state, random);
}

/** Manual speed-up (ArrowRight); same lock rule as gravity. （→キーによる手動の加速。固定のルールは重力と同じ） */
export function dropWaitingMinigamePiece(
  state: WaitingMinigameState,
  random: () => number = Math.random,
): WaitingMinigameState {
  return tickWaitingMinigame(state, random);
}

// 【補足】一時停止の設定。ゲームオーバー後や値が変わらない場合は同じ参照を返して再描画を避ける。
export function setWaitingMinigamePaused(
  state: WaitingMinigameState,
  paused: boolean,
): WaitingMinigameState {
  if (state.over || state.paused === paused) return state;
  return { ...state, paused };
}

export function toggleWaitingMinigamePause(
  state: WaitingMinigameState,
): WaitingMinigameState {
  return setWaitingMinigamePaused(state, !state.paused);
}

// 【補足】同じ盤面サイズで最初からやり直す（開始時の塊 initialSettled は付けない）。
export function restartWaitingMinigame(
  state: WaitingMinigameState,
  random: () => number = Math.random,
): WaitingMinigameState {
  return createWaitingMinigame({
    rows: state.rows,
    cols: state.cols,
    random,
  });
}

/** 0 empty, 1 settled, 2 active piece. （描画用グリッド: 0=空、1=固定ブロック、2=落下中のピース） */
// 【補足】固定ブロックの盤面に落下中ピースを重ねた描画専用のコピーを返す（状態自体は変えない）。
export function waitingMinigameRenderGrid(
  state: WaitingMinigameState,
): Uint8Array {
  const grid = state.board.slice();
  if (state.piece && !state.over) {
    const offsets = waitingMinigameShape(
      state.piece.type,
      state.piece.rotation,
    );
    for (const [offsetRow, offsetCol] of offsets) {
      const row = state.piece.row + offsetRow;
      const col = state.piece.col + offsetCol;
      if (row < 0 || row >= state.rows || col < 0 || col >= state.cols)
        continue;
      grid[row * state.cols + col] = 2;
    }
  }
  return grid;
}
