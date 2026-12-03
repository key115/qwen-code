/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { localizeAgentTypeName } from './toolFormatting.js';
import { WEB_SHELL_LANGUAGES, getTranslator } from '../../i18n.js';

// 【補足】このファイルの役割: toolFormatting.ts の localizeAgentTypeName()（サブエージェントの
// 種別 ID を画面表示用の翻訳済み名前に変換する関数）が、製品同梱の全ビルトイン種別について
// 全言語の翻訳キー `agentType.<name>` を持っていることを検証する。
// 翻訳漏れはエラーにならず黙って生の ID が表示されるだけなので、テストで検出する必要がある。

// `localizeAgentTypeName` falls back to the raw agent-type id when no
// `agentType.<name>` key exists, so a missing entry is invisible: the badge
// renders `review-agent` in kebab-case beside siblings showing "Explore" and
// "Status Line Setup", and nothing fails. That fallback is why every builtin
// needs its own pin — a type is only as localised as its key.
//
// The badge is newly VISIBLE for review agents: both surfaces elide the type
// prefix only for the DEFAULT type, so giving the review its own subagent
// type turned a never-rendered label into one shown on every row of a run.
//
// Going through `getTranslator` rather than the raw tables is deliberate: it
// is the lookup the component actually uses, including its fallback to the
// English table, so a key present only in EN cannot pass as localised here
// while rendering English to a Chinese user.
//
// 日本語
// `localizeAgentTypeName` は `agentType.<name>` キーが無いと生のエージェント種別 ID にフォールバック
// するため、キーの欠落は目に見えない。隣のバッジが "Explore" や "Status Line Setup" と表示される横で
// `review-agent` だけがケバブケース（kebab-case）のまま表示され、しかも何も失敗しない。
// このフォールバックがあるからこそ、ビルトイン種別ごとに個別の固定（pin）テストが必要になる。
// 種別がローカライズされているかどうかは、そのキーがあるかどうかで決まる。
//
// レビューエージェントではこのバッジが新たに「表示される」ようになった。どちらの画面も
// 種別の接頭辞を省略するのは DEFAULT 種別のときだけなので、レビューに専用のサブエージェント種別を
// 与えたことで、これまで一度も表示されなかったラベルが実行中の全行に出るようになった。
//
// 生の翻訳テーブルではなく `getTranslator` を経由するのは意図的。これはコンポーネントが実際に使う
// 検索処理で、英語テーブルへのフォールバックも含む。そのため英語（EN）にしか無いキーが、
// 中国語ユーザーに英語を表示しているのに「ローカライズ済み」としてここを通ってしまうことはない。
describe('localizeAgentTypeName', () => {
  // The builtin types the product ships. A new builtin added without its
  // keys renders as a raw id, which is what this list exists to catch.
  // 製品が同梱するビルトイン種別。キーを追加せずに新しいビルトインを加えると生の ID が表示されるので、
  // それを検出するためにこのリストがある。
  const BUILTIN_TYPES = [
    'general-purpose',
    'explore',
    'statusline-setup',
    'review-agent',
    'fork',
  ];

  // 【補足】it.each は配列の要素ごとに同じテストを実行する（JUnit の @ParameterizedTest に相当）。
  // %s にはその言語コードが入る。全言語 × 全ビルトイン種別について、表示名が ID そのままでなく空でもないことを確認する。
  it.each(WEB_SHELL_LANGUAGES)('localises every builtin type in %s', (lang) => {
    const t = getTranslator(lang);
    for (const type of BUILTIN_TYPES) {
      const rendered = localizeAgentTypeName(type, t);
      // Equal to the id means the key is missing from `agentType.*` and the
      // badge would render the raw kebab-case string.
      // ID と等しいなら `agentType.*` にキーが無く、バッジには生のケバブケース文字列が表示されてしまう。
      // 【補足】言語と種別を文字列に含めて比較しているのは、失敗時にどの言語のどの種別が欠けているかを
      // メッセージから直接読めるようにするため。
      expect(`${lang}:${type} -> ${rendered}`).not.toBe(
        `${lang}:${type} -> ${type}`,
      );
      expect(rendered.trim().length).toBeGreaterThan(0);
    }
  });

  it('gives each locale its own string, not the English one twice', () => {
    // `getTranslator` falls back to EN for a missing key, so "not the raw id"
    // alone would pass on a zh table that never got the entry. The zh label
    // must differ from the en one for a type whose name is translated.
    // `getTranslator` はキーが無いと英語にフォールバックするので、「生の ID ではない」ことだけを見ると、
    // 中国語（zh）テーブルにエントリが無くても通ってしまう。名前が翻訳される種別については、
    // zh のラベルが en のラベルと異なることを確認する。
    const en = getTranslator('en');
    const zh = getTranslator('zh-CN');
    expect(localizeAgentTypeName('review-agent', zh)).not.toBe(
      localizeAgentTypeName('review-agent', en),
    );
  });

  it('falls back to the raw id for an unknown type', () => {
    // The documented behaviour the pins above exist to keep from becoming the
    // silent default for a shipped type.
    // ドキュメント化された挙動（未知の種別は生の ID を返す）。上の固定テストは、これが製品同梱の種別で
    // 黙ってデフォルトの挙動になってしまうのを防ぐためにある。
    expect(localizeAgentTypeName('not-a-builtin', getTranslator('en'))).toBe(
      'not-a-builtin',
    );
  });
});
