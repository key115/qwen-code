// 【補足】このファイルの役割: ledger-turn-key.ts の単体テスト。
// Session.ts はターン途中の自動継続（Stop フック・TODO 停止ガード・バックグラウンド結果の注入など）の
// たびにプロンプト ID を `<base>_<suffix>_<n>` に書き換える。一方、ターン単位の台帳（ledger）は
// 継続を同じターンとして扱う必要があるため、deriveLedgerTurnKey() でサフィックスを剥がして基本キーに戻す。
// ここでは (1) 正規化が正しく働くこと、(2) 誤って剥がさないこと、(3) 生成側 buildContinuationPromptId() と
// 正規化側が同じ語彙を共有し往復で元に戻ること、を検証する。
// 【補足】base の `########1` は実際のプロンプト ID 形式（セッション ID + 区切り + 連番）を模した値【推測】。
import { describe, it, expect } from 'vitest';
import {
  LEDGER_CONTINUATION_SUFFIXES,
  buildContinuationPromptId,
  deriveLedgerTurnKey,
} from './ledger-turn-key.js';

describe('deriveLedgerTurnKey', () => {
  const base = 'test-session-id########1';

  // Each continuation suffix alternative must normalize to the base key, or a
  // continuation would read as a new turn and reset the consumed marks (R8-F4).
  // 各継続サフィックスはどれも基本キーに正規化されなければならない。そうでないと継続が
  // 新しいターンと解釈され、消費済みマークがリセットされてしまう（R8-F4）。
  it.each(LEDGER_CONTINUATION_SUFFIXES)(
    'strips the _%s_N continuation suffix',
    (suffix) => {
      expect(deriveLedgerTurnKey(`${base}_${suffix}_1`)).toBe(base);
    },
  );

  // 【補足】正規表現 `\d+` により 2 桁以上の通し番号も剥がせること。
  it('strips a multi-digit continuation ordinal', () => {
    expect(deriveLedgerTurnKey(`${base}_stop_hook_12`)).toBe(base);
  });

  it('leaves a base prompt id without a continuation suffix unchanged', () => {
    expect(deriveLedgerTurnKey(base)).toBe(base);
  });

  // 【補足】語彙に無いサフィックス（_other_1）や、末尾でない一致（_stop_hook_1_extra）は剥がさない。
  // 正規表現が末尾 `$` に固定されていることの確認でもある。
  it('leaves an unrecognized suffix unchanged', () => {
    expect(deriveLedgerTurnKey(`${base}_other_1`)).toBe(`${base}_other_1`);
  });

  it('only strips a trailing suffix, not an interior match', () => {
    expect(deriveLedgerTurnKey(`${base}_stop_hook_1_extra`)).toBe(
      `${base}_stop_hook_1_extra`,
    );
  });
});

describe('continuation suffix vocabulary (R9-11)', () => {
  const base = 'test-session-id########1';

  // Pin the vocabulary content at runtime, not only via the compile-time
  // literal-union type: dropping a suffix must fail here even though the
  // it.each below would simply generate fewer cases (S7).
  //
  // 日本語
  // 語彙の内容は、コンパイル時のリテラルユニオン型だけでなく実行時にも固定して確認する: サフィックスを
  // 1 つ削除しても、下の it.each は単に生成するケースが減るだけで通ってしまうが、ここでは失敗させたい（S7）。
  it('contains exactly the four continuation suffixes', () => {
    expect([...LEDGER_CONTINUATION_SUFFIXES]).toEqual([
      'todo_stop_guard',
      'stop_hook',
      'background_result',
      'mid_turn',
    ]);
  });

  // The generation side (buildContinuationPromptId, used by Session.ts) and the
  // stripping side (deriveLedgerTurnKey) share one vocabulary; every id the
  // builders produce must normalize back to its base, so the two cannot drift.
  //
  // 日本語
  // 生成側（Session.ts が使う buildContinuationPromptId）と除去側（deriveLedgerTurnKey）は 1 つの語彙を
  // 共有している。生成関数が作る ID はすべて元の基本キーへ正規化し直せなければならず、これで両者のずれを防ぐ。
  it.each(LEDGER_CONTINUATION_SUFFIXES)(
    'round-trips a built _%s_N id back to its base',
    (suffix) => {
      for (const ordinal of [1, 7, 42]) {
        const built = buildContinuationPromptId(base, suffix, ordinal);
        expect(built).toBe(`${base}_${suffix}_${ordinal}`);
        expect(deriveLedgerTurnKey(built)).toBe(base);
      }
    },
  );
});
