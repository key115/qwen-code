/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  WAITING_MINIGAME_CLEAR_SCORE,
  WAITING_MINIGAME_COLS,
  WAITING_MINIGAME_ROWS,
  buildWaitingMinigameStartCluster,
  createWaitingMinigame,
  dropWaitingMinigamePiece,
  moveWaitingMinigamePiece,
  restartWaitingMinigame,
  rotateWaitingMinigamePiece,
  setWaitingMinigamePaused,
  tickWaitingMinigame,
  toggleWaitingMinigamePause,
  waitingMinigameRenderGrid,
  waitingMinigameShape,
  waitingMinigameTickMs,
  type WaitingMinigamePiece,
  type WaitingMinigameState,
} from './waitingMinigame';

// 【補足】このファイルの役割: utils/waitingMinigame.ts（応答待ち中に遊べる「横向きテトリス」のロジック）の単体テスト。
// 通常のテトリスと違い、重力は右方向（列番号が増える方向）に働き、ある「列」の全行が埋まるとその列が消える。
// 盤面 board は行×列を 1 次元に並べた Uint8Array（index = row * cols + col、0=空・1=固定ブロック）。
// 状態は不変オブジェクトで、各関数は新しい状態を返す（操作が無効なら同じ参照を返すので toBe で検証できる）。
// 描画・キー入力は components/WaitingMinigame.tsx が担当する。

// 【補足】firstPiece: 乱数の代わりに常に 0 を返し、出現するピースを常に 'I'（棒）に固定する。
// piece(): 操作中のピースを取り出す（なければテスト失敗）。advance(): 重力 tick を指定回数進める。
const firstPiece = (): number => 0;
const piece = (state: WaitingMinigameState) => {
  if (!state.piece) throw new Error('piece missing');
  return state.piece;
};
const advance = (state: WaitingMinigameState, ticks: number) => {
  let current = state;
  for (let index = 0; index < ticks; index++) {
    current = tickWaitingMinigame(current, firstPiece);
  }
  return current;
};

describe('waiting minigame engine', () => {
  // 【補足】初期状態: 7 行×44 列の空盤面に、左上（row 0, col 0）へ I ピースが出現し、スコア等は 0。
  it('creates a 7-row wide board with a spawned piece', () => {
    const state = createWaitingMinigame({ random: firstPiece });
    expect(state.rows).toBe(WAITING_MINIGAME_ROWS);
    expect(state.cols).toBe(WAITING_MINIGAME_COLS);
    expect(state.board).toHaveLength(
      WAITING_MINIGAME_ROWS * WAITING_MINIGAME_COLS,
    );
    expect(state.board.every((cell) => cell === 0)).toBe(true);
    expect(state.piece).toEqual({
      type: 'I',
      row: 0,
      col: 0,
      rotation: 0,
    });
    expect(state.score).toBe(0);
    expect(state.cleared).toBe(0);
    expect(state.over).toBe(false);
    expect(state.paused).toBe(false);
  });

  // 【補足】重力 tick ごとにピースが右へ 1 列進む（横向きテトリスなので「落下」＝右移動）。
  it('moves the piece one column per gravity tick', () => {
    const state = createWaitingMinigame({
      rows: 3,
      cols: 6,
      random: firstPiece,
    });
    const next = tickWaitingMinigame(state, firstPiece);
    expect(piece(next).col).toBe(1);
    const third = tickWaitingMinigame(next, firstPiece);
    expect(piece(third).col).toBe(2);
  });

  // 【補足】プレイヤー操作は上下（行方向）の移動。盤面の外へ出る移動は無視され、同じ state が返る。
  it('keeps vertical moves inside the board and keeps blocked moves stable', () => {
    const state = createWaitingMinigame({
      rows: 3,
      cols: 6,
      random: firstPiece,
    });
    const down = moveWaitingMinigamePiece(state, 2);
    expect(piece(down).row).toBe(2);
    expect(moveWaitingMinigamePiece(down, 1)).toBe(down);
    const up = moveWaitingMinigamePiece(down, -2);
    expect(piece(up).row).toBe(0);
    expect(moveWaitingMinigamePiece(up, -1)).toBe(up);
  });

  // 【補足】一時停止中は移動・重力・ハードドロップ・回転のすべてが無効（同じ state を返す）。
  it('ignores movement and gravity while paused', () => {
    const state = setWaitingMinigamePaused(
      createWaitingMinigame({ rows: 3, cols: 6, random: firstPiece }),
      true,
    );
    expect(moveWaitingMinigamePiece(state, 1)).toBe(state);
    expect(tickWaitingMinigame(state, firstPiece)).toBe(state);
    expect(dropWaitingMinigamePiece(state, firstPiece)).toBe(state);
    expect(rotateWaitingMinigamePiece(state)).toBe(state);
  });

  // 【補足】最下行（row 6）で横長の I を縦向きに回転すると下にはみ出すので、盤面内（row 3）へ押し戻す
  // 「壁蹴り（wall kick）」が働くことを確認する。
  it('kicks a rotated piece back into the row range', () => {
    let state = createWaitingMinigame({
      rows: 7,
      cols: 10,
      random: firstPiece,
    });
    for (let index = 0; index < 6; index++) {
      state = moveWaitingMinigamePiece(state, 1);
    }
    expect(piece(state).row).toBe(6);
    const rotated = rotateWaitingMinigamePiece(state);
    expect(piece(rotated).rotation).toBe(1);
    expect(piece(rotated).row).toBe(3);
  });

  // 【補足】右端（幅 6 で col 2〜5 を占有）で回転しても、ピースが盤面の右端からはみ出さないこと。
  it('keeps rotation inside the board at the right edge', () => {
    let state = createWaitingMinigame({
      rows: 7,
      cols: 6,
      random: firstPiece,
    });
    for (let index = 0; index < 2; index++) {
      state = tickWaitingMinigame(state, firstPiece);
    }
    expect(piece(state).col).toBe(2);
    const rotated = rotateWaitingMinigamePiece(state);
    expect(piece(rotated).rotation).toBe(1);
    expect(piece(rotated).col).toBe(2);
    expect(piece(rotated).col + 1).toBeLessThanOrEqual(rotated.cols);
  });

  // 【補足】2 行×6 列の盤面での手順:
  // 1. 3 tick で 1 本目の I が右端に着地して固定（row 0 の col 2〜5 が 1）、次のピースが row 1 に出現。
  // 2. さらに 3 tick で 2 本目が row 1 に固定され、col 2〜5 の 4 列が全行埋まって消える。
  //    1 列 50 点 × 4 = 200 点、盤面は空に戻り、ゲームは続行する。
  it('locks, clears full columns and scores 50 per column', () => {
    let state = createWaitingMinigame({
      rows: 2,
      cols: 6,
      random: firstPiece,
    });
    state = advance(state, 3);
    expect(state.score).toBe(0);
    expect(Array.from(state.board)).toEqual([
      0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0,
    ]);
    expect(piece(state).row).toBe(1);

    state = advance(state, 3);
    expect(state.score).toBe(4 * WAITING_MINIGAME_CLEAR_SCORE);
    expect(state.cleared).toBe(4);
    expect(Array.from(state.board)).toEqual(new Array(12).fill(0));
    expect(state.piece).not.toBeNull();
    expect(state.over).toBe(false);
  });

  // 【補足】列が消えたら、その右側に残ったブロックが左へ 1 列ずれて空いた列を詰めること。
  // ここでは col 0 の row 0〜1 にブロックを置き、row 2 の I（col 0〜3）を右端で固定させると col 0 が全行埋まって消え、
  // 残った row 2 の col 1〜3 のブロックが col 0〜2（index 8〜10）へ移ることを確認する。
  // `satisfies WaitingMinigamePiece` は「型に合っているか検査するが、値の型推論は変えない」TypeScript の構文。
  it('shifts remaining blocks left after clearing a column', () => {
    const base = createWaitingMinigame({
      rows: 3,
      cols: 4,
      random: firstPiece,
    });
    const board = new Uint8Array(12);
    board[0 * 4 + 0] = 1;
    board[1 * 4 + 0] = 1;
    const state: WaitingMinigameState = {
      ...base,
      board,
      piece: {
        type: 'I',
        row: 2,
        col: 0,
        rotation: 0,
      } satisfies WaitingMinigamePiece,
    };
    const next = tickWaitingMinigame(state, firstPiece);
    expect(next.cleared).toBe(1);
    expect(next.score).toBe(WAITING_MINIGAME_CLEAR_SCORE);
    expect(Array.from(next.board)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0,
    ]);
  });

  // 【補足】1 行×3 列では 4 マス幅の I が出現できないので、即ゲームオーバー（piece=null）。
  // 終了後の tick や一時停止は何も変えない。
  it('ends the game when no spawn position is available', () => {
    const state = createWaitingMinigame({
      rows: 1,
      cols: 3,
      random: firstPiece,
    });
    expect(state.over).toBe(true);
    expect(state.piece).toBeNull();
    expect(tickWaitingMinigame(state, firstPiece)).toBe(state);
    expect(setWaitingMinigamePaused(state, true)).toBe(state);
  });

  // 【補足】一時停止の切り替えと、既に同じ状態への設定では同じ参照を返す（無駄な再描画を防ぐ）こと。
  it('toggles pause only while running', () => {
    const state = createWaitingMinigame({
      rows: 3,
      cols: 6,
      random: firstPiece,
    });
    const paused = toggleWaitingMinigamePause(state);
    expect(paused.paused).toBe(true);
    expect(toggleWaitingMinigamePause(paused).paused).toBe(false);
    expect(setWaitingMinigamePaused(paused, true)).toBe(paused);
  });

  // 【補足】リスタートは盤面サイズを保ち、スコア・消去数・盤面をクリアして新しいピースを出す。
  it('restarts with the same dimensions and a clean board', () => {
    const state = createWaitingMinigame({
      rows: 5,
      cols: 9,
      random: firstPiece,
    });
    const restart = restartWaitingMinigame(
      { ...state, score: 300, cleared: 6 },
      firstPiece,
    );
    expect(restart.rows).toBe(5);
    expect(restart.cols).toBe(9);
    expect(restart.score).toBe(0);
    expect(restart.cleared).toBe(0);
    expect(restart.board.every((cell) => cell === 0)).toBe(true);
    expect(restart.piece).not.toBeNull();
  });

  // 【補足】tick 間隔は 140ms から消去 1 列ごとに 6ms 短くなり、最短 60ms で下げ止まる。負の値は 0 扱い。
  it('accelerates with cleared columns and stops at the floor', () => {
    expect(waitingMinigameTickMs(0)).toBe(140);
    expect(waitingMinigameTickMs(5)).toBe(110);
    expect(waitingMinigameTickMs(10)).toBe(80);
    expect(waitingMinigameTickMs(1_000)).toBe(60);
    expect(waitingMinigameTickMs(-3)).toBe(140);
  });

  // 【補足】描画用グリッドでは、操作中のピースを 2、固定ブロックを 1、空を 0 として区別する。
  it('separates settled blocks from the active piece in the render grid', () => {
    const state = createWaitingMinigame({
      rows: 2,
      cols: 4,
      random: firstPiece,
    });
    const grid = waitingMinigameRenderGrid(state);
    expect(Array.from(grid.slice(0, 4))).toEqual([2, 2, 2, 2]);
    expect(Array.from(grid.slice(4))).toEqual([0, 0, 0, 0]);
  });

  // 【補足】ゲーム開始演出では、ブロックが飛んできて盤面右側 4 列にまばらな塊（cluster）を作り、
  // 同じ塊が置かれた状態でゲームが始まる。塊が 12 マスで右端 4 列内にあること、
  // initialSettled で渡すと固定ブロックとして盤面に入り、最初のピースも出現することを確認する。
  it('pre-fills the intro start cluster before the first piece spawns', () => {
    const cluster = buildWaitingMinigameStartCluster(firstPiece);
    expect(cluster).toHaveLength(12);
    expect(
      cluster.every(
        (index) => index % WAITING_MINIGAME_COLS >= WAITING_MINIGAME_COLS - 4,
      ),
    ).toBe(true);
    const state = createWaitingMinigame({
      random: firstPiece,
      initialSettled: cluster,
    });
    for (const index of cluster) {
      expect(state.board[index]).toBe(1);
    }
    const grid = waitingMinigameRenderGrid(state);
    expect(Array.from(grid.slice(0, 4))).toEqual([2, 2, 2, 2]);
  });

  // 【補足】全 7 種のピースが 4 つの回転状態を持ち、各形状は 4 マスで、行・列の最小オフセットが 0
  // （左上詰めに正規化済み）であること。回転値 4 は 0 と同じ形状（同一参照）になる。
  it('exposes four normalized rotations for every piece', () => {
    for (const type of ['I', 'O', 'T', 'S', 'Z', 'J', 'L'] as const) {
      for (let rotation = 0; rotation < 4; rotation++) {
        const offsets = waitingMinigameShape(type, rotation);
        expect(offsets).toHaveLength(4);
        expect(Math.min(...offsets.map(([row]) => row))).toBe(0);
        expect(Math.min(...offsets.map(([, col]) => col))).toBe(0);
      }
      expect(waitingMinigameShape(type, 4)).toBe(waitingMinigameShape(type, 0));
    }
  });
});
