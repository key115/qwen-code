/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedToolStage } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-stage-record.js';
import type { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { expandHostedExtensionCommand } from './hosted-extension-command.js';

// 【補足】このファイルの役割: hosted-extension-command.ts の expandHostedExtensionCommand を検証する。
// 拡張機能のスラッシュコマンドのテンプレート（`{{args}}` / `$ARGUMENTS` / `${extensionPath}` /
// `!{Shell}` / `@{ファイル}`）を Managed Session 上で展開する処理で、主な検証観点は次の 3 つ。
// 1. ユーザー引数をテンプレートとして再解釈しない（`$&` 等の置換パターンも文字どおりに残す）
// 2. Shell に埋め込む引数をクォートしてシェルインジェクションを防ぐ
// 3. 各ステップを tool_stage レコードに記録し、再展開時に二重実行しない（durable / 再開可能）
// 呼び出し元は hosted-workspace-tool-turn.ts と hosted-runtime-recovery.ts。

// 【補足】テスト用の依存一式を組み立てるフィクスチャ。prompt はコマンドのテンプレート文字列。
// - bytes / publish / read: Session のリソースストアをメモリ上の Map で模擬（digest は実際に SHA-256 を計算）
// - records / commitExtensionRecord: tool_stage レコードの権威ストアを模擬。コミットごとに revision を +1
// - control（broker.extensionCommand）: ランタイムでのツール実行。常に 'RESULT' を返して成功する
// - decide: 権限判定。常に許可し、呼び出し引数を記録して検証に使う
// - options.args: シェルインジェクションを狙った文字列。実行されてはいけない例として使う
// as unknown as で型を強制しているのは、テストに必要なメンバーだけを持つ部分的なモックのため。

function fixture(prompt: string) {
  const bytes = new Map<string, Buffer>();
  const records = new Map<
    string,
    {
      record: ManagedToolStage;
      revision: number;
      recordRef: ManagedSessionDurableRef;
      operationId: string;
    }
  >();
  const publish = async (kind: string, content: Buffer) => {
    const digest = createHash('sha256').update(content).digest('hex');
    const resourceId = `resource-${bytes.size}`;
    bytes.set(resourceId, content);
    return {
      kind,
      resourceId,
      schemaVersion: 1,
      byteLength: content.length,
      digest,
    };
  };
  const session = {
    resources: {
      publish,
      read: async (ref: ManagedSessionDurableRef) => bytes.get(ref.resourceId)!,
    },
    authority: {
      sessionHeader: {
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: 'session',
        },
      },
      extensionRecord: (_domain: string, id: string) => records.get(id),
      commitExtensionRecord: async (
        _command: unknown,
        request: { record: ManagedToolStage },
      ) => {
        const previous = records.get(request.record.toolStageId);
        const recordRef = await publish(
          'managed-tool_stage',
          Buffer.from(JSON.stringify(request.record)),
        );
        records.set(request.record.toolStageId, {
          record: request.record,
          recordRef,
          revision: (previous?.revision ?? 0) + 1,
          operationId: request.record.toolStageId,
        });
      },
      issueOperationGrant: vi.fn((request: Record<string, unknown>) => request),
    },
  } as unknown as ManagedSession;
  const control = vi.fn(async () => ({
    state: 'settled',
    result: { executionStatus: 'success', responseParts: [{ text: 'RESULT' }] },
  }));
  const broker = {
    runtimeSessionId: 'owner',
    runtime: {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    },
    extensionCommand: control,
  } as unknown as HostedWorkspaceBroker;
  const decide = vi.fn(
    async (
      _id: string,
      toolName: 'read_file' | 'shell',
      input: Record<string, unknown>,
    ) => ({
      allowed: true,
      toolName,
      input,
      approvalMode: 'default' as const,
      preHookOccurrence: null,
      permissionHookOccurrence: null,
      actionRequestId: null,
    }),
  );
  const completed = vi.fn(async () => undefined);
  const options = {
    session,
    broker,
    promptId: 'prompt',
    callId: 'call',
    revision: 1,
    command: {
      name: 'sample:run',
      description: 'Run sample',
      prompt,
      extensionId: 'sample',
      modelInvocable: true,
    },
    args: 'hello; $(touch /tmp/never)',
    signal: new AbortController().signal,
    definitionDigest: () => 'a'.repeat(64),
    decide,
    completed,
  };
  return { options, records, control, decide, completed };
}

describe('Hosted durable command expansion', () => {
  // 【補足】JavaScript の String.prototype.replace では置換文字列中の `$$` `$&` `` $` `` `$'` が
  // 特殊パターンとして解釈される。引数にこれらを含めても文字どおり展開されること、
  // またプレースホルダー風の文字列を引数に渡しても再展開されないことを確認する。
  // 埋め込みが無いテンプレートなので、権限判定（decide）もランタイム実行（control）も起きない。
  it.each([
    'ordinary input',
    '$$',
    '$&',
    '$`',
    "$'",
    '$ARGUMENTS ${extensionPath} {{args}}',
  ])(
    'keeps argument text literal when expanding %s in a hosted prompt',
    async (args) => {
      const context = fixture(
        'From ${extensionPath}: {{args}} and $ARGUMENTS.',
      );
      context.options.args = args;
      const prompt = await expandHostedExtensionCommand(context.options);
      expect(prompt).toContain(`From extension://sample: ${args} and ${args}.`);
      expect(context.decide).not.toHaveBeenCalled();
      expect(context.control).not.toHaveBeenCalled();
    },
  );

  // 【補足】`@{...}` のファイルパスに引数を埋め込んだ場合も、引数中の `$&` や `${extensionPath}` は
  // 置換されずに残ること。テンプレート側の `${extensionPath}` だけが extension://sample に変わり、
  // read_file として 1 回だけ権限判定・実行されることを確認する。
  it('keeps argument text literal when expanding a hosted file path', async () => {
    const context = fixture('@{${extensionPath}/ctx-{{args}}.md}');
    context.options.args = '$& ${extensionPath}';
    const input = {
      file_path: 'extension://sample/ctx-$& ${extensionPath}.md',
    };

    expect(await expandHostedExtensionCommand(context.options)).toContain(
      '\nRESULT\n',
    );
    expect(context.decide).toHaveBeenCalledTimes(1);
    expect(context.decide).toHaveBeenCalledWith(
      expect.any(String),
      'read_file',
      input,
    );
    expect(context.control).toHaveBeenCalledTimes(1);
    expect(context.control).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'execute',
        toolName: 'read_file',
        input,
      }),
    );
  });

  // 【補足】埋め込みの無いテンプレートでは、危険な文字列を含む引数もただのテキストとして
  // 埋め込まれるだけで、ランタイム側の処理は一切起動しないことを確認する。
  it('expands pure prompt arguments without starting Runtime work', async () => {
    const context = fixture('Review {{args}}');
    const prompt = await expandHostedExtensionCommand(context.options);
    expect(prompt).toContain('Review hello; $(touch /tmp/never)');
    expect(context.decide).not.toHaveBeenCalled();
    expect(context.control).not.toHaveBeenCalled();
  });

  // 【補足】`!{...}` 内のクォート外の引数がシングルクォートで包まれ、`$(...)` が実行されないこと。
  // さらに 1 回目の展開で tool_stage レコードが settled（完了）状態・権限記録ありで保存され、
  // 2 回目の展開ではその記録済み結果を再利用し、control / decide が再度呼ばれないことを確認する
  // （再開時の二重実行防止）。
  it('escapes arguments inside Shell and reuses the committed result', async () => {
    const context = fixture('Before !{printf %s {{args}}} after');
    expect(await expandHostedExtensionCommand(context.options)).toContain(
      'Before RESULT after',
    );
    expect(context.decide.mock.calls[0]?.[2]).toMatchObject({
      command: "printf %s 'hello; $(touch /tmp/never)'",
    });
    const stage = [...context.records.values()][0]!.record;
    expect(stage.run.state).toBe('settled');
    expect(stage.permissionRef).not.toBeNull();
    expect(await expandHostedExtensionCommand(context.options)).toContain(
      'Before RESULT after',
    );
    expect(context.control).toHaveBeenCalledTimes(1);
    expect(context.decide).toHaveBeenCalledTimes(1);
  });

  // 【補足】Shell テンプレート中の `${extensionPath}` は環境変数 `${QWEN_EXTENSION_ROOT}` に変わるが、
  // 引数として渡された `${extensionPath} $ARGUMENTS` は書き換えずにクォートされることを確認する。
  // プレースホルダーの位置（クォート外 / シングルクォート内 / ダブルクォート内）ごとに
  // エスケープ方法が異なる（ダブルクォート内では `$` をバックスラッシュでエスケープ）。
  it.each([
    { placeholder: '{{args}}', expected: "'${extensionPath} $ARGUMENTS'" },
    { placeholder: "'{{args}}'", expected: "'${extensionPath} $ARGUMENTS'" },
    {
      placeholder: '"{{args}}"',
      expected: '"\\${extensionPath} \\$ARGUMENTS"',
    },
  ])(
    'expands the template extension path without rewriting arguments in $placeholder',
    async ({ placeholder, expected }) => {
      const context = fixture(
        `!{printf '%s %s' "\${extensionPath}" ${placeholder}}`,
      );
      context.options.args = '${extensionPath} $ARGUMENTS';
      await expandHostedExtensionCommand(context.options);
      expect(context.decide.mock.calls[0]?.[2]).toMatchObject({
        command: `printf '%s %s' "\${QWEN_EXTENSION_ROOT}" ${expected}`,
      });
    },
  );

  // 【補足】1 回目の実行結果が outcome_unknown（実行されたか不明。例: 通信断）の場合は展開が失敗し、
  // 再展開時には同じステップを再 execute せず、status 問い合わせで結果を取りに行くことを確認する。
  // 副作用のある Shell を二重実行しないための重要な挙動。
  it('queries an unknown original step without dispatching it again', async () => {
    const context = fixture('!{pwd}');
    context.control.mockResolvedValueOnce({
      state: 'outcome_unknown',
    } as never);
    await expect(expandHostedExtensionCommand(context.options)).rejects.toThrow(
      'outcome is unknown',
    );
    expect(await expandHostedExtensionCommand(context.options)).toContain(
      'RESULT',
    );
    expect(
      context.control.mock.calls.map(
        (call) => (call as unknown as [{ action: string }])[0].action,
      ),
    ).toEqual(['execute', 'status']);
    expect(context.decide).toHaveBeenCalledTimes(1);
  });

  // 【補足】ダブルクォート内の `{{args}}` では、引数中の `$(` がバックスラッシュでエスケープされ
  // コマンド置換として評価されないことを確認する。
  it('keeps quoted Shell placeholders literal', async () => {
    const context = fixture('!{printf "%s" "{{args}}"}');
    await expandHostedExtensionCommand(context.options);
    expect(context.decide.mock.calls[0]?.[2]).toMatchObject({
      command: 'printf "%s" "hello; \\$(touch /tmp/never)"',
    });
  });
});
