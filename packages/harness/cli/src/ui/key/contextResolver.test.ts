/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { resolve, mergeBindingIndex } from './contextResolver.js';
import {
  parseContextBindings,
  indexBindingsByContext,
  defaultParsedBindings,
} from './contextBindings.js';
import type { Key } from '../contexts/KeypressContext.js';
import type { KeyboardContextName } from '../contexts/KeyboardContextRegistry.js';

// 【補足】このファイルの役割: contextResolver.ts の resolve()（押されたキー × 有効なコンテキスト集合
// → 実行すべきアクション）と mergeBindingIndex()（既定の割り当て＋ユーザー設定の合成）を検証する。
// 「コンテキスト」とは Global / Chat / Dialog / Autocomplete など、画面の状態ごとのキー割り当ての層。
// 判定順は (1) Global の貫通（penetrate）割り当て → (2) 宣言順が後のコンテキストほど優先 → … となる。
// 実際の既定割り当て（contextBindings.ts の defaultParsedBindings）を使うので、
// 既定のキー配置が変わるとこのテストも影響を受ける。

// 【補足】テスト用の Key オブジェクトを作るヘルパー。全修飾キー false の既定値に、
// 指定したプロパティだけを上書きする。Partial<Key> は「Key の全プロパティを省略可能にした型」。
function makeKey(overrides: Partial<Key>): Key {
  return {
    name: '',
    shift: false,
    alt: false,
    ctrl: false,
    cmd: false,
    insertable: false,
    sequence: '',
    ...overrides,
  };
}

// 【補足】有効なコンテキスト名の集合を作るヘルパー。`...names` は可変長引数（Java の String... names 相当）。
function activeSet(
  ...names: KeyboardContextName[]
): ReadonlySet<KeyboardContextName> {
  return new Set(names);
}

// 【補足】既定の割り当てをコンテキスト別に索引化したもの。resolve() の第 3 引数に渡す。
const defaultIndex = indexBindingsByContext(defaultParsedBindings);

describe('resolve', () => {
  // 【補足】Global コンテキストの割り当てが、他コンテキストとどう競合解決されるかを検証するグループ。
  // Ctrl+C は「貫通しない（non-penetrating）」Global 割り当てなので、上位コンテキストに同じキーが
  // 無いときだけ Global の app:interrupt（中断）になる。
  describe('Global penetration', () => {
    it('Ctrl+C resolves to app:interrupt when only Fullscreen is active (no Chat)', () => {
      // With ctrl+c as non-penetrating Global, it resolves to Global:app:interrupt
      // only when no higher-priority context has a ctrl+c binding.
      // Fullscreen has no ctrl+c binding, so Global's non-penetrating binding matches.
      // ctrl+c が下位のコンテキストを貫通しない Global の割り当てになったため、それより優先度の高いコンテキストに割り当てがない場合だけ Global:app:interrupt に解決する。
      // Fullscreen には ctrl+c の割り当てがなく、Global のこの割り当てが一致する。
      const result = resolve(
        makeKey({ name: 'c', ctrl: true }),
        activeSet('Global', 'Fullscreen'),
        defaultIndex,
      );
      expect(result).not.toBeNull();
      expect(result!.action).toBe('app:interrupt');
      expect(result!.context).toBe('Global');
      // Non-penetrating now — not checked in step 1
      // 現在は貫通しない割り当てなので手順 1 では調べない。
      expect(result!.penetrated).toBe(false);
    });

    it('Ctrl+C resolves to Chat:edit:clear when Chat is active', () => {
      // With ctrl+c moved to non-penetrating Global, Chat:edit:clear takes priority
      // because Chat (priority 10) is checked before Global non-penetrating (step 4).
      // This allows InputPrompt to clear the buffer + reset completion state.
      // 【注意: 実装との差異】現在の contextResolver.ts は数値の優先度を持たず、
      // KEYBOARD_CONTEXTS の宣言順だけで優先を決める（"priority 10" は旧実装の名残）。
      // 結論（Chat が非貫通 Global より先に判定される）は変わらない。
      // ctrl+c が貫通しない Global の割り当てになり、Chat（優先度 10）は非貫通の Global（手順 4）より先に調べるため、Chat:edit:clear が優先される。
      // これにより InputPrompt でバッファを消去し、補完状態もリセットできる。
      const result = resolve(
        makeKey({ name: 'c', ctrl: true }),
        activeSet('Global', 'Chat', 'Dialog'),
        defaultIndex,
      );
      expect(result).not.toBeNull();
      expect(result!.action).toBe('edit:clear');
      expect(result!.context).toBe('Chat');
      expect(result!.penetrated).toBe(false);
    });
  });

  // 【補足】複数コンテキストが同じキーを持つとき、宣言順が後の（より手前の層の）コンテキストが勝つことを
  // 検証するグループ。例えば補完候補が出ている間の ↑ キーは履歴移動ではなく候補選択になる。
  describe('Layer priority', () => {
    // 【補足】補完（Autocomplete）表示中は ↑ が Chat の履歴移動より先に「前の候補へ」として扱われる。
    it('Autocomplete captures Up before Chat when both active', () => {
      const result = resolve(
        makeKey({ name: 'up' }),
        activeSet('Global', 'Chat', 'Autocomplete'),
        defaultIndex,
      );
      expect(result).not.toBeNull();
      expect(result!.context).toBe('Autocomplete');
      expect(result!.action).toBe('suggest:focusPrevious');
    });

    // 【補足】ダイアログ表示中の Esc はダイアログを閉じる操作になり、入力欄（Chat）には渡らない。
    it('Dialog captures Escape before Chat', () => {
      const result = resolve(
        makeKey({ name: 'escape' }),
        activeSet('Global', 'Chat', 'Dialog'),
        defaultIndex,
      );
      expect(result).not.toBeNull();
      expect(result!.context).toBe('Dialog');
      expect(result!.action).toBe('dialog:escape');
    });

    // 【補足】Ctrl+R は Vim ノーマルモードの redo や履歴検索にも割り当てがあるが、ダイアログ
    // （ここではモデル選択ダイアログの再読み込み model:refresh）が最優先になることを検証。
    it('Dialog captures Ctrl+R before Vim redo and chat history search', () => {
      const result = resolve(
        makeKey({ name: 'r', ctrl: true }),
        activeSet('Global', 'Chat', 'HistorySearch', 'VimNormal', 'Dialog'),
        defaultIndex,
      );
      expect(result).not.toBeNull();
      expect(result!.context).toBe('Dialog');
      expect(result!.action).toBe('model:refresh');
    });

  });

  // 【補足】Chat だけが有効なとき、Enter が入力送信（input:submit）に解決される基本ケース。
  describe('Single context', () => {
    it('Chat resolves enter to input:submit', () => {
      const result = resolve(
        makeKey({ name: 'enter' }),
        activeSet('Global', 'Chat'),
        defaultIndex,
      );
      expect(result).not.toBeNull();
      expect(result!.action).toBe('input:submit');
      expect(result!.context).toBe('Chat');
    });
  });

  // 【補足】どこにも割り当てが無いキー（F20）や、有効なコンテキストが空の場合は null を返す。
  // 呼び出し側（ui/hooks/useContextRouting.ts）は null なら何もしない／通常の文字入力として扱う。
  describe('No match', () => {
    it('returns null for unbound key', () => {
      const result = resolve(
        makeKey({ name: 'f20' }),
        activeSet('Global', 'Chat'),
        defaultIndex,
      );
      expect(result).toBeNull();
    });

    it('returns null with no active contexts', () => {
      const result = resolve(
        makeKey({ name: 'enter' }),
        activeSet(),
        defaultIndex,
      );
      expect(result).toBeNull();
    });
  });

});

// 【補足】ユーザーのキー割り当て設定を既定の割り当てに重ねる処理の検証。
describe('mergeBindingIndex', () => {
  // 【補足】既定に無いキー（F3）を Chat に追加すると、合成結果の Chat 配列に含まれる。
  // `!` は非 null アサーション（「ここでは undefined でない」とコンパイラに伝えるだけで実行時チェックはない）。
  it('adds user bindings to existing context', () => {
    const userBindings = parseContextBindings([
      {
        context: 'Chat',
        bindings: {
          f3: 'custom:action',
        },
      },
    ]);

    const merged = mergeBindingIndex(userBindings);
    const chatBindings = merged.get('Chat')!;
    const customBinding = chatBindings.find(
      (b) => b.action === 'custom:action',
    );
    expect(customBinding).toBeDefined();
  });

  // 【補足】既定で input:submit の Enter をユーザーが別アクションに割り当てると、同じキーの既存割り当てが
  // 追加ではなく置き換えられることを検証（重複して両方が残ると、どちらが効くか不定になる）。
  it('overrides existing binding with same key', () => {
    const userBindings = parseContextBindings([
      {
        context: 'Chat',
        bindings: {
          enter: 'custom:overrideSubmit',
        },
      },
    ]);

    const merged = mergeBindingIndex(userBindings);
    const chatBindings = merged.get('Chat')!;
    // The enter binding should now map to the override
    // Enter の割り当ては上書きしたアクションに対応すること。
    const enterBinding = chatBindings.find((b) =>
      b.keyBinding.matches(makeKey({ name: 'enter' })),
    );
    expect(enterBinding?.action).toBe('custom:overrideSubmit');
  });
});
