/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  WAITING_SNAKE_COLS,
  WAITING_SNAKE_LENGTH,
  WAITING_SNAKE_ROWS,
  createWaitingSnake,
  restartWaitingSnake,
  setWaitingSnakePaused,
  tickWaitingSnake,
  toggleWaitingSnakePause,
  turnWaitingSnake,
  waitingSnakeRenderGrid,
  waitingSnakeTickMs,
  type WaitingSnakeState,
} from './waitingSnake';

// 【補足】このファイルの役割: utils/waitingSnake.ts（応答待ち中に遊べるスネークゲームのロジック部分）の単体テスト。
// ゲーム状態は不変（immutable）なオブジェクトで、tickWaitingSnake() などの関数は新しい状態を返す
// 純粋関数として書かれている（React の state 更新と相性がよい）。描画と入力処理は components/WaitingMinigame.tsx が担う。
// 乱数は引数で注入できるので、テストでは常に 0 を返す関数を渡して餌の位置を決定的にしている。

// 【補足】firstFood: 乱数の代わりに常に 0 を返す（＝空きマスの先頭に餌を置く）。head(): 蛇の頭（配列の先頭要素）。
const firstFood = (): number => 0;
const head = (state: WaitingSnakeState) => state.snake[0]!;

describe('waiting snake engine', () => {
  // 【補足】初期状態: 既定の盤面サイズ・長さ 3・右向きで、餌が蛇の体と重ならない位置に置かれる。
  it('creates a short snake moving right with food off the body', () => {
    const state = createWaitingSnake({ random: firstFood });
    expect(state.rows).toBe(WAITING_SNAKE_ROWS);
    expect(state.cols).toBe(WAITING_SNAKE_COLS);
    expect(state.snake).toHaveLength(WAITING_SNAKE_LENGTH);
    expect(state.direction).toBe('right');
    expect(state.food).not.toBeNull();
    expect(
      state.snake.some(
        (cell) => cell.row === state.food!.row && cell.col === state.food!.col,
      ),
    ).toBe(false);
  });

  // 【補足】1 tick（1 フレーム）で頭が進行方向に 1 マス進み、餌を食べなければ長さは変わらない。
  it('moves one cell per tick and keeps the length', () => {
    const state = createWaitingSnake({ random: firstFood });
    const next = tickWaitingSnake(state, firstFood);
    expect(head(next).col).toBe(head(state).col + 1);
    expect(next.snake).toHaveLength(WAITING_SNAKE_LENGTH);
  });

  // 【補足】方向転換の入力はキュー（pending）に溜め、tick ごとに 1 つずつ適用する。
  // - 現在の向き（右）の真逆（左）は即死になるので無視して同じ state を返す。
  // - キューは最大 2 件で、3 件目（down）は捨てられる。
  // - tick ごとにキューの先頭から向きが変わる（up → left）。
  // これにより、tick の間に素早く 2 回キーを押しても入力が失われない。
  it('queues turns and ignores reversals', () => {
    const state = createWaitingSnake({ random: firstFood });
    const reversed = turnWaitingSnake(state, 'left');
    expect(reversed).toBe(state);
    const turned = turnWaitingSnake(state, 'up');
    expect(turned.pending).toEqual(['up']);
    const second = turnWaitingSnake(turned, 'left');
    expect(second.pending).toEqual(['up', 'left']);
    expect(turnWaitingSnake(second, 'down').pending).toEqual(['up', 'left']);
    const afterUp = tickWaitingSnake(second, firstFood);
    expect(afterUp.direction).toBe('up');
    expect(afterUp.pending).toEqual(['left']);
    const afterLeft = tickWaitingSnake(afterUp, firstFood);
    expect(afterLeft.direction).toBe('left');
  });

  // 【補足】頭の 1 マス先に餌を置いて tick すると、スコア +1・長さ +1 になり、新しい餌が別の場所に置かれる。
  it('eats food, grows and scores', () => {
    const state = createWaitingSnake({ random: firstFood });
    const ahead = {
      row: head(state).row,
      col: head(state).col + 1,
    };
    const next = tickWaitingSnake({ ...state, food: ahead }, firstFood);
    expect(next.score).toBe(1);
    expect(next.snake).toHaveLength(WAITING_SNAKE_LENGTH + 1);
    expect(next.over).toBe(false);
    expect(next.food).not.toEqual(ahead);
  });

  // 【補足】壁に当たるとゲームオーバー（over=true）。幅 6 の盤面で右へ進み続ければ必ず壁に当たる。
  it('ends the game at a wall', () => {
    let state = createWaitingSnake({ rows: 3, cols: 6, random: firstFood });
    state = { ...state, food: null };
    for (let index = 0; index < 10 && !state.over; index++) {
      state = tickWaitingSnake(state, firstFood);
    }
    expect(state.over).toBe(true);
  });

  // 【補足】頭（2,3）が上に進むと（1,3）にある自分の体にぶつかるよう配置し、ゲームオーバーになることを確認する。
  it('ends the game when the head enters the body', () => {
    const base = createWaitingSnake({ rows: 5, cols: 8, random: firstFood });
    const state: WaitingSnakeState = {
      ...base,
      snake: [
        { row: 2, col: 3 },
        { row: 2, col: 2 },
        { row: 1, col: 2 },
        { row: 1, col: 3 },
        { row: 1, col: 4 },
      ],
      direction: 'up',
      pending: [],
      food: { row: 4, col: 0 },
    };
    const next = tickWaitingSnake(state, firstFood);
    expect(next.over).toBe(true);
  });

  // 【補足】一時停止中の tick は何もせず同じ state を返す。リスタートは盤面サイズを保ったままスコアと終了状態をリセットする。
  it('pauses and restarts without changing dimensions', () => {
    const state = createWaitingSnake({ rows: 4, cols: 9, random: firstFood });
    const paused = toggleWaitingSnakePause(state);
    expect(paused.paused).toBe(true);
    expect(tickWaitingSnake(paused, firstFood)).toBe(paused);
    expect(setWaitingSnakePaused(paused, false).paused).toBe(false);
    const restart = restartWaitingSnake(
      { ...state, score: 5, over: true },
      firstFood,
    );
    expect(restart.rows).toBe(4);
    expect(restart.cols).toBe(9);
    expect(restart.score).toBe(0);
    expect(restart.over).toBe(false);
  });

  // 【補足】描画用グリッド（Uint8Array、行×列を 1 次元に並べたもの）で、体=1・頭=2・餌=3 と区別されること。
  it('renders body, head and food distinctly', () => {
    const state = createWaitingSnake({ rows: 3, cols: 6, random: firstFood });
    const grid = waitingSnakeRenderGrid(state);
    const headIndex = head(state).row * state.cols + head(state).col;
    expect(grid[headIndex]).toBe(2);
    expect(grid.filter((cell) => cell === 1)).toHaveLength(
      WAITING_SNAKE_LENGTH - 1,
    );
    const foodIndex = state.food!.row * state.cols + state.food!.col;
    expect(grid[foodIndex]).toBe(3);
  });

  // 【補足】tick 間隔は 240ms から 1 点ごとに 5ms 短くなり、最短 100ms で下げ止まる。負のスコアは 0 扱い。
  it('accelerates with score and has a floor', () => {
    expect(waitingSnakeTickMs(0)).toBe(240);
    expect(waitingSnakeTickMs(5)).toBe(215);
    expect(waitingSnakeTickMs(100)).toBe(100);
    expect(waitingSnakeTickMs(-1)).toBe(240);
  });
});
