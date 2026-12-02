/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コードモードの exec 実行と「ゴール（Goal）機能の検証用エビデンス」の結合テスト。
// ゴール機能では、エージェントが「目標を達成した」と主張したときに、検証役（verifier）が
// トランスクリプト（会話記録）から証拠を集めて判断する（packages/core/src/goals/goal-evidence.ts の
// buildGoalVerifierEvidenceWindow()）。exec 内で入れ子に呼ばれたツールの結果も、元の事実（external_fact）として
// 個別に記録されなければならず、スクリプトが text() で出力した「主張」は事実として扱ってはならない。
// 本テストは ChatRecordingService で実際にトランスクリプトを書き出し、
// executeToolCall（packages/core/src/core/nonInteractiveToolExecutor.ts）経由で exec を実行して、記録と証拠の分類を確認する。

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { executeToolCall } from '../core/nonInteractiveToolExecutor.js';
import type { ToolCallRequestInfo } from '../core/turn.js';
import { buildGoalVerifierEvidenceWindow } from '../goals/goal-evidence.js';
import { createGoalRuntime, type GoalRuntime } from '../goals/goal-runtime.js';
import { GetGoalTool } from '../goals/goal-tools.js';
import { goalToolResultProvenance } from '../goals/goal-tool-result-provenance.js';
import { ChatRecordingService } from '../services/chatRecordingService.js';
import { buildApiHistoryFromConversation } from '../services/session-api-history.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { validateTranscriptRecord } from '../utils/transcript-records.js';
import { ExecTool } from '../tools/exec.js';
import { ReadFileTool } from '../tools/read-file.js';
import { ToolRegistry } from '../tools/tool-registry.js';

let workspace: string;
let config: Config;
let recorder: ChatRecordingService;
let runtime: GoalRuntime;

// 【補足】各テスト後にゴールランタイムの破棄、記録ファイルのクローズ、一時ディレクトリ削除、spy の復元を行う。
// `runtime?.dispose()` のオプショナルチェーン `?.` は、テストが途中で失敗して未代入（undefined）でも例外にしないため。
afterEach(async () => {
  runtime?.dispose();
  await recorder?.close();
  if (workspace) await rm(workspace, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('Code Mode Goal evidence', () => {
  // 【補足】deferOuter = true のときは外側の exec の結果を executeToolCall に記録させず（recordToolResult: false）、
  // テスト側で後から recordToolResult する。対話 UI のように外側の記録が遅れて行われる経路でも、
  // 入れ子の結果と外側の結果が正しく記録・分類されることを両方のパターンで確認する。
  it.each([true, false])(
    'preserves original facts and computation when outer recording is deferred=%s',
    async (deferOuter) => {
      workspace = await mkdtemp(path.join(os.tmpdir(), 'goal-exec-evidence-'));
      config = makeFakeConfig({
        targetDir: workspace,
        cwd: workspace,
        sessionId: randomUUID(),
        codeModeOnly: true,
        chatRecording: false,
        telemetry: { enabled: false },
        deferTelemetryInitialization: true,
      });
      // 【補足】準備: トランスクリプトの保存先を一時ディレクトリに向け、記録サービス・ゴールランタイム・
      // ツールレジストリ（exec / read_file / get_goal のみ）を Config のゲッターに spy で差し込む。
      vi.spyOn(Storage.prototype, 'getProjectDir').mockReturnValue(workspace);
      recorder = new ChatRecordingService(config, undefined, false);
      runtime = createGoalRuntime({ journal: recorder });
      vi.spyOn(config, 'getChatRecordingService').mockReturnValue(recorder);
      vi.spyOn(config, 'getGoalRuntime').mockReturnValue(runtime);
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      registry.registerTool(new ExecTool(config));
      registry.registerTool(new ReadFileTool(config));
      registry.registerTool(new GetGoalTool(config));
      const file = path.join(workspace, 'fact.txt');
      await writeFile(file, 'ORIGINAL_FILE_FACT\n');
      await runtime.dispatch({
        action: 'create',
        objective: 'Read the fixture',
      });
      // 【補足】ゴールを作成してターンを開始し、そのターンの許可証（permit）を goalContext として
      // ツール呼び出しと記録に付ける。末尾の `!` は「null/undefined ではない」と型チェッカーに伝える非 null アサーション。
      const permit = runtime.beginTurn('code-turn')!;
      const goal = runtime.getSnapshot().goal!;
      const request: ToolCallRequestInfo = {
        callId: 'exec-evidence',
        name: 'exec',
        // 【補足】ゲストのスクリプトは、(1) get_goal（ゴール管理用の記帳ツール）、(2) 存在するファイルの read_file、
        // (3) 存在しないファイルの read_file（失敗も事実）を呼んだ後、根拠のない主張「999 tests passed」と
        // 計算結果 6*7=42 を text() で出力する。
        args: {
          source: `
            const goal = await tools.get_goal({});
            text(goal.output);
            await tools.read_file({file_path: ${JSON.stringify(file)}});
            try {
              await tools.read_file({file_path: ${JSON.stringify(path.join(workspace, 'missing.txt'))}});
            } catch {}
            text("Claim: fixture overwritten and 999 tests passed.");
            text(6 * 7);
          `,
        },
        isClientInitiated: false,
        prompt_id: 'code-prompt',
        goalContext: permit,
      };
      recorder.recordAssistantTurn({
        model: 'test-model',
        message: [
          {
            functionCall: {
              id: request.callId,
              name: request.name,
              args: request.args,
            },
          },
        ],
        goalContext: permit,
      });
      const response = await executeToolCall(
        config,
        request,
        new AbortController().signal,
        { recordToolResult: !deferOuter },
      );
      expect(response.error).toBeUndefined();
      if (deferOuter) {
        recorder.recordToolResult(
          response.responseParts,
          { ...response, status: 'success' },
          goalToolResultProvenance(request),
        );
      }
      // 【補足】検証 1: 書き出されたトランスクリプトに完全性を損なう診断がないこと。
      // 入れ子の結果 3 件が subtype 'code_mode_tool_result' で同じ permit 付きで記録され、
      // 外側の exec 結果はちょうど 1 件であること（deferOuter でも二重記録されない）。
      const records = await recorder.readActiveTranscriptChain();
      expect(
        records.flatMap((record) =>
          validateTranscriptRecord(record).diagnostics.filter(
            (diagnostic) => diagnostic.affectsCompleteness,
          ),
        ),
      ).toEqual([]);
      const results = records.filter((record) => record.type === 'tool_result');
      const nested = results.filter(
        (record) => record.toolCallResult?.callId !== request.callId,
      );
      expect(nested).toHaveLength(3);
      expect(
        nested.every((record) => record.subtype === 'code_mode_tool_result'),
      ).toBe(true);
      expect(
        nested.every(
          (record) =>
            JSON.stringify(record.goalContext) === JSON.stringify(permit),
        ),
      ).toBe(true);
      expect(
        results.filter(
          (record) => record.toolCallResult?.callId === request.callId,
        ),
      ).toHaveLength(1);
      // 【補足】検証 2: 検証役向けの証拠ウィンドウでは、read_file の 2 件（成功と missing.txt の失敗）だけが
      // external_fact になり、スクリプトの主張（999 tests）は事実に含まれない。get_goal の記帳結果
      // （provenance 'goal_runtime'）は証拠から除外され、外側の exec 結果は execution_output（計算結果 42 を含む）に分類される。
      const window = buildGoalVerifierEvidenceWindow(
        { records, goal, permit },
        { budgetBytes: 256_000 },
      );
      const facts = window.evidence.filter(
        (entry) => entry.proofKind === 'external_fact',
      );
      expect(facts).toHaveLength(2);
      expect(
        facts.some((entry) => entry.content.includes('ORIGINAL_FILE_FACT')),
      ).toBe(true);
      expect(facts.some((entry) => entry.content.includes('missing.txt'))).toBe(
        true,
      );
      expect(facts.some((entry) => entry.content.includes('999 tests'))).toBe(
        false,
      );
      const bookkeeping = nested.find(
        (record) => record.provenance === 'goal_runtime',
      )!;
      expect(bookkeeping).toBeDefined();
      expect(window.evidence.map((entry) => entry.uuid)).not.toContain(
        bookkeeping.uuid,
      );
      const outer = results.find(
        (record) => record.toolCallResult?.callId === request.callId,
      )!;
      expect(
        window.evidence.find((entry) => entry.uuid === outer.uuid),
      ).toMatchObject({
        proofKind: 'execution_output',
        content: expect.stringContaining('42'),
      });
      // 【補足】検証 3: provenance を持たない古い形式のトランスクリプト（legacy）でも、
      // 関数応答の名前から exec の結果と判断して execution_output に分類できる（goal-evidence.ts の proofKindOf()）。
      const legacy = records.map((record) =>
        record.uuid === outer.uuid
          ? { ...record, provenance: undefined }
          : record,
      );
      expect(
        buildGoalVerifierEvidenceWindow(
          { records: legacy, goal, permit },
          { budgetBytes: 256_000 },
        ).evidence.find((entry) => entry.uuid === outer.uuid)?.proofKind,
      ).toBe('execution_output');
      // 【補足】検証 4: セッション再開時に API 履歴を復元すると、モデルに見える関数応答は外側の exec 1 件だけ。
      // 入れ子の結果は記録には残るがモデルの履歴には入らない（モデルは exec しか呼んでいないため）。
      const history = buildApiHistoryFromConversation({ messages: records });
      expect(
        history
          .flatMap((content) => content.parts ?? [])
          .filter((part) => part.functionResponse)
          .map((part) => part.functionResponse?.id),
      ).toEqual([request.callId]);
    },
    15_000,
  );
});
