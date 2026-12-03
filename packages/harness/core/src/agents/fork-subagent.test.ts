/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildForkDirectivePrompt,
  deriveForkName,
  truncateDirectiveLabel,
  wrapWithParentToolSchemas,
} from './fork-subagent.js';
import { StreamingToolExecutor } from '../tool-executor/index.js';
import { ToolRegistry } from '../tools/tool-registry.js';

import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import { getReplaceDescription } from '../tools/definitions/tool-prompts/edit.js';
import { getWriteFileDescription } from '../tools/definitions/tool-prompts/write-file.js';

// 【補足】このファイルの役割: フォーク型サブエージェント（fork-subagent.ts）の補助関数のテスト。
// 「フォーク」とは、親エージェントの会話履歴を引き継いだまま別のワーカーとして 1 つの指示だけを実行させる仕組み。
// 検証対象:
//   - buildForkDirectivePrompt: 子に渡す指示メッセージ（定型ルール付き）の正確な文面
//   - wrapWithParentToolSchemas: 子のツール定義を親と同一に固定する（プロンプトキャッシュ共有のため）
//   - deriveForkName / truncateDirectiveLabel: /subtask コマンドで使う名前・ラベルの生成

// 【補足】子への指示メッセージの全文を toBe で厳密比較している。文面はモデルの振る舞い
// （再帰的にフォークしない、1 回報告して終わる等）を決める契約なので、意図しない変更をすぐ検出するため。
describe('buildForkDirectivePrompt', () => {
  it('wraps the directive with the fork worker contract', () => {
    expect(buildForkDirectivePrompt('inspect the failing tests')).toBe(
      `<fork-boilerplate>
You are a worker fork. The transcript above is the parent's history — inherited reference, not your situation. You are NOT a continuation of that agent. Execute ONE directive, then stop.

Hard rules:
- Do NOT spawn subagents with the Agent tool. The "default to forking" guidance is for the parent; you ARE the fork, execute directly.
- One shot: report once and stop. No follow-up questions, no proposed next steps, no waiting for the user.

Guidelines (your directive may override any of these):
- Stay in scope. Other forks may be handling adjacent work; if you spot something outside your directive, note it in a sentence and move on.
- Open with one line restating your task, so the parent can spot scope drift at a glance.
- Be concise — as short as the answer allows, no shorter. Plain text, no preamble, no meta-commentary.
- If you committed changes, list the paths and commit hashes in your report.
</fork-boilerplate>

Your directive: inspect the failing tests`,
    );
  });
});

// 【補足】wrapWithParentToolSchemas と ToolRegistry の schemaOverride（ツール定義の固定）の検証。
// LLM のプロンプトキャッシュは「ツール定義を含むリクエストの先頭部分」が一致しないと効かないため、
// フォークした子には親が実際に送ったツールスキーマをそのまま使わせたい。
describe('agent tool schema registry', () => {
  // 【補足】ツール説明文には 'full'（詳細版）と 'lean'（簡潔版）の 2 種類がある。どちらの場合も、
  // フォーク側の getSchema() は（別モデル名を渡しても）親スキーマをそのまま返し、
  // 子の元の ToolRegistry は変更されない（親スキーマで上書きされない）ことを確認する。
  // `{} as never` は「中身を使わないダミーの Config」を型チェックを通して渡すための書き方。
  it.each(['full', 'lean'] as const)(
    'preserves the parent %s request schema independently of child defaults',
    (bundle) => {
      const config = {} as never;
      const childSchemas = [{ name: 'Read', description: 'child tools' }];
      const child = new ToolRegistry(config, false, {
        schemaOverride: childSchemas,
      });
      const parentSchemas = [
        {
          name: 'Write',
          description: getWriteFileDescription(bundle),
          parameters: {
            type: 'object',
            properties: { content: { type: 'string' } },
          },
        },
        {
          name: 'Edit',
          description: getReplaceDescription(bundle),
          parameters: {
            type: 'object',
            properties: { old_string: { type: 'string' } },
          },
        },
      ];
      const fork = wrapWithParentToolSchemas(parentSchemas, config, child)!;

      expect(fork.getSchema('different-model')).toEqual(parentSchemas);
      expect(child.getSchema()).toEqual(childSchemas);
    },
  );

  // 【補足】「親スキーマが無い（undefined）」と「親スキーマが空配列（ツール 0 個）」を区別することの検証。
  //   - undefined: 親のスナップショットが無いので、子のレジストリをそのまま使う（フォールバック）
  //   - []: 親はツール無しで動いていたので、子もツール無しにする（子のツールで勝手に補わない）
  it('inherits an empty parent surface and only falls back when no snapshot exists', () => {
    const config = {} as never;
    const child = new ToolRegistry(config, false, {
      schemaOverride: [{ name: 'Read' }],
    });

    expect(wrapWithParentToolSchemas(undefined, config, child)).toBe(child);
    expect(wrapWithParentToolSchemas([], config, child)!.getSchema()).toEqual(
      [],
    );
    expect(child.getSchema()).toEqual([{ name: 'Read' }]);
  });

  // 【補足】schemaOverride を指定した ToolRegistry は、上書きしたスキーマ（空配列含む）をそのまま公開する。
  // さらに「スキーマだけ見せて実行はさせない」フォーク（executionDisabled: true）では、
  // StreamingToolExecutor がツールを実行せず 'Tool execution disabled' で reject することを確認する。
  // モデルがツール呼び出しを返しても実際の副作用（ファイル読み書き等）が起きないことを保証するため。
  // ctx の agentContext などは実行前に失敗する経路なので、必要最小限の値を `as never` で詰めている。
  it('advertises overridden parent schemas and rejects schema-only execution', async () => {
    const signal = new AbortController().signal;
    const toolUseContext: ToolUseContext = {
      signal,
      mcpToolIdentities: new Map(),
    };
    const block: ModelToolUseBlock = {
      type: 'tool_use',
      id: 'call-1',
      name: 'Read',
      input: { file_path: '/x' },
    };
    const ctx = {
      agentContext: {
        config: { promptId: 'prompt-1' },
        promptId: 'prompt-1',
        toolRegistry: { getModelFunctionDeclarations: () => [] },
      } as never,
      toolUseContext,
      signal,
      responseId: 'response-1',
      promptId: 'prompt-1',
    };
    const parentSchemas = [{ name: 'Read', description: '', parameters: {} }];
    const config = { getToolRegistry: () => undefined } as never;
    const registry = new ToolRegistry(config, false, {
      schemaOverride: parentSchemas,
    });

    expect(registry.getSchema()).toEqual(parentSchemas);
    expect(
      new ToolRegistry(config, false, { schemaOverride: [] }).getSchema(),
    ).toEqual([]);
    const executor = new StreamingToolExecutor();
    await expect(
      executor.execute(block, { ...ctx, executionDisabled: true }),
    ).rejects.toThrow('Tool execution disabled');
  });
});

// 【補足】指示文からフォークの短い名前（スラッグ）を作る deriveForkName の検証。
// 先頭 3 語をハイフンでつなぎ、記号を除去し、24 文字以内に収め、何も残らなければ 'subtask' にする。
describe('deriveForkName', () => {
  it('slugifies the first three words', () => {
    expect(deriveForkName('Fix the flaky login test')).toBe('fix-the-flaky');
  });

  it('truncates to 24 chars without a trailing hyphen', () => {
    const name = deriveForkName(
      'refactor authentication middleware thoroughly',
    );
    expect(name.length).toBeLessThanOrEqual(24);
    expect(name.endsWith('-')).toBe(false);
  });

  it('strips punctuation from the slug', () => {
    expect(deriveForkName('Add: caching!!! layer')).toBe('add-caching-layer');
  });

  // 【補足】中国語・日本語などの文字（\p{L}）も残ることの確認。英数字だけ残す実装だと 'subtask' に潰れてしまう。
  it('preserves non-Latin (CJK) characters instead of collapsing', () => {
    const name = deriveForkName('修复 登录 测试');
    expect(name).toBe('修复-登录-测试');
    expect(name).not.toBe('subtask');
  });

  it('falls back to "subtask" when nothing slug-able remains', () => {
    expect(deriveForkName('!!! ??? ...')).toBe('subtask');
    expect(deriveForkName('   ')).toBe('subtask');
  });
});

// 【補足】バックグラウンドタスクパネルや通知に表示するラベルを作る truncateDirectiveLabel の検証。
// 連続する空白を 1 つにまとめ、上限（既定 60 文字）を超えたら末尾を「…」にして上限内に収める。
describe('truncateDirectiveLabel', () => {
  it('collapses whitespace and returns short directives unchanged', () => {
    expect(truncateDirectiveLabel('  fix   the   test  ')).toBe('fix the test');
  });

  it('truncates long directives with an ellipsis to the bound', () => {
    const label = truncateDirectiveLabel('a'.repeat(200));
    expect(label.length).toBeLessThanOrEqual(60);
    expect(label.endsWith('…')).toBe(true);
  });

  it('honors a custom max length', () => {
    expect(truncateDirectiveLabel('abcdefghij', 5)).toBe('abcd…');
  });
});
