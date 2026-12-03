/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI rewind state machine and helpers reproduce the ink
 * RewindSelector behavior: real-user-turn filtering, the 7-row scroll
 * window, the checkpoint-dependent restore option list, and the
 * pick → restore-options/confirm → restoring phase transitions.
 *
 * 日本語
 * OpenTUI 版の巻き戻し（/rewind）の状態機械と補助関数が、ink 版 RewindSelector と同じ挙動を
 * 再現することを検証する。対象: 本物のユーザーターンだけを残す絞り込み、7 行のスクロール窓、
 * チェックポイントの有無で変わる復元オプション一覧、そして
 * 「ターン選択（pick）→ 復元方法選択（restore-options）/ 確認（confirm）→ 復元中（restoring）」という段階遷移。
 */

// 【補足】このファイルの役割: session-rewind-model.ts の純粋関数・reducer を単体テストする。
// /rewind は「過去のユーザー発言の時点まで会話（とファイル変更）を巻き戻す」機能で、
// UI 部品は session-rewind.tsx、ここで検証するのは描画に依存しないロジック部分。
// 末尾の rewindApiCutPoint のテストは、モデルに送る API 履歴（@google/genai の Content[]）の
// どこで切り詰めるかを求める関数の検証。
// 【補足】キーボード操作を高速に連打したときの挙動は session-rewind.burst.test.tsx が担当する。

import { describe, it, expect } from 'vitest';
import type { Content, Part } from '@google/genai';
import {
  SYSTEM_REMINDER_OPEN,
  SYSTEM_REMINDER_CLOSE,
} from '@qwen-code/qwen-code-core';
import {
  isRewindableTurn,
  rewindableTurns,
  rewindScrollWindow,
  buildRestoreOptions,
  createRewindState,
  rewindReducer,
  rewindApiCutPoint,
  REWIND_MAX_VISIBLE_ITEMS,
  type RewindTurn,
} from './session-rewind-model.js';

// 【補足】テスト用ターンを作るヘルパー。既定は普通のユーザー発言で、必要な項目だけ上書きする。
function turn(overrides: Partial<RewindTurn> = {}): RewindTurn {
  return { id: 't1', text: 'fix the bug', ...overrides };
}

// 【補足】巻き戻し先の候補にしてよいターンの判定テスト（ink の historyMapping.isRealUserTurn と同等）。
// モデルに送られていない入力（空文字・/コマンド・? 始まりのヘルプ）は候補から外す。
// ただし "/Users/..." のようなファイルパスはコマンドではないので残す。
// sentToModel が明示されていれば、テキストの形に関係なくそちらを優先する。
describe('session-rewind turn filtering (isRealUserTurn parity)', () => {
  it('keeps real prompts', () => {
    expect(isRewindableTurn(turn())).toBe(true);
  });

  it('drops empty prompts', () => {
    expect(isRewindableTurn(turn({ text: '' }))).toBe(false);
  });

  it('drops slash commands and ?-prefixed queries', () => {
    expect(isRewindableTurn(turn({ text: '/compact' }))).toBe(false);
    expect(isRewindableTurn(turn({ text: '?quick question' }))).toBe(false);
  });

  it('keeps file paths that only look like commands', () => {
    expect(isRewindableTurn(turn({ text: '/Users/me/x.ts' }))).toBe(true);
  });

  it('honors an explicit sentToModel flag', () => {
    expect(isRewindableTurn(turn({ sentToModel: false }))).toBe(false);
    expect(
      isRewindableTurn(turn({ text: '/compact', sentToModel: true })),
    ).toBe(true);
  });

  it('filters a mixed transcript', () => {
    const turns = [
      turn({ id: 'a', text: 'first prompt' }),
      turn({ id: 'b', text: '/compact' }),
      turn({ id: 'c', text: 'second prompt' }),
    ];
    expect(rewindableTurns(turns).map((t) => t.id)).toEqual(['a', 'c']);
  });
});

// 【補足】ターン一覧のスクロール窓計算のテスト。rewindScrollWindow(全件数, 最大表示数, 選択位置) は
// 表示開始位置 offset・表示件数・上下の「もっとある」矢印を出すかを返す。
// 選択中の項目をなるべく中央に置き、端では窓を先頭/末尾に寄せる（はみ出さないよう clamp）。
describe('session-rewind scroll window (RewindSelector parity)', () => {
  it('shows everything without arrows when the list fits', () => {
    expect(rewindScrollWindow(3, REWIND_MAX_VISIBLE_ITEMS, 2)).toEqual({
      offset: 0,
      visibleCount: 3,
      showScrollUp: false,
      showScrollDown: false,
    });
  });

  it('caps the visible rows at the max', () => {
    const win = rewindScrollWindow(20, REWIND_MAX_VISIBLE_ITEMS, 19);
    expect(win.visibleCount).toBe(7);
  });

  it('centers the selection with clamped offsets', () => {
    // selected 4 -> 4 - floor(7/2) = 1
    // 選択位置 4 → 4 - floor(7/2) = 1 が表示開始位置になる（選択項目が窓の中央に来る）。
    expect(rewindScrollWindow(10, 7, 4)).toMatchObject({
      offset: 1,
      showScrollUp: true,
      showScrollDown: true,
    });
  });

  // 【補足】最新（末尾 9）を選ぶと、中央寄せの計算値 6 を上限 10-7=3 に clamp して末尾に固定。
  it('pins the window to the end for the newest turn', () => {
    expect(rewindScrollWindow(10, 7, 9)).toMatchObject({
      offset: 3,
      showScrollUp: true,
      showScrollDown: false,
    });
  });

  it('pins the window to the start for the oldest turn', () => {
    expect(rewindScrollWindow(10, 7, 0)).toMatchObject({
      offset: 0,
      showScrollUp: false,
      showScrollDown: true,
    });
  });
});

// 【補足】復元方法の選択肢を作る buildRestoreOptions のテスト（ink の getRestoreOptions と同等）。
// ファイルチェックポイントで記録された変更（diffStats）があるときだけ「コードと会話の両方」
// 「コードのみ」を出す。変更が無い／ファイル一覧が空なら「会話のみ」「キャンセル」だけになる。
describe('session-rewind restore options (getRestoreOptions parity)', () => {
  // 【補足】insertions/deletions があっても filesChanged が空なら「変更なし」とみなすことも確認している。
  it('offers only conversation + cancel without captured changes', () => {
    expect(buildRestoreOptions(undefined).map((o) => o.key)).toEqual([
      'conversation',
      'cancel',
    ]);
    expect(
      buildRestoreOptions({
        filesChanged: [],
        insertions: 3,
        deletions: 1,
      }).map((o) => o.key),
    ).toEqual(['conversation', 'cancel']);
  });

  it('offers both/conversation/code with the diff detail line', () => {
    const options = buildRestoreOptions({
      filesChanged: ['a.ts', 'b.ts'],
      insertions: 10,
      deletions: 2,
    });
    expect(options.map((o) => o.key)).toEqual([
      'both',
      'conversation',
      'code',
      'cancel',
    ]);
    expect(options[0]?.detail).toBe('(+10 -2 in 2 files)');
  });

  // 【補足】英語の単数/複数（1 file / 2 files）の出し分けを確認。
  it('uses the singular file wording for one changed file', () => {
    const options = buildRestoreOptions({
      filesChanged: ['a.ts'],
      insertions: 1,
      deletions: 0,
    });
    expect(options[0]?.detail).toBe('(+1 -0 in 1 file)');
  });
});

// 【補足】ダイアログの状態機械（rewindReducer）のテスト。reducer は「現在の状態＋アクション → 新しい状態」を
// 返す純粋関数（React の useReducer に渡す）で、副作用を持たないため状態遷移だけを直接検証できる。
// 段階（phase）: pick=ターン選択 → (Enter) → restore-options=復元方法選択（チェックポイント有効時）
// または confirm=従来の確認（無効時）→ restoring=復元実行中（以後キー入力は無視）。
describe('session-rewind state machine', () => {
  // 【補足】初期カーソルは最新ターン（末尾 = turnCount-1）。直前の発言を巻き戻すのが最も多い操作のため。
  it('starts on the most recent turn', () => {
    const state = createRewindState(3);
    expect(state).toEqual({
      phase: 'pick',
      turnCount: 3,
      selectedIndex: 2,
      selectedTurnIndex: null,
      restoreOptionIndex: 0,
    });
  });

  // 【補足】上下キーを必要以上に押しても、カーソルは 0〜turnCount-1 の範囲で止まる（循環しない）。
  it('clamps pick-list navigation', () => {
    let state = createRewindState(3);
    state = rewindReducer(state, { type: 'select-up' });
    state = rewindReducer(state, { type: 'select-up' });
    state = rewindReducer(state, { type: 'select-up' });
    expect(state.selectedIndex).toBe(0);
    state = rewindReducer(state, { type: 'select-down' });
    state = rewindReducer(state, { type: 'select-down' });
    state = rewindReducer(state, { type: 'select-down' });
    state = rewindReducer(state, { type: 'select-down' });
    expect(state.selectedIndex).toBe(2);
  });

  it('opens restore options when file checkpointing is on', () => {
    let state = createRewindState(3);
    state = rewindReducer(state, { type: 'select-up' });
    state = rewindReducer(state, {
      type: 'enter-pick',
      fileCheckpointingEnabled: true,
    });
    expect(state.phase).toBe('restore-options');
    expect(state.selectedTurnIndex).toBe(1);
    expect(state.restoreOptionIndex).toBe(0);
  });

  it('opens the legacy confirm when file checkpointing is off', () => {
    let state = createRewindState(2);
    state = rewindReducer(state, {
      type: 'enter-pick',
      fileCheckpointingEnabled: false,
    });
    expect(state.phase).toBe('confirm');
    expect(state.selectedTurnIndex).toBe(1);
  });

  // 【補足】候補が 0 件のときに Enter しても、存在しないターンを選んだ状態にならないこと。
  it('refuses to open with zero turns', () => {
    const state = createRewindState(0);
    const next = rewindReducer(state, {
      type: 'enter-pick',
      fileCheckpointingEnabled: true,
    });
    expect(next.phase).toBe('pick');
  });

  it('navigates restore options with clamping', () => {
    let state = createRewindState(2);
    state = rewindReducer(state, {
      type: 'enter-pick',
      fileCheckpointingEnabled: true,
    });
    state = rewindReducer(state, { type: 'option-up', optionCount: 4 });
    expect(state.restoreOptionIndex).toBe(0);
    state = rewindReducer(state, { type: 'option-down', optionCount: 4 });
    state = rewindReducer(state, { type: 'option-down', optionCount: 4 });
    state = rewindReducer(state, { type: 'option-down', optionCount: 4 });
    state = rewindReducer(state, { type: 'option-down', optionCount: 4 });
    expect(state.restoreOptionIndex).toBe(3);
  });

  it('goes back to the pick list and clears the selection', () => {
    let state = createRewindState(2);
    state = rewindReducer(state, {
      type: 'enter-pick',
      fileCheckpointingEnabled: true,
    });
    state = rewindReducer(state, { type: 'back' });
    expect(state.phase).toBe('pick');
    expect(state.selectedTurnIndex).toBeNull();
    // back in pick is a no-op
    // pick 段階での back は何もしない（同じ状態を返す）。
    expect(rewindReducer(state, { type: 'back' })).toEqual(state);
  });

  // 【補足】復元開始後（restoring）はどのアクションも無視されることを確認。復元中に Esc や
  // カーソル移動で状態が変わると、実行中の復元処理と画面表示が食い違ってしまうため。
  it('enters restoring from a sub-phase and then ignores keys', () => {
    let state = createRewindState(2);
    state = rewindReducer(state, {
      type: 'enter-pick',
      fileCheckpointingEnabled: false,
    });
    state = rewindReducer(state, { type: 'begin-restore' });
    expect(state.phase).toBe('restoring');
    expect(rewindReducer(state, { type: 'back' })).toEqual(state);
    expect(rewindReducer(state, { type: 'select-up' })).toEqual(state);
    expect(
      rewindReducer(state, {
        type: 'enter-pick',
        fileCheckpointingEnabled: true,
      }),
    ).toEqual(state);
  });
});

// 【補足】以下は API 履歴（モデルに送る Content[]）を組み立てるヘルパー群。
// Content は @google/genai の型で、role（'user' / 'model'）と parts（テキスト・画像・関数結果など）を持つ。
// `as Part` / `as unknown as Part` はテスト用に最小限のオブジェクトを型に当てはめるためのキャスト。
//  - userPrompt: 普通のテキスト発言
//  - imagePrompt: テキスト＋画像（inlineData）付きの発言
//  - toolResult: ツール実行結果（functionResponse）。role は 'user' だが人間の発言ではない
//  - startupContext: 起動時に注入される環境情報（<system-reminder> で囲まれたもの）
function userPrompt(text: string): Content {
  return { role: 'user', parts: [{ text } as Part] };
}

function imagePrompt(text: string): Content {
  return {
    role: 'user',
    parts: [
      { text } as Part,
      {
        inlineData: { mimeType: 'image/png', data: 'AAA=' },
      } as unknown as Part,
    ],
  };
}

function toolResult(): Content {
  return {
    role: 'user',
    parts: [
      {
        functionResponse: { name: 'tool', response: { result: 'ok' } },
      } as unknown as Part,
    ],
  };
}

function startupContext(): Content {
  return userPrompt(
    `${SYSTEM_REMINDER_OPEN}\nEnvironment context...\n${SYSTEM_REMINDER_CLOSE}`,
  );
}

// 【補足】rewindApiCutPoint(API 履歴, N) のテスト。N 番目（1 始まり）の「本物のユーザー発言」が
// API 履歴の何番目にあるかを返す。巻き戻し時はこの位置以降を履歴から切り捨てる。
// テキスト一致ではなく「数えた順番（位置）」で探すのがポイント。
describe('rewindApiCutPoint (positional, text-independent)', () => {
  it('locates the N-th real user prompt regardless of transcript text', () => {
    // The UI transcript projects an image turn as `${text} 📎1`, but the
    // API entry carries raw parts — matching must not depend on text.
    //
    // 日本語
    // UI 上のトランスクリプトでは画像付きターンが `${text} 📎1` のように表示されるが、
    // API 側のエントリは加工前の parts を持つ。したがって一致判定はテキストに依存してはならない。
    const api: Content[] = [
      userPrompt('first'),
      { role: 'model', parts: [{ text: 'reply' } as Part] },
      imagePrompt('second'),
    ];
    expect(rewindApiCutPoint(api, 1)).toBe(0);
    expect(rewindApiCutPoint(api, 2)).toBe(2);
  });

  // 【補足】起動時コンテキストやツール結果は role='user' でも人間の発言ではないので数えない。
  // 例: [起動時(0), first(1), ツール結果(2), second(3)] → 1 番目は 1、2 番目は 3。
  it('skips startup-context and tool-result entries', () => {
    const api: Content[] = [
      startupContext(),
      userPrompt('first'),
      toolResult(),
      userPrompt('second'),
    ];
    expect(rewindApiCutPoint(api, 1)).toBe(1);
    expect(rewindApiCutPoint(api, 2)).toBe(3);
  });

  // 【補足】チャット圧縮で古い発言が要約に吸収されると、API 履歴の発言数が UI の表示より少なくなる。
  // その場合は「見つからない」を -1 で返し、呼び出し側が誤った位置で切り詰めないようにする。
  it('returns -1 when the history holds fewer prompts (compressed turn)', () => {
    const api: Content[] = [userPrompt('first')];
    expect(rewindApiCutPoint(api, 2)).toBe(-1);
    expect(rewindApiCutPoint([], 1)).toBe(-1);
  });
});
