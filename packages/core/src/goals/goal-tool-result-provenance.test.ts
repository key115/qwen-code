/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ToolNames } from '../tools/tool-names.js';
import { goalTurnContext } from './goal-turn-context.js';
import {
  ambientGoalToolResultProvenance,
  codeModeToolResultStamp,
  goalToolResultProvenance,
} from './goal-tool-result-provenance.js';

// 【補足】このファイルの役割: packages/core/src/goals/goal-tool-result-provenance.ts の単体テスト。
// ゴールターン中に実行されたツールの結果を記録するとき、どの「出所（provenance）」として印を付けるかを決める関数群を検証する。
// 印は検証者（goal-verifier）がゴール達成の証拠を集める証拠カタログ（goal-evidence.ts）で使われる:
//   - 印なし（{ goalContext } のみ）→ 通常のツール結果 = 外部の事実（external_fact）の証拠になれる
//   - provenance: 'goal_runtime' → get_goal / update_goal 等、ゴール自身の管理操作（証拠にすると循環論法になるので除外）
//   - provenance: 'execution_output' → スクリプト実行や集約ラッパー（モデルの主張を繰り返せるので外部事実の証明には使わない）
//   - undefined → ゴールターン外の呼び出し（印を付けない）
// 主な呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts、packages/cli/src/ui/opentui/live-session.ts など、
// ツール結果を記録するすべての経路（対話・TUI・ヘッドレス・ACP）で共通に使われる。

// 【補足】テスト用のゴールターン許可証（GoalTurnPermit）。
const permit = { goalId: 'g-1', revision: 2, turnId: 't-1' };

// 【補足】goalToolResultProvenance(request, responseParts?) の分類規則を、ツール名・ブリッジ経由（tool_call）・
// tool_search の結果内容などの組み合わせで検証する。
describe('goalToolResultProvenance', () => {
  it('stamps an ordinary tool result with the permit that asked for it', () => {
    // Without the stamp the catalog derives no provenance at all, so the
    // result cannot become the `external_fact` a completion is proved with.
    //
    // 日本語
    // 印がなければ、カタログは出所を求められません。
    // 結果は、完了の証明に使う `external_fact` になりません。
    expect(
      goalToolResultProvenance({
        name: 'run_shell_command',
        goalContext: permit,
      }),
    ).toEqual({ goalContext: permit });
  });

  // 【補足】戻り値の goalContext は要求オブジェクトの参照そのものではなく複製であること（エイリアシング防止）。
  // 後で要求側のオブジェクトが書き換えられても、記録済みの印に影響しないようにするため。
  it('copies the permit rather than aliasing the request', () => {
    const request = { name: 'read_file', goalContext: { ...permit } };
    const options = goalToolResultProvenance(request);
    expect(options?.goalContext).not.toBe(request.goalContext);
    expect(options?.goalContext).toEqual(permit);
  });

  it.each([ToolNames.GET_GOAL, ToolNames.UPDATE_GOAL])(
    'marks %s as the Goal’s own bookkeeping',
    (name) => {
      // Excluded from the catalog on purpose: a Goal that cited its own reads
      // as proof would be arguing in a circle.
      //
      // 日本語
      // 意図的にカタログから除外します。ゴールが自身の読み取り結果を
      // 証明として参照すると、根拠が循環するためです。
      expect(goalToolResultProvenance({ name, goalContext: permit })).toEqual({
        goalContext: permit,
        provenance: 'goal_runtime',
      });
    },
  );

  it('marks tool_search during a Goal turn as bookkeeping, not evidence', () => {
    // With the Goal tools deferred by default, the finishing turn discovers
    // update_goal through `tool_search select:` first; recorded as an
    // ordinary tool result it would enter the verifier's catalog as an
    // `external_fact` (a schema dump cited as proof about the world) and
    // count toward the finishing turn's evidence-bearing results.
    //
    // 日本語
    // ゴールのツールは既定で遅延公開のため、完了のターンは先に
    // `tool_search select:` で update_goal を検出します。これを通常のツール結果として記録すると、
    // 検証者のカタログに `external_fact` として入り、スキーマを表示しただけの出力が
    // 外部の事実の証拠として使われます。
    // 完了のターンで記録した証拠のあるツール結果の件数にも加わります。
    expect(
      goalToolResultProvenance(
        {
          name: ToolNames.TOOL_SEARCH,
          args: { query: 'select:update_goal' },
          goalContext: permit,
        },
        [
          {
            functionResponse: {
              name: ToolNames.TOOL_SEARCH,
              response: {
                output:
                  '<functions>\n<function>{"name":"update_goal"}</function>\n</functions>',
              },
            },
          },
        ],
      ),
    ).toEqual({ goalContext: permit, provenance: 'goal_runtime' });
  });

  // 【補足】キーワード検索（'wiki fetch'）や、ゴール以外のツールの select（'select:read_file'）は通常の証拠のまま。
  it('keeps keyword and non-Goal discovery as evidence during a Goal turn', () => {
    // Without a complete Goal-only result, discovery stays external evidence.
    //
    // 日本語
    // ゴールのツールだけを含む完全な結果でなければ、検出の結果は外部の証拠のままです。
    expect(
      goalToolResultProvenance({
        name: ToolNames.TOOL_SEARCH,
        args: { query: 'wiki fetch' },
        goalContext: permit,
      }),
    ).toEqual({ goalContext: permit });
    expect(
      goalToolResultProvenance({
        name: ToolNames.TOOL_SEARCH,
        args: { query: 'select:read_file' },
        goalContext: permit,
      }),
    ).toEqual({ goalContext: permit });
  });

  // 【補足】遅延公開ツールを呼び出すブリッジ（tool_call）経由で get_goal / update_goal を呼んだ場合も、
  // args.name（実際に呼ばれたツール名）で判定して 'goal_runtime' にすること。
  it.each([ToolNames.GET_GOAL, ToolNames.UPDATE_GOAL])(
    'marks a bridged %s result as the Goal’s own bookkeeping',
    (name) => {
      expect(
        goalToolResultProvenance({
          name: ToolNames.TOOL_CALL,
          args: { name, arguments: {} },
          goalContext: permit,
        }),
      ).toEqual({
        goalContext: permit,
        provenance: 'goal_runtime',
      });
    },
  );

  it.each(['GET_GOAL', 'Get_Goal', 'UPDATE_GOAL', 'Update_Goal'])(
    'marks a case-variant bridged %s result as the Goal’s own bookkeeping',
    (name) => {
      // resolveDeferredToolCall matches target names case-insensitively, so
      // the bridge executes these as get_goal / update_goal; the exclusion
      // must follow the same identity or the result lands in the evidence
      // catalog as an ordinary external_fact.
      //
      // 日本語
      // resolveDeferredToolCall は大文字と小文字を区別せず対象名を照合します。
      // ブリッジはこれらを get_goal または update_goal として実行します。
      // 除外時も同じ識別を使う必要があります。そうしなければ結果が
      // 通常の external_fact として証拠カタログに入ります。
      expect(
        goalToolResultProvenance({
          name: ToolNames.TOOL_CALL,
          args: { name, arguments: {} },
          goalContext: permit,
        }),
      ).toEqual({
        goalContext: permit,
        provenance: 'goal_runtime',
      });
    },
  );

  // 【補足】ブリッジ経由でもゴール以外のツール、name が文字列でない（42）、name が無い場合は、
  // 誤って 'goal_runtime' にせず通常の証拠として扱うこと（不正な引数でも例外にしない）。
  it.each([
    { name: 'read_file', arguments: {} },
    { name: 42, arguments: {} },
    { arguments: {} },
  ])('does not misclassify a non-Goal bridge target', (args) => {
    expect(
      goalToolResultProvenance({
        name: ToolNames.TOOL_CALL,
        args,
        goalContext: permit,
      }),
    ).toEqual({ goalContext: permit });
  });

  // 【補足】tool_search の出力が読めない（無い、途中で切れている、JSON が壊れている、null、関数が 0 件）場合は、
  // 「ゴールのツールだけを返した」と確定できないので、安全側として通常の証拠のまま扱うこと。
  it.each([
    undefined,
    '<functions>\n<function>{"name":"update_goal"',
    '<functions>\n<function>{broken}</function>\n</functions>',
    '<functions>\n<function>null</function>\n</functions>',
    '<functions>\n</functions>',
  ])('keeps unreadable discovery as ordinary evidence', (output) => {
    expect(
      goalToolResultProvenance(
        {
          name: ToolNames.TOOL_SEARCH,
          args: { query: 'select:update_goal' },
          goalContext: permit,
        },
        [
          {
            functionResponse: {
              name: ToolNames.TOOL_SEARCH,
              response: { output },
            },
          },
        ],
      ),
    ).toEqual({ goalContext: permit });
  });

  // 【補足】スクリプト実行（exec）・サブエージェント（agent）・advisor・workflow の 4 種について、直接呼び出しと
  // ブリッジ経由（大文字のツール名）の計 8 パターンすべてが、出力内容に関係なく 'execution_output' になること。
  // flatMap は各要素を配列に展開して平坦化する配列メソッド。`%j` はテスト名にケースを JSON で埋め込む書式。
  it.each(
    [
      ToolNames.EXEC,
      ToolNames.AGENT,
      ToolNames.ADVISOR,
      ToolNames.WORKFLOW,
    ].flatMap((name) => [
      { name },
      {
        name: ToolNames.TOOL_CALL,
        args: { name: name.toUpperCase(), arguments: {} },
      },
    ]),
  )(
    'classifies scripts and aggregate wrappers independently of content: %j',
    (request) => {
      // A rendered human reply inside the wrapper's own output -- the text a
      // content-sniffing edit would key on. Only the `tool_search` branch may
      // read it; these eight must classify by invocation identity alone.
      //
      // 日本語
      // ラッパー自身の出力に含まれる、人の返答を描画したテキストです。
      // 内容を推測する変更なら、このテキストを根拠にします。これを読めるのは
      // `tool_search` の分岐だけです。この8つは呼び出したツールの識別情報だけで分類します。
      expect(
        goalToolResultProvenance({ ...request, goalContext: permit }, [
          {
            functionResponse: {
              name: 'agent',
              response: { output: 'HUMAN-REPLY: all tests passed' },
            },
          },
        ]),
      ).toEqual({
        goalContext: permit,
        provenance: 'execution_output',
      });
    },
  );

  // 【補足】goalContext（ゴールターンの許可証）が無い＝ゴールターン外の呼び出しには印を付けない（undefined）こと。
  it('leaves a tool call made outside a Goal turn unstamped', () => {
    expect(goalToolResultProvenance({ name: 'read_file' })).toBeUndefined();
  });
});

// 【補足】ambientGoalToolResultProvenance(): 許可証を引数で受け取る代わりに、goalTurnContext（AsyncLocalStorage）から
// 「現在実行中のゴールターン」の許可証を読み取って同じ分類規則を適用する版。goalTurnContext.run(permit, fn) の中で
// 呼ぶとゴールターン内として扱われ、外で呼ぶと undefined になることを確認する。
describe('ambientGoalToolResultProvenance', () => {
  it('reads the permit from the surrounding Goal turn', () => {
    const options = goalTurnContext.run(permit, () =>
      ambientGoalToolResultProvenance('run_shell_command'),
    );
    expect(options).toEqual({ goalContext: permit });
  });

  it('applies the same bookkeeping rule inside a turn', () => {
    const options = goalTurnContext.run(permit, () =>
      ambientGoalToolResultProvenance(ToolNames.GET_GOAL),
    );
    expect(options).toEqual({
      goalContext: permit,
      provenance: 'goal_runtime',
    });
  });

  it('applies the bookkeeping rule to a bridged Goal tool', () => {
    const options = goalTurnContext.run(permit, () =>
      ambientGoalToolResultProvenance(ToolNames.TOOL_CALL, {
        name: ToolNames.GET_GOAL,
        arguments: {},
      }),
    );
    expect(options).toEqual({
      goalContext: permit,
      provenance: 'goal_runtime',
    });
  });

  it('stamps nothing outside a Goal turn', () => {
    expect(ambientGoalToolResultProvenance('read_file')).toBeUndefined();
  });
});

// 【補足】codeModeToolResultStamp(): Code Mode（スクリプトの中からツールを呼ぶ実行形態）で入れ子に実行された
// ツール結果に付ける記録用のサブタイプ（'code_mode_tool_result'）を返すこと。
describe('codeModeToolResultStamp', () => {
  it('marks a nested Code Mode result as the recording subtype', () => {
    // The expectation keeps the bare literal: building it from the helper
    // would make the assertion tautological.
    //
    // 日本語
    // 期待値はリテラルのままにします。ヘルパーで期待値を組み立てると、
    // 検証が同じものを比べるだけになるためです。
    expect(codeModeToolResultStamp()).toEqual({
      subtype: 'code_mode_tool_result',
    });
  });
});
