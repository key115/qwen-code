import { describe, expect, it } from 'vitest';
import { CONFUSABLE_PROTOTYPES } from './unicodeConfusables';
import { remoteNameSkeleton } from './remote-name-skeleton';

// 【補足】このファイルの役割: 自動生成された Unicode 紛らわしい文字（confusables）表
// CONFUSABLE_PROTOTYPES（utils/unicodeConfusables.ts、scripts/generate-confusables.mjs が生成）と、
// それを使って名前を「見た目が同じなら同じ文字列」に畳み込む remoteNameSkeleton()
// （utils/remote-name-skeleton.ts）が矛盾しないことを検証する。
// remoteNameSkeleton() は components/BranchPickerPopover.tsx で、Git リモート名の中に
// 見た目がそっくりな別名（例: `origin` と キリル文字の `оrigin`）が混ざっていないかを検出するのに使われる。
// 表が手で書き換えられたり再生成が古いままだったりすると、なりすましリモート名の検出が漏れる。

// Integrity gate for the committed table: a hand-edit or a stale
// regeneration that breaks any of these re-opens the skeleton splits
// the generator's closures exist to close — a value that is not a
// fixed point of the runtime fold puts one ink-identical class into
// two skeletons, and a value carrying a table key makes the fold
// order-dependent (the first substitution wins over the deeper one).
//
// 日本語
// コミット済みの表に対する整合性チェック（ゲート）。手作業の編集や古い再生成によって
// 以下のどれかが崩れると、生成スクリプトの閉包（closure）処理がわざわざ塞いだ
// 「スケルトンの分裂」が再発する。すなわち:
// - 値が実行時の畳み込み（fold）の不動点（fixed point）でないと、見た目が同一の文字クラスが
//   2 つの異なるスケルトンに分かれてしまう。
// - 値の中に表のキーが含まれていると、畳み込みの結果が置換順序に依存してしまう
//   （先に当たった置換が、より深い置換より優先されてしまう）。
// 【補足】「スケルトン（skeleton）」とは、見た目が同じ文字列なら同じになるよう正規化した文字列のこと
// （Unicode TR39 の用語）。
describe('unicodeConfusables table integrity', () => {
  // 【補足】キーが自分自身に写る無意味なエントリがなく、値のどの文字も表のキーでない
  // （＝値をさらに置換する必要がない）ことを確認する。
  it('holds no self-maps and no value containing a table key', () => {
    for (const [key, value] of CONFUSABLE_PROTOTYPES) {
      expect(value).not.toBe(key);
      for (const ch of value) {
        expect(CONFUSABLE_PROTOTYPES.has(ch)).toBe(false);
      }
    }
  });

  // 【補足】実際の畳み込み関数を通したとき、キーは表の値に、値は自分自身（不動点）になることを確認する。
  // 表と実行時ロジックが同じ結果を出すことの保証。
  it('folds every key to its value and every value to itself', () => {
    for (const [key, value] of CONFUSABLE_PROTOTYPES) {
      expect(remoteNameSkeleton(key)).toBe(value);
      expect(remoteNameSkeleton(value)).toBe(value);
    }
  });

  // 【補足】値が Unicode 正規化形式 NFC（合成済み形式）で保存されていることを確認する。
  // remoteNameSkeleton() は入口で NFC 正規化するため、NFC でない値は比較で一致しなくなる。
  it('stores every value in NFC', () => {
    for (const [, value] of CONFUSABLE_PROTOTYPES) {
      expect(value.normalize('NFC')).toBe(value);
    }
  });
});
