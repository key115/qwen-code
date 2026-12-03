/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  editContract,
  globContract,
  grepContract,
  mcpContract,
  programmaticErrorMessage,
  projectProgrammaticResult,
  readContract,
  readImageContract,
  shellContract,
  textContract,
  writeContract,
} from './contracts.js';
import { TaskCreateTool, TaskListTool } from '../tools/taskTools.js';
import { WebFetchTool } from '../tools/web-fetch.js';
import { AskUserTool } from '../tools/ask-user.js';
import { EnterPlanModeTool } from '../tools/enter-plan-mode.js';
import { TaskStopTool } from '../tools/task-stop.js';
import { CronCreateTool } from '../tools/cron-create.js';
import { CronListTool } from '../tools/cron-list.js';
import { CronDeleteTool } from '../tools/cron-delete.js';
import { GetGoalTool } from '../tools/goalTools.js';
import { NotebookEditTool } from '../tools/notebook-edit.js';
import { ListAgentsTool } from '../messaging/list-agents-tool.js';
import type { ToolResult } from '../tools/tools.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { JsonValue, ProgrammaticContract } from './types.js';
import { McpCallTool } from '../tools/mcp-lazy/mcp-call-tool.js';
import { makeFakeConfig } from '../test-utils/config.js';

// 【補足】このファイルの役割: contracts.ts の「programmatic 契約」（ProgrammaticContract）のテスト。
// CodeMode ではモデルが書いたスクリプトから tools.Read(...) のようにツールを呼び、結果を JavaScript の値として受け取る。
// 契約はツールの ToolResult（特に構造化データ toolUseResult）を、スクリプトに渡す JSON 値へ射影（project）する規則。
// 主な検証観点:
//   - スクリプトに渡すのはフック（hook）適用後の結果だけで、フックで伏せた「元の値」が漏れないこと
//   - 型が合わない値を勝手に変換（coerce）せず、例外にすること
//   - 部分読み取り・切り詰めなどの注意（notice）を正しく付けること
// 射影の実行箇所は scope.ts の complete()。

// 【補足】テスト用 ToolResult を作るヘルパー。llmContent（モデルに見せるテキスト）に 'original secret' を入れておき、
// 構造化結果を持つ契約がこのテキストを射影結果に混ぜないこと（漏えいしないこと）を後で検証する。
const result = (value: unknown): ToolResult => ({
  llmContent: 'original secret',
  returnDisplay: '',
  toolUseResult: value,
});
describe('programmatic result contracts', () => {
  // 【補足】構造化結果を持たないツール（textContract を使う TaskCreate / TaskList / WebFetch）は、
  // モデルが見るテキストを連結した { text } を返し、toolUseResult（private）は出さないこと。
  // `config as never` は型チェックを黙らせるためのキャスト（テスト用の偽 Config をそのまま渡すため）。
  it('projects tools without structured results as the text the model sees', () => {
    expect(
      projectProgrammaticResult(textContract, {
        llmContent: [{ text: 'Task #1 created' }, { text: ': subject' }],
        returnDisplay: '',
        toolUseResult: { private: true },
      }),
    ).toEqual({ text: 'Task #1 created: subject' });
    const config = makeFakeConfig();
    for (const Tool of [TaskCreateTool, TaskListTool, WebFetchTool])
      expect(new Tool(config as never).programmatic).toBe(textContract);
  });

  // 【補足】ユーザーへの質問（AskUser）やプランモード移行・タスク停止のような対話/制御系ツールは
  // modelOnly（モデルが直接呼ぶ専用で、スクリプトからは呼べない）であること。
  it('keeps interactive and orchestrating tools model-only', () => {
    const config = makeFakeConfig();
    for (const tool of [
      new AskUserTool(),
      new EnterPlanModeTool(config),
      new TaskStopTool(config),
    ])
      expect(tool.exposureHints.modelOnly).toBe(true);
    expect(new TaskCreateTool(config).exposureHints.modelOnly).toBeUndefined();
  });

  // 【補足】あまり使われないツールは defaultDeferred: true（既定ではツール定義を最初から提示せず、
  // 必要時に検索して読み込む）にして、プロンプトのトークンを節約する。
  it('defers rarely used script-callable tools by default', () => {
    const config = makeFakeConfig();
    for (const tool of [
      new CronCreateTool(config),
      new CronDeleteTool(config),
      new NotebookEditTool(config),
      new ListAgentsTool(config),
    ])
      expect(tool.exposureHints).toEqual({ defaultDeferred: true });
  });

  // 【補足】引数の無い読み取り系ツールはスキーマが小さく、最初から提示しても負担が無いので遅延させない。
  it('declares parameterless reads whose schema costs nothing to inline', () => {
    const config = makeFakeConfig();
    for (const tool of [new CronListTool(config), new GetGoalTool(config)])
      expect(tool.exposureHints.defaultDeferred).toBeUndefined();
  });

  // 【補足】ツールが失敗した場合にスクリプトへ渡すエラーメッセージの検証:
  //   - テキスト部分だけを使い 4000 文字で切り詰める（画像データや returnDisplay、toolUseResult は含めない）
  //   - error.message（フックがブロックした理由など）があればそれを優先
  //   - テキストが空なら固定文言 'Tool call did not succeed'
  it('bounds final error text and never exposes semantic or non-text fallback data', () => {
    const failed: ToolResult = {
      llmContent: [
        { text: 'Missing required argument projectId' },
        { inlineData: { data: 'private-image', mimeType: 'image/png' } },
        { text: '\n' + 'x'.repeat(5000) },
      ],
      returnDisplay: 'private display',
      toolUseResult: 'private pre-hook data',
      isError: true,
    };
    const message = programmaticErrorMessage(mcpContract, failed);
    expect(message).toHaveLength(4000);
    expect(message).toMatch(/^Missing required argument projectId\n/);
    expect(message).not.toContain('private');
    expect(
      programmaticErrorMessage(mcpContract, {
        ...failed,
        error: {
          type: ToolErrorType.EXECUTION_FAILED,
          message: 'hook blocked',
        },
      }),
    ).toBe('hook blocked');
    expect(
      programmaticErrorMessage(mcpContract, { ...failed, llmContent: '' }),
    ).toBe('Tool call did not succeed');
  });

  // 【補足】Bash（shellContract）の射影: stdout を output として返し、切り詰め情報・ファイル状態の注意も残す。
  // persistedOutput の preview のような射影対象外のフィールドは落とす。
  // acceptsErrorResult: 終了コード非 0 の「正常に完了したコマンド」はエラー結果でも値として返す（grep の不一致など）。
  // ただし終了コード 0・シグナル終了・フックで置き換えられた結果は対象外。
  // タイムアウトによるキャンセルやバックグラウンド化は、値ではなく例外としてスクリプトに伝える。
  it('projects only post-hook Bash output and preserves truncation and file-state notices', () => {
    const semantic = {
      kind: 'completed',
      stdout: 'redacted tail',
      stderr: '',
      exitCode: 1,
      signal: null,
      staleReadFileStateHint: 'Re-read changed files',
      persistedOutput: {
        path: '/tmp/output',
        originalSizeBytes: 500,
        savedSizeBytes: 400,
        truncated: true,
        preview: 'unprojected preview',
      },
    };
    const projected = projectProgrammaticResult(
      shellContract,
      result(semantic),
    );
    expect(projected).toEqual({
      output: 'redacted tail',
      stderr: '',
      exitCode: 1,
      truncated: true,
      staleReadFileStateHint: 'Re-read changed files',
      persistedOutput: {
        path: '/tmp/output',
        originalSizeBytes: 500,
        savedSizeBytes: 400,
        truncated: true,
      },
    });
    expect(JSON.stringify(projected)).not.toContain('original secret');
    expect(shellContract.acceptsErrorResult?.(result(semantic))).toBe(true);
    expect(
      shellContract.acceptsErrorResult?.(result({ ...semantic, exitCode: 0 })),
    ).toBe(false);
    expect(
      shellContract.acceptsErrorResult?.(result({ ...semantic, signal: 9 })),
    ).toBe(false);
    expect(shellContract.acceptsErrorResult?.(result('hook replaced'))).toBe(
      false,
    );
    expect(() =>
      projectProgrammaticResult(
        shellContract,
        result({ kind: 'cancelled', timedOut: true }),
      ),
    ).toThrow('timed out');
    expect(() =>
      projectProgrammaticResult(
        shellContract,
        result({ kind: 'backgrounded', taskId: 'task-1' }),
      ),
    ).toThrow('task-1');
  });
  // 【補足】Read（readContract）: 指定範囲がファイル全体なら complete: true、途中からなら false。
  // 画像の読み取りや、フックで文字列に置き換えられた結果は、テキスト契約に合わないので例外になる。
  it('projects post-hook semantic text and reports partial reads', () => {
    const file = {
      filePath: 'a',
      content: 'redacted',
      startLine: 1,
      numLines: 2,
      totalLines: 2,
    };
    expect(
      projectProgrammaticResult(readContract, result({ type: 'text', file })),
    ).toEqual({ ...file, complete: true });
    expect(
      projectProgrammaticResult(
        readContract,
        result({ type: 'text', file: { ...file, startLine: 2, numLines: 1 } }),
      ),
    ).toMatchObject({ complete: false });
    expect(() =>
      projectProgrammaticResult(readContract, result({ type: 'image' })),
    ).toThrow(/text files/);
    expect(() =>
      projectProgrammaticResult(readContract, result('hook replaced result')),
    ).toThrow();
  });
  // 【補足】image({path}) 用の readImageContract: PNG などは { type: 'image', mimeType, data } に変換。
  // テキストファイルや、対応外の画像形式（SVG / TIFF）は例外。
  it('projects an image read as an image block for image({path}) only', () => {
    expect(
      projectProgrammaticResult(
        readImageContract,
        result({
          type: 'image',
          file: { base64: 'aGVsbG8=', type: 'image/png', originalSize: 5 },
        }),
      ),
    ).toEqual({ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' });
    expect(() =>
      projectProgrammaticResult(
        readImageContract,
        result({ type: 'text', file: { content: 'x' } }),
      ),
    ).toThrow(/Not an image file/);
    for (const mimeType of ['image/svg+xml', 'image/tiff']) {
      expect(() =>
        projectProgrammaticResult(
          readImageContract,
          result({
            type: 'image',
            file: { base64: 'aGVsbG8=', type: mimeType },
          }),
        ),
      ).toThrow();
    }
    // A vision gate answers with text only; the script sees that explanation.
    // 画像非対応モデル向けの判定（vision gate）はテキストだけで応答する。スクリプトにはその説明文が例外として見える。
    expect(() =>
      projectProgrammaticResult(readImageContract, {
        llmContent: 'The current model does not support reading image files.',
        returnDisplay: '',
      }),
    ).toThrow(/does not support reading image files/);
  });
  // 【補足】Glob / Grep: 結果が切り詰められたか（truncated）などの完全性情報が必須。
  // numFiles: '1'（文字列）のような型違いを数値に変換せず例外にする（never coerces）。
  it('requires completeness metadata for searches and never coerces result types', () => {
    const glob = {
      filenames: ['a'],
      numFiles: 1,
      truncated: true,
      totalMatches: 2,
      countIsComplete: true,
    };
    expect(projectProgrammaticResult(globContract, result(glob))).toEqual(glob);
    expect(() =>
      projectProgrammaticResult(
        globContract,
        result({ ...glob, numFiles: '1' }),
      ),
    ).toThrow();
    expect(
      projectProgrammaticResult(
        grepContract,
        result({
          mode: 'content',
          filenames: ['a'],
          numFiles: 1,
          content: 'redacted',
          truncated: true,
        }),
      ),
    ).toMatchObject({ truncated: true });
    expect(() =>
      projectProgrammaticResult(
        grepContract,
        result({ mode: 'content', filenames: [], numFiles: 0 }),
      ),
    ).toThrow();
  });
  // 【補足】Edit: originalFile（編集前の全文）や structuredPatch のような不要・機密になり得るフィールドは出さない。
  // Write: 結果が無い（undefined）ときに model 向けテキストへ代替（fallback）せず例外にする。
  it('does not expose obsolete patch fields or fall back to model output', () => {
    const value = {
      filePath: 'a',
      oldString: 'a',
      newString: 'b',
      userModified: false,
      replaceAll: false,
    };
    expect(
      projectProgrammaticResult(
        editContract,
        result({ ...value, originalFile: 'secret', structuredPatch: [] }),
      ),
    ).toEqual(value);
    expect(
      projectProgrammaticResult(
        writeContract,
        result({ type: 'create', filePath: 'a', content: 'b' }),
      ),
    ).toEqual({ type: 'create', filePath: 'a', content: 'b' });
    expect(() =>
      projectProgrammaticResult(writeContract, result(undefined)),
    ).toThrow();
  });
  // 【補足】契約の project() が JSON で表せない値（NaN、undefined、関数、Date）を返したら例外にする。
  // スクリプトとの受け渡しは JSON 値に限るため、壊れた値が流れ込むのを防ぐ。
  it.each([NaN, undefined, () => {}, new Date()])(
    'rejects non-JSON projections: %s',
    (value) => {
      const contract: ProgrammaticContract = {
        outputSchema: {},
        project: () => value as JsonValue,
      };
      expect(() => projectProgrammaticResult(contract, result({}))).toThrow();
    },
  );
  // 【補足】MCP（Model Context Protocol）ツールの射影: content ブロックと structuredContent を両方返し、
  // プロトコル用のメタデータ _meta だけを（各ブロック内から）取り除く。structuredContent 内の業務データとしての
  // _meta は残す。元の blocks 配列は変更しない（コピーして除去している）ことも確認。
  it('preserves MCP content alongside structured results and strips only protocol metadata', () => {
    const structuredContent = { rows: [1], _meta: 'business data' };
    const blocks = [
      { type: 'text', text: 'caption', _meta: { secret: 'private' } },
      { type: 'image', mimeType: 'image/png', data: 'AA' },
      {
        type: 'resource',
        resource: {
          uri: 'test://result',
          text: 'body',
          _meta: { secret: true },
        },
      },
    ];
    const projected = projectProgrammaticResult(mcpContract, {
      ...result('display conversion'),
      mcpMeta: { _meta: { private: true } },
      mcpResult: { content: blocks, structuredContent, isError: true },
      isError: true,
    });
    expect(projected).toEqual({
      content: [
        { type: 'text', text: 'caption' },
        blocks[1],
        { type: 'resource', resource: { uri: 'test://result', text: 'body' } },
      ],
      structuredContent,
      isError: true,
    });
    expect(mcpContract.notice?.(projected, {})).toContain(
      'isError=true: caption',
    );
    expect(JSON.stringify(projected)).not.toContain('secret');
    expect(blocks[0]._meta).toBeDefined();
    // Scripts call MCP tools directly; mcp_call serves agents without CodeMode.
    // スクリプトは MCP ツールを直接呼ぶ。mcp_call（メタツール）は CodeMode を使わないエージェント向け。
    expect(new McpCallTool(makeFakeConfig()).exposureHints.metaTool).toBe(
      'mcp',
    );
  });
  // 【補足】フックが MCP 結果を置き換えた場合、置き換え後の内容を使い、mcpMeta に残る置き換え前の
  // structuredContent（'pre-hook'）を復元しない。「ツールが見つからない」エラーテキストは例外として伝える。
  it('uses final MCP hook replacements without restoring stale structured metadata', () => {
    expect(
      projectProgrammaticResult(mcpContract, {
        ...result('redacted'),
        mcpMeta: { structuredContent: { secret: 'pre-hook' } },
      }),
    ).toEqual({
      content: [{ type: 'text', text: 'redacted' }],
      isError: false,
    });
    expect(
      projectProgrammaticResult(
        mcpContract,
        result({ content: [], structuredContent: { redacted: true } }),
      ),
    ).toEqual({
      content: [],
      structuredContent: { redacted: true },
      isError: false,
    });
    expect(() =>
      projectProgrammaticResult(mcpContract, {
        llmContent: 'Error: MCP tool "x" not found.',
        returnDisplay: '',
      }),
    ).toThrow('MCP tool "x" not found');
  });
  // 【補足】notice（スクリプトのレポートに添える注意書き）の検証:
  //   - Bash: 終了コード 1 なら解釈（'No matches found'）付きで通知、0 なら通知なし
  //   - Read: スクリプトが範囲を指定して要求したとおりの部分読み取りなら通知しない。ツール側が途中で
  //     打ち切った場合（要求 limit 4 に対し numLines 2）だけ通知する
  //   - Glob: 件数が下限値でしかない（countIsComplete: false）とき 'lower bound' と通知
  //   - Grep: 要求していない offset が適用された、または切り詰められたときに通知
  it('reports completeness independently of empty content and expected exits', () => {
    const shell = projectProgrammaticResult(
      shellContract,
      result({
        kind: 'completed',
        signal: null,
        stdout: '',
        stderr: '',
        exitCode: 1,
        returnCodeInterpretation: 'No matches found',
      }),
    );
    expect(shell).toMatchObject({
      returnCodeInterpretation: 'No matches found',
    });
    expect(shellContract.notice?.(shell, {})).toBe(
      'Bash exited with code 1; No matches found',
    );
    expect(
      shellContract.notice?.(
        {
          ...(shell as object),
          exitCode: 0,
        } as JsonValue,
        {},
      ),
    ).toBeUndefined();
    const partial = {
      complete: false,
      startLine: 5,
      numLines: 2,
      totalLines: 9,
    };
    expect(readContract.notice?.(partial, {})).toBe(
      'Partial file: startLine=5, numLines=2, totalLines=9',
    );
    // A requested range is expected; only a read the tool cut short is reported.
    // 要求した範囲どおりなら想定内。ツールが途中で打ち切った読み取りだけを報告する。
    expect(
      readContract.notice?.(partial, { offset: 5, limit: 2 }),
    ).toBeUndefined();
    expect(
      readContract.notice?.({ ...partial, totalLines: 6 }, { offset: 5 }),
    ).toBeUndefined();
    expect(readContract.notice?.(partial, { offset: 5, limit: 4 })).toBe(
      'Partial file: startLine=5, numLines=2, totalLines=9',
    );
    const glob = {
      filenames: [],
      numFiles: 0,
      truncated: false,
      totalMatches: 0,
      countIsComplete: true,
    };
    expect(
      globContract.notice?.(
        projectProgrammaticResult(globContract, result(glob)),
        {},
      ),
    ).toBeUndefined();
    expect(
      globContract.notice?.({ ...glob, countIsComplete: false }, {}),
    ).toContain('lower bound');
    const grep = {
      mode: 'content',
      filenames: [],
      numFiles: 0,
      truncated: false,
    };
    expect(
      grepContract.notice?.(
        projectProgrammaticResult(grepContract, result(grep)),
        {},
      ),
    ).toBeUndefined();
    expect(grepContract.notice?.({ ...grep, appliedOffset: 10 }, {})).toContain(
      'offset=10',
    );
    expect(
      grepContract.notice?.({ ...grep, appliedOffset: 10 }, { offset: 10 }),
    ).toBeUndefined();
    expect(grepContract.notice?.({ ...grep, truncated: true }, {})).toContain(
      'truncated=true',
    );
  });
});
