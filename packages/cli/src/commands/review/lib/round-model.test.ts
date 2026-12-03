/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: round-model.ts のユニットテスト。
//   - roundModelIdFrom: 環境変数 QWEN_CODE_MODEL_IDENTITY（プロバイダー情報付き ID）と QWEN_CODE_MODEL（単体のモデル ID）から、
//     レビューラウンドのモデル識別子を取り出す優先順位と、空・空白の扱い
//   - certifierMatchesRound: 前回ラウンドのマーカーに記録された確認元モデルと、今回のモデルの完全一致判定
// どちらも「同じモデルがレビュー済みの範囲は再レビューを省略できる」という増分レビューの安全性に直結する。
// 本体の利用元: fetch-pr.ts、submit.ts、compose-review.ts、pr-context.ts、capture-local.ts。
import { describe, it, expect } from 'vitest';
import { certifierMatchesRound, roundModelIdFrom } from './round-model.js';

// 【補足】roundModelIdFrom は env オブジェクト（NodeJS.ProcessEnv）を引数に取る純粋関数なので、
// process.env を書き換えずにリテラルを渡して検証できる。
describe('roundModelIdFrom', () => {
  it('prefers the provider-qualified identity over the bare model id', () => {
    // Two provider configurations can expose one model NAME; only the
    // qualified form separates them, and the same-model gate that decides
    // whether to skip already-reviewed hunks is what reads this.
    // 二つのプロバイダー設定が同じモデル名を公開することがある。
    // 両者を区別できるのはプロバイダー情報付きの識別子だけで、レビュー済みのハンクを省略してよいかを決める同一モデルの検査でそれを使う。
    expect(
      roundModelIdFrom({
        QWEN_CODE_MODEL: 'qwen3-coder-plus',
        QWEN_CODE_MODEL_IDENTITY: 'qwen3-coder-plus@1a2b3c4d',
      }),
    ).toBe('qwen3-coder-plus@1a2b3c4d');
  });

  it('falls back to the bare id when the runtime publishes no identity', () => {
    expect(roundModelIdFrom({ QWEN_CODE_MODEL: 'qwen3-coder-plus' })).toBe(
      'qwen3-coder-plus',
    );
  });

  it('falls back to the bare id when the identity slot is BLANK, not just absent', () => {
    // The blank is not hypothetical: `getShellContextEnvVars` writes `''`
    // rather than omitting the key, because an omitted key is not a withheld
    // value — the spawn-site `{...process.env, ...}` spread would leak the
    // parent's stale one. `??` falls back on absent and not on empty, so it
    // turned every such round into "no identity at all": nobody certified,
    // and the next round re-reviewed the full diff, permanently.
    // 空文字列は実際に使われる。
    // `getShellContextEnvVars` は、親プロセスの古い値が子の起動時の `{...process.env, ...}` を通じて伝わらないよう、キーを省略せず `''` を書く。
    // `??` は未設定にはフォールバックするが空文字列にはしないため、「このラウンドには識別情報が全くない」となっていた。
    // その結果、誰も対象範囲を確認したと認められず、以後も差分全体を毎回レビューしていた。
    expect(
      roundModelIdFrom({
        QWEN_CODE_MODEL: 'qwen3-coder-plus',
        QWEN_CODE_MODEL_IDENTITY: '',
      }),
    ).toBe('qwen3-coder-plus');
    expect(
      roundModelIdFrom({
        QWEN_CODE_MODEL: 'qwen3-coder-plus',
        QWEN_CODE_MODEL_IDENTITY: '   ',
      }),
    ).toBe('qwen3-coder-plus');
  });

  it('is empty only when NEITHER slot names anything', () => {
    // Empty means "unknown", which the composer reads as a MISMATCH rather
    // than as agreement — the anchor is withheld and the next round reviews
    // in full. A whitespace-only slot must reach that same state, not stamp a
    // blank identity that compares equal to another blank one.
    // 空は「不明」で、本文作成側は一致ではなく不一致と見なす。
    // 確認済み範囲の基準を採用せず、次のラウンドでは全面レビューを行う。
    // 空白だけの値も同じ状態にし、別の空白値と一致する識別子を記録しない。
    expect(roundModelIdFrom({})).toBe('');
    expect(roundModelIdFrom({ QWEN_CODE_MODEL: '   ' })).toBe('');
    expect(
      roundModelIdFrom({ QWEN_CODE_MODEL: '  ', QWEN_CODE_MODEL_IDENTITY: '' }),
    ).toBe('');
  });
});

// 【補足】certifierMatchesRound は「一致なら省略可、不明・不一致なら全面レビュー」という安全側の判定。
// 拒否ケース（false）だけでなく、許可ケース（true）も必ず検証している点に注意（ミューテーションテスト対策）。
describe('certifierMatchesRound', () => {
  it('holds only on whole-string equality', () => {
    expect(certifierMatchesRound('m@1a2b3c4d', 'm@1a2b3c4d')).toBe(true);
    // The prefix relation the digest exists to break, both directions: a bare
    // id must not match its own qualified form, or the qualifier buys nothing.
    // ダイジェストを付ける目的である、接頭辞だけの一致を双方向で除く。
    // 修飾のない ID とそれ自身のプロバイダー情報付き ID が一致すれば、情報を加えた意味がなくなる。
    expect(certifierMatchesRound('m', 'm@1a2b3c4d')).toBe(false);
    expect(certifierMatchesRound('m@1a2b3c4d', 'm')).toBe(false);
    // Same model NAME, different provider — the case the digest is for.
    // 同じモデル名を異なるプロバイダーで使う場合。
    // ダイジェストが区別すべきケース。
    expect(certifierMatchesRound('m@9f8e7d6c', 'm@1a2b3c4d')).toBe(false);
  });

  it('treats every unknown as a mismatch, including two unknowns', () => {
    // A marker written before the field, a runtime that published nothing,
    // and a whitespace-only value all mean "nobody can say who reviewed this
    // range". The fallback for not knowing is the full review, never a skip —
    // so two blanks must not compare equal to each other.
    // このフィールドがなかった時代のマーカー、識別情報を提供しなかったランタイム、空白だけの値はすべて「誰がこの範囲をレビューしたか分からない」ことを示す。
    // 不明なら省略せず全面レビューに戻すため、二つの空値も等しいと見なさない。
    expect(certifierMatchesRound(undefined, 'm@1a2b3c4d')).toBe(false);
    expect(certifierMatchesRound('m@1a2b3c4d', '')).toBe(false);
    expect(certifierMatchesRound(undefined, '')).toBe(false);
    expect(certifierMatchesRound('   ', 'm@1a2b3c4d')).toBe(false);
    expect(certifierMatchesRound('   ', '   ')).toBe(false);
  });

  it('ENGAGES on two bare ids — the qualifier is optional, not required', () => {
    // Every other case here is a refusal, so a `return false` mutant would
    // survive them all. A runtime that publishes no identity certifies with
    // its bare model id, and the next round under the same one must be able
    // to use that anchor — otherwise the gate does not narrow the feature, it
    // deletes it for anyone whose provider config resolves to nothing.
    // 他のケースはすべて拒否なので、実装を `return false` に置き換えてもそれらは通ってしまう。
    // プロバイダー情報がないランタイムは単体のモデル ID で確認済みと記録し、次のラウンドで同じ ID を使えばその基準を利用できる必要がある。
    // そうでなければプロバイダー設定を特定できない人全員がこの機能を使えなくなる。
    expect(certifierMatchesRound('qwen3-coder-plus', 'qwen3-coder-plus')).toBe(
      true,
    );
  });

  it('ignores surrounding whitespace on the certifier', () => {
    // It comes off a parsed marker, where a stray space is a formatting
    // artefact rather than a different identity.
    // 解析済みのマーカーから取得する値。
    // 余分な前後空白は書式上の違いであって、モデルの識別情報の違いではない。
    expect(certifierMatchesRound(' m@1a2b3c4d ', 'm@1a2b3c4d')).toBe(true);
  });
});
