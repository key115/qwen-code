/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { composeRewakeNotification } from './hookEventHandler.js';

// 【補足】このファイルの役割:
// - hookEventHandler.ts の composeRewakeNotification() を検証する。
//   asyncRewake フック（バックグラウンドで動き、終了コード 2 で「モデルを起こして対応させる」フック）の
//   結果を、次のモデル入力に差し込む通知文字列に変換する関数。
// - 出力形式: <task-notification><summary>要約</summary></task-notification> と
//   <system-reminder>接頭辞 本文</system-reminder> の 2 ブロック。
// - 確認している観点:
//   1. 既定の接頭辞（prefix）・要約（summary）と、rewakeMessage / rewakeSummary による上書き
//   2. summary の空白の畳み込みと 300 文字への切り詰め（順序: 畳み込み→切り詰め）
//   3. summary は XML エスケープするが、prefix/message はエスケープしない
//   summary は UI 表示にも使われ、XML タグ構造を壊されると通知の解釈が狂うため、エスケープが重要。

describe('composeRewakeNotification', () => {
  const baseArgs = {
    hookName: 'security-scan',
    message: 'found 1 finding',
  };

  // 【補足】上書き指定が無いとき、フック名を含む既定の接頭辞と 'Stop hook feedback' という要約が使われる。
  it('uses default prefix and summary when no overrides', () => {
    const { value, summary, prefix } = composeRewakeNotification(baseArgs);
    expect(prefix).toBe('Stop hook blocking error from command "security-scan":');
    expect(summary).toBe('Stop hook feedback');
    expect(value).toContain('<task-notification>');
    expect(value).toContain('<summary>Stop hook feedback</summary>');
    expect(value).toContain('</task-notification>');
    expect(value).toContain(
      '<system-reminder>Stop hook blocking error from command "security-scan": found 1 finding</system-reminder>',
    );
  });

  it('respects rewakeMessage override (prefix only)', () => {
    const { value, prefix } = composeRewakeNotification({
      ...baseArgs,
      rewakeMessage: '[krypton-security] background review:',
    });
    expect(prefix).toBe('[krypton-security] background review:');
    expect(value).toContain(
      '<system-reminder>[krypton-security] background review: found 1 finding</system-reminder>',
    );
    // Default summary still applied.
    // 既定の要約はそのまま使われる。
    expect(value).toContain('<summary>Stop hook feedback</summary>');
  });

  it('respects rewakeSummary override (summary only)', () => {
    const { value, summary } = composeRewakeNotification({
      ...baseArgs,
      rewakeSummary: 'Commit security review found issues',
    });
    expect(summary).toBe('Commit security review found issues');
    expect(value).toContain(
      '<summary>Commit security review found issues</summary>',
    );
    // Default prefix still applied.
    // 既定の接頭辞はそのまま使われる。
    expect(value).toContain(
      'Stop hook blocking error from command "security-scan":',
    );
  });

  it('respects both overrides simultaneously', () => {
    const { value, prefix, summary } = composeRewakeNotification({
      ...baseArgs,
      rewakeMessage: 'CUSTOM PREFIX:',
      rewakeSummary: 'CUSTOM SUMMARY',
    });
    expect(prefix).toBe('CUSTOM PREFIX:');
    expect(summary).toBe('CUSTOM SUMMARY');
    expect(value).toContain('<summary>CUSTOM SUMMARY</summary>');
    expect(value).toContain(
      '<system-reminder>CUSTOM PREFIX: found 1 finding</system-reminder>',
    );
  });

  // 【補足】改行・タブ・連続空白を 1 つの空白にまとめ、前後の空白も除去する（1 行の要約として表示するため）。
  it('collapses internal whitespace in rewakeSummary', () => {
    const { summary, value } = composeRewakeNotification({
      ...baseArgs,
      rewakeSummary: '  multi\n  line\tsummary   with    spaces  ',
    });
    expect(summary).toBe('multi line summary with spaces');
    expect(value).toContain('<summary>multi line summary with spaces</summary>');
  });

  it('truncates rewakeSummary to 300 characters after collapse', () => {
    const long = 'a'.repeat(500);
    const { summary } = composeRewakeNotification({
      ...baseArgs,
      rewakeSummary: long,
    });
    expect(summary).toHaveLength(300);
    expect(summary).toBe('a'.repeat(300));
  });

  it('truncates after collapse, not before', () => {
    // 200 spaces + 200 'a' → after collapse is "a a a..." sized close to 200,
    // well under 300; this verifies collapse runs before slice.
    //
    // 日本語
    // 空白 200 個 + 文字列 → 畳み込み後は 300 文字を大きく下回る。これにより「切り詰めより先に畳み込みが
    // 実行される」ことを確かめる。
    // 【注意: 実装との差異】コメントは「200 個の 'a'」と書いているが、実際の入力は空白 200 個 + 'tail'。
    // 意図（先に畳み込むので先頭空白が消え 'tail' だけ残る）は同じ。
    const input = ' '.repeat(200) + 'tail';
    const { summary } = composeRewakeNotification({
      ...baseArgs,
      rewakeSummary: input,
    });
    expect(summary).toBe('tail');
  });

  it('escapes XML-significant characters in rewakeSummary', () => {
    const { value } = composeRewakeNotification({
      ...baseArgs,
      rewakeSummary: 'before <script>alert("x")</script> & after',
    });
    expect(value).toContain(
      '<summary>before &lt;script&gt;alert("x")&lt;/script&gt; &amp; after</summary>',
    );
    // Make sure raw `<` `>` `&` did not leak into the summary block.
    // エスケープされていない生の `<` `>` `&` が summary ブロックに漏れていないことを確認する。
    expect(value).not.toContain('<summary>before <script>');
  });

  it('does NOT escape XML chars in rewakeMessage / message (model-facing free text)', () => {
    const { value } = composeRewakeNotification({
      ...baseArgs,
      rewakeMessage: 'CUSTOM <prefix>:',
      message: 'detail with <tag>',
    });
    // Prefix and message land inside <system-reminder>, not <summary>; the
    // model is fine with raw angle brackets there.
    //
    // 日本語
    // 接頭辞と本文は <summary> ではなく <system-reminder> の中に入る。そこはモデル向けの自由文なので、
    // 生の山括弧があってもモデルは問題なく読める。
    expect(value).toContain(
      '<system-reminder>CUSTOM <prefix>: detail with <tag></system-reminder>',
    );
  });
});
