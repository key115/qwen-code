/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: promptAddendum.ts の buildTeammatePromptAddendum（チームメンバーとして
// 起動されたエージェントのシステムプロンプトに追記する指示文の生成）の単体テスト。
// 追記文はメンバーに「リーダーへの報告方法（send_message）」「計画承認が必要な場合の手順（exit_plan_mode）」
// 「自分のテキスト出力がリーダーへ自動転送されること」などを伝える。プロンプトの文言は LLM の振る舞いに
// 直結するため、重要なフレーズの有無と順序を文字列で固定 (pin) している。
// 呼び出し元: packages/core/src/agents/team/TeamManager.ts（メンバー起動時）。
import { describe, expect, it } from 'vitest';
import { buildTeammatePromptAddendum } from './promptAddendum.js';

describe('buildTeammatePromptAddendum', () => {
  // 【補足】検証内容: 既定（オプションなし）では send_message でリーダーに報告する指示を含み、
  // 計画モード用の exit_plan_mode の指示は含まないこと。
  it('uses ordinary teammate reporting instructions by default', () => {
    const prompt = buildTeammatePromptAddendum('worker', 'team', 'leader');

    expect(prompt).toContain('call send_message(to: "leader"');
    expect(prompt).not.toContain('call exit_plan_mode');
  });

  // 【補足】検証内容: planModeRequired のメンバーには、計画モードで開始し exit_plan_mode で計画を提出し、
  // 計画承認に send_message を使わないよう指示すること（承認フローが別経路のため）。
  it('tells plan-required teammates to submit plans through exit_plan_mode', () => {
    const prompt = buildTeammatePromptAddendum('planner', 'team', 'leader', {
      planModeRequired: true,
    });

    expect(prompt).toContain('start in plan mode');
    expect(prompt).toContain('call exit_plan_mode');
    expect(prompt).toContain('Do not use send_message for plan approval');
  });

  // 【補足】検証内容: 読み取り専用 (readOnly) のメンバーには「MARK COMPLETE（タスク完了の記録）」を
  // 「REPORT RESULTS（結果報告）」より先に指示すること。報告でターンが終わると完了記録が漏れるため、順序が重要。
  it('marks read-only tasks complete before the turn-ending report', () => {
    const prompt = buildTeammatePromptAddendum('reader', 'team', 'leader', {
      readOnly: true,
    });

    expect(prompt).toContain('MARK COMPLETE');
    expect(prompt.indexOf('MARK COMPLETE')).toBeLessThan(
      prompt.indexOf('REPORT RESULTS'),
    );
  });

  // 【補足】flatten は連続する空白・改行を 1 つの空白にまとめる関数。以降の 3 テストは、
  // 「最後のテキスト出力は自動でリーダーへ転送される」ことを各種プロンプトが正しく説明しているかを検証する
  // （Issue #9283 の修正: 自動転送を「代替手段に過ぎない」と誤解させる文言を除いた）。
  // TeamManager forwards final round text when a teammate goes idle. Round
  // text after an explicit send_message is forwarded too, so the prompts must
  // not describe automatic delivery as only a fallback (#9283). Prose
  // assertions flatten whitespace first — the addendum is line-wrapped source
  // text, and the pin is on the wording, not the wrap points.
  //
  // 日本語
  // TeamManager はチームメンバーがアイドルになったとき、ラウンドの最後のテキストを転送します。
  // 明示的な send_message の後に続くラウンドのテキストも転送するため、
  // プロンプトは自動配信を代替手段に限ると説明してはいけません（#9283）。
  // 文言の検証前に空白を正規化します。追記はソース内で複数行に折り返しており、
  // 検証したいのは文言で、折り返し位置ではないためです。
  const flatten = (prompt: string) => prompt.replace(/\s+/g, ' ');

  // 【補足】検証内容: 通常メンバー向けの文に、自動転送の説明・明示的な報告は「より早く届く」補助であること・
  // テキスト出力は他のメンバーからは見えないことが含まれ、「唯一の方法 (only way)」等の誤解を招く文言が無いこと。
  it('tells ordinary teammates their last text output is delivered automatically', () => {
    const prompt = flatten(
      buildTeammatePromptAddendum('worker', 'team', 'leader'),
    );

    expect(prompt).toContain(
      'the runtime forwards the last text you emitted to the leader automatically',
    );
    expect(prompt).toContain('end your turn with your report');
    // Explicit reporting arrives sooner; automatic forwarding fires again only
    // when non-empty round text follows it.
    //
    // 日本語
    // 明示的な報告が先に届き、その後に空でないラウンドのテキストが続いた場合にだけ、
    // 再び自動転送します。
    expect(prompt).toContain('call send_message(to: "leader"');
    expect(prompt).toContain('earlier additionally delivers it sooner');
    expect(prompt).toContain(
      'Your text output is NOT visible to peer teammates',
    );
    expect(prompt).not.toContain('NOT visible to other agents');
    expect(prompt.toLowerCase()).not.toContain('only way');
    expect(prompt).not.toContain('without an explicit report');
  });

  // 【補足】検証内容: 計画モード必須のメンバー向けの文でも、同じ自動転送の説明が含まれること。
  it('tells plan-required teammates their last text output is delivered automatically', () => {
    const prompt = flatten(
      buildTeammatePromptAddendum('planner', 'team', 'leader', {
        planModeRequired: true,
      }),
    );

    expect(prompt).toContain(
      'the runtime forwards the last text you emitted to the leader automatically',
    );
    expect(prompt).toContain('end your turn with your report');
    expect(prompt).toContain('call send_message(to: "leader"');
    expect(prompt).toContain('earlier additionally delivers it sooner');
    expect(prompt).not.toContain('without an explicit report');
  });

  // 【補足】検証内容（対照テスト）: 読み取り専用メンバー向けの文が、自動転送の説明を引き続き含むこと。
  // Control: the read-only prompt already states automatic delivery and
  // passed before the fix — pin it so the alignment reference itself
  // cannot regress unnoticed.
  //
  // 日本語
  // 比較対象の読み取り専用プロンプトは、修正前から自動配信を説明しており、テストに通っていました。
  // 文言をそろえる基準そのものに起きた回帰にも気付けるよう、
  // このテストで確認します。
  it('keeps the read-only prompt stating automatic delivery', () => {
    const prompt = flatten(
      buildTeammatePromptAddendum('reader', 'team', 'leader', {
        readOnly: true,
      }),
    );

    expect(prompt).toContain('forwards it to the leader automatically');
  });
});
