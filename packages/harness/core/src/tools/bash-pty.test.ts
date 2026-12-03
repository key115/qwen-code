/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bash-pty.ts（疑似端末 PTY 上でシェルコマンドを実行する Bash ツールの実装）と、
// その補助ツール（BashOutput: 出力の読み取り、BashInput: 実行中プロセスへの入力送信、BashResize: 端末サイズ変更）の
// 権限チェッカーの単体テスト。
// 前半: executeBashPtyCommand の終了コードの扱い・バックグラウンド実行への引き継ぎ・サブエージェント終了時の後片付け。
//       PtySessionService（実際に PTY を開くサービス）はモック化し、open() が返すスナップショット（画面内容・終了コード等）を各テストで指定する。
// 後半: 各補助ツールの権限判定（allow / ask / deny）と、ツール単位の権限ルールが優先されることの回帰テスト。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ内から参照できる。vi.mock はファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため、通常の const をファクトリ内で使うと未初期化エラーになる。これを避けるための定番パターン。
const mockOpen = vi.hoisted(() => vi.fn());

// 【補足】PtySessionService をモック化する。getInstance() が返すシングルトンの open を mockOpen に差し替え、
// 実際の PTY を起動せずに「コマンドを開いた結果」をテストから指定できるようにする。他のメソッドは何もしないフェイク。
vi.mock('../services/pty/ptySessionService.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../services/pty/ptySessionService.js')
    >();
  return {
    ...actual,
    PtySessionService: {
      getInstance: () => ({
        open: mockOpen,
        findByPid: vi.fn(() => undefined),
        onDataByPid: vi.fn(),
        onExitByPid: vi.fn(),
        writeByPid: vi.fn(async () => ({})),
        closeByPid: vi.fn(async () => ({})),
      }),
    },
  };
});

import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../permissions/manager/decision/index.js';
import type { PtySnapshotResult } from '../services/pty/ptySessionService.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { executeBashPtyCommand } from './bash-pty.js';
import { createBashInputToolChecker } from './tool-checkers/checkers/bash-pty-checkers.js';
import {
  alwaysAllowChecker,
  withToolLevelRules,
} from './tool-checkers/rule-precedence.js';
import type { ToolPermissionReason } from './tool-checkers/checker-reasons.js';
import {
  BASH_INPUT_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_RESIZE_TOOL_NAME,
} from './tool-names.js';

// 【補足】PTY セッションのスナップショット（コマンド・作業ディレクトリ・プロセス ID・生存状態・終了コード・端末サイズ・
// 画面内容など）の既定値を作り、overrides で一部を上書きするヘルパー。既定は「echo ok が終了コード 0 で終了済み」。
function snapshot(overrides: Partial<PtySnapshotResult>): PtySnapshotResult {
  return {
    session_id: 'session-id',
    command: 'echo ok',
    cwd: '/tmp',
    pid: 123,
    alive: false,
    exit_code: 0,
    cols: 80,
    rows: 24,
    cursor: { x: 0, y: 0 },
    buffer_type: 'normal',
    screen: '',
    last_output_at: Date.now(),
    ...overrides,
  };
}

// 【補足】executeBashPtyCommand の終了状態の扱いを検証するテスト群。
describe('executeBashPtyCommand exit status', () => {
  const ptyLastOutputs = new Map<number, string>();
  const context = {
    config: {
      getTargetDir: () => '/tmp',
      getPtyLastOutputs: () => ptyLastOutputs,
    },
  } as unknown as AgentLoopContext;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】失敗した終了コード（127: コマンドが見つからない）は、LLM 向け出力の先頭に「Exit code 127」を付け、
  // エラー（isError）として伝播することを確認する。
  it('prefixes and propagates a failed PTY exit status', async () => {
    mockOpen.mockResolvedValue(
      snapshot({
        command: './missing-script.sh',
        exit_code: 127,
        screen: 'missing-script.sh: No such file or directory',
      }),
    );

    const result = await executeBashPtyCommand(
      context,
      { command: './missing-script.sh' },
      new AbortController().signal,
    );

    expect(result.llmContent).toMatch(/^Exit code 127\n\n/);
    expect(result.isError).toBe(true);
    expect(result.toolUseResult).toMatchObject({
      exit_code: 127,
      isError: true,
    });
  });

  // 【補足】終了していない（alive: true）コマンドはバックグラウンド実行として登録され、その際に customContext
  // （呼び出し元が付けた任意のコンテキスト情報）が実行ライフサイクルサービスへ引き継がれることを確認する。
  // 'model' はバックグラウンド化の主体が LLM（モデル）であることを示す【推測】。
  it('carries customContext into the background PTY lifecycle', async () => {
    mockOpen.mockResolvedValue(
      snapshot({ command: 'sleep 30', alive: true, exit_code: undefined }),
    );
    const attachSpy = vi
      .spyOn(ExecutionLifecycleService, 'attachExecution')
      .mockReturnValue({
        pid: 123,
        result: new Promise(() => {}),
      });
    const backgroundSpy = vi
      .spyOn(ExecutionLifecycleService, 'background')
      .mockReturnValue(undefined);
    const customContext = Object.freeze({ tenant: 'alpha' });

    try {
      await executeBashPtyCommand(
        context,
        { command: 'sleep 30' },
        new AbortController().signal,
        {
          shellExecutionConfig: {
            customContext,
            sanitizationConfig: {
              allowedEnvironmentVariables: [],
              blockedEnvironmentVariables: [],
              enableEnvironmentVariableRedaction: false,
            },
          },
        },
      );

      expect(attachSpy).toHaveBeenCalledWith(
        123,
        expect.objectContaining({ customContext }),
      );
      expect(backgroundSpy).toHaveBeenCalledWith(123, 'model');
    } finally {
      attachSpy.mockRestore();
      backgroundSpy.mockRestore();
    }
  });

  // 【補足】サブエージェント（ownerAgentId）が起動した生存中の PTY は、そのエージェントに紐づけて登録され、
  // stopShellsForAgent でエージェント終了時にまとめて停止・解放されることを確認する（プロセスの取り残し防止）。
  it('releases a live PTY when its subagent exits', async () => {
    mockOpen.mockResolvedValue(snapshot({ alive: true, exit_code: undefined }));
    const signal = new AbortController().signal;
      await executeBashPtyCommand(context, { command: 'sleep 30' }, signal, {
        shellExecutionConfig: {
          sessionId: 'session',
          ownerAgentId: 'pty-agent',
          sanitizationConfig: {
            allowedEnvironmentVariables: [],
            blockedEnvironmentVariables: [],
            enableEnvironmentVariableRedaction: false,
          },
        },
      });
    expect(ExecutionLifecycleService.shellIdsForAgent('session', 'pty-agent')).toEqual([123]);
    await ExecutionLifecycleService.stopShellsForAgent('session', 'pty-agent');
    expect(ExecutionLifecycleService.shellIdsForAgent('session', 'pty-agent')).toEqual([]);
  });

  // 【補足】grep/rg の終了コード 1（「一致なし」）のように想定内の終了コードは、エラーではなく成功として扱い、
  // 「No matches found」という解釈を付けることを確認する。
  it('keeps an expected exit code 1 as a successful PTY result', async () => {
    mockOpen.mockResolvedValue(
      snapshot({
        command: 'rg missing-pattern',
        exit_code: 1,
      }),
    );

    const result = await executeBashPtyCommand(
      context,
      { command: 'rg missing-pattern' },
      new AbortController().signal,
    );

    expect(result.isError).toBeUndefined();
    expect(result.llmContent).toContain('No matches found');
    expect(result.toolUseResult).toMatchObject({
      exit_code: 1,
      returnCodeInterpretation: 'No matches found',
    });
  });
});

/**
 * Tests for the Bash PTY companion tools' permission checks, now re-homed in
 * the checker registry (tools/tool-checkers/checker-registry.ts):
 *
 * - BashOutput — default allow stamped `bash_pty.output.allow`
 * - BashInput — gap-shaped ask the permission mode resolves (develop's
 *   passthrough); a tool-level allow rule fills it, deny still terminates.
 * - BashResize — default allow stamped `bash_pty.resize.allow`
 * - Rule regression: tool-level deny rules still beat the allows, because the
 *   rule stage runs inside each checker before its self-check.
 *
 * 日本語
 * Bash PTY の補助ツールの権限チェックのテスト。これらのチェックは現在チェッカーレジストリ
 * （tools/tool-checkers/checker-registry.ts）に移されている:
 *
 * - BashOutput — 既定で allow。判定ポイントとして `bash_pty.output.allow` が記録される
 * - BashInput — 権限モードが解決する「隙間型（gap-shaped）」の ask（develop ブランチのパススルー挙動）。
 *   ツール単位の allow ルールがあれば埋まり（許可され）、deny ルールは引き続き最終的に拒否する。
 * - BashResize — 既定で allow。判定ポイントとして `bash_pty.resize.allow` が記録される
 * - ルールの回帰確認: ツール単位の deny ルールは依然としてこれらの allow に勝つ。各チェッカーの中で、
 *   自身の判定より先にルール段階が実行されるため。
 * 【補足】「隙間型の ask」とは、チェッカー自身は判断を下さず「確認が必要かもしれない」という空白を残す ask のこと。
 * 最終的には権限モード（例: yolo なら許可）やユーザーのルールで埋められる。
 */

// ============================================================================
// Test Helpers
// テスト用ヘルパー
// ============================================================================

// 【補足】権限チェッカーに渡すコンテキストを作る。既定は Default モード、ルールなし。overrides で allow/deny/ask ルールを追加できる。
// rulesForTool はルール全体からこのツールに関係するものだけを抜き出したもの。
function checkContext(
  toolName: string,
  overrides: Partial<PermissionRules> = {},
): ToolCheckContext<ToolPermissionReason> {
  const rules: PermissionRules = { allow: {}, deny: {}, ask: {}, ...overrides };
  return {
    mode: PermissionModes.Default,
    rules,
    cwd: '/tmp',
    additionalDirectories: [],
    rulesForTool: rulesForToolName(rules, toolName),
    toolUseId: 'tu-test',
  };
}

// 【補足】検証対象のチェッカー。BashOutput と BashResize は「常に許可（ただしルール優先）」の汎用チェッカー、
// BashInput は専用のチェッカー（bash-pty-checkers.ts）。
const outputChecker = alwaysAllowChecker(
  BASH_OUTPUT_TOOL_NAME,
  'bash_pty.output.allow',
);
const resizeChecker = alwaysAllowChecker(
  BASH_RESIZE_TOOL_NAME,
  'bash_pty.resize.allow',
);
const inputChecker = createBashInputToolChecker(BASH_INPUT_TOOL_NAME);

// ============================================================================
// BashOutput — explicit allow
// BashOutput — 明示的な allow
// ============================================================================

describe('BashOutputTool permission check', () => {
  // 【補足】出力の読み取りは汎用の既定許可ではなく、専用の判定ポイント付きで明示的に許可されることを確認する
  // （どの規則で許可されたかを監査ログ等で追跡できるようにするため）。
  it('explicitly allows output reads instead of the generic default', async () => {
    const result = await outputChecker.check(
      { pid: 1234 },
      checkContext(BASH_OUTPUT_TOOL_NAME),
    );

    expect(result.kind).toBe('allow');
    if (result.kind === 'allow') {
      // Not the generic `no_check.default.allow` — a stamped decision point.
      // 汎用の `no_check.default.allow` ではなく、判定ポイントが記録された決定であること。
      expect(result.extra?.decisionPoint).toBe('bash_pty.output.allow');
    }
  });
});

// ============================================================================
// BashInput — gap-shaped ask the permission mode resolves
// BashInput — 権限モードが解決する「隙間型」の ask
// ============================================================================

describe('BashInputTool permission check', () => {
  // 【補足】実行中プロセスへの入力送信は、チェッカー自身は ask を返し、それが「allow ルールで埋められる隙間」であることを確認する。
  it('leaves a gap-shaped ask for the permission mode to resolve', async () => {
    const result = await inputChecker.check(
      { pid: 1234, chars: 'ls -la', submit: true },
      checkContext(BASH_INPUT_TOOL_NAME),
    );

    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.decisionPoint).toBe('bash_pty.input.pass');
      expect(result.reason.attribution).toEqual(
        expect.objectContaining({ type: 'other' }),
      );
      expect(result.extra?.fillableByAllow).toBe(true);
    }
  });

  // 【補足】確認ダイアログに表示されるメッセージに、操作内容（PTY・プロセス ID）と送信内容の要約が含まれることを確認する。
  it('carries a non-empty message naming the action and the input summary', async () => {
    // The permission dialog renders only the message, so the message must say
    // what will happen and show what will be written to the PTY session.
    // 権限ダイアログはメッセージだけを表示するので、メッセージには何が起こるかと、PTY セッションへ何が書き込まれるかを示す必要がある。
    const result = await inputChecker.check(
      { pid: 1234, chars: 'ls -la', submit: true },
      checkContext(BASH_INPUT_TOOL_NAME),
    );

    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.message).not.toBe('');
      expect(result.reason.message).toContain('PTY');
      expect(result.reason.message).toContain('1234');
      expect(result.reason.message).toContain('ls -la');
      // submit=true renders the trailing carriage return as <Enter>.
      // submit=true の場合、末尾の改行（キャリッジリターン）は <Enter> と表示される。
      expect(result.reason.message).toContain('<Enter>');
    }
  });

  // 【補足】長い入力（500 文字）はメッセージにそのまま載せず、末尾 '...' で切り詰めることを確認する。
  it('bounds the input summary for long payloads', async () => {
    const longChars = 'x'.repeat(500);
    const result = await inputChecker.check(
      { pid: 1234, chars: longChars },
      checkContext(BASH_INPUT_TOOL_NAME),
    );

    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.message).not.toContain(longChars);
      expect(result.reason.message.endsWith('...')).toBe(true);
    }
  });

  // 【補足】確認ダイアログで「今後このツールを許可する」というルール追加の提案（suggestions）が出ることを確認する。
  it('offers a tool-level allow suggestion — the gap is grantable', async () => {
    // Develop's passthrough makes BashInput ordinarily gated, so the prompt
    // offers to allow the tool from then on.
    // develop ブランチのパススルー挙動により BashInput は通常確認が必要になるので、ダイアログで以後このツールを許可する選択肢を提示する。
    const result = await inputChecker.check(
      { pid: 1234, chars: 'id' },
      checkContext(BASH_INPUT_TOOL_NAME),
    );

    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.suggestions).toEqual([
        expect.objectContaining({ type: 'addRules', behavior: 'allow' }),
      ]);
    }
  });

  // 【補足】ツール単位の allow ルールがあれば、隙間型の ask が埋められて allow になることを確認する。
  it('is filled by a tool-level allow rule', async () => {
    // The registry assembles every checker behind withToolLevelRules, which
    // fills a gap-shaped ask with a recorded allow.
    // レジストリはすべてのチェッカーを withToolLevelRules で包んで組み立てる。これが隙間型の ask を、記録付きの allow で埋める。
    const assembled = withToolLevelRules(BASH_INPUT_TOOL_NAME, inputChecker);
    const result = await assembled.check(
      { pid: 1234, chars: 'id' },
      checkContext(BASH_INPUT_TOOL_NAME, {
        allow: { userSettings: [BASH_INPUT_TOOL_NAME] },
      }),
    );

    expect(result.kind).toBe('allow');
  });

  // 【補足】ツール単位の deny ルールがあれば拒否で終わることを確認する。
  it('is terminated by a tool-level deny rule', async () => {
    const result = await inputChecker.check(
      { pid: 1234, chars: 'id' },
      checkContext(BASH_INPUT_TOOL_NAME, {
        deny: { userSettings: [BASH_INPUT_TOOL_NAME] },
      }),
    );

    expect(result.kind).toBe('deny');
  });

  // 【補足】ツール単位の ask ルールがあれば、そのルールに由来する ask（attribution.type = 'rule'）になることを確認する。
  it('honors a tool-level ask rule with the rule attribution', async () => {
    const result = await inputChecker.check(
      { pid: 1234, chars: 'id' },
      checkContext(BASH_INPUT_TOOL_NAME, {
        ask: { userSettings: [BASH_INPUT_TOOL_NAME] },
      }),
    );

    expect(result.kind).toBe('ask');
    if (result.kind === 'ask') {
      expect(result.reason.attribution).toEqual(
        expect.objectContaining({ type: 'rule' }),
      );
    }
  });
});

// ============================================================================
// BashResize — explicit allow
// BashResize — 明示的な allow
// ============================================================================

describe('BashResizeTool permission check', () => {
  // 【補足】端末サイズの変更も、専用の判定ポイント付きで明示的に許可されることを確認する。
  it('explicitly allows resizing instead of the generic default', async () => {
    const result = await resizeChecker.check(
      { pid: 1234, cols: 120, rows: 40 },
      checkContext(BASH_RESIZE_TOOL_NAME),
    );

    expect(result.kind).toBe('allow');
    if (result.kind === 'allow') {
      expect(result.extra?.decisionPoint).toBe('bash_pty.resize.allow');
    }
  });
});

// ============================================================================
// Checker regression — tool-level deny rules beat the explicit allows
//
// Each checker applies the tool-level rules before its own verdict, and a rule
// deny is terminal. The stamped allows must not change that: a whole-tool deny
// rule still blocks BashOutput and BashResize.
//
// 日本語
// チェッカーの回帰テスト — ツール単位の deny ルールは明示的な allow に勝つ。
// 各チェッカーは自身の判定より先にツール単位のルールを適用し、ルールによる deny は最終決定となる。
// 判定ポイント付きの allow を追加してもこれは変わらない: ツール全体を対象とする deny ルールは、
// 引き続き BashOutput と BashResize をブロックする。
// ============================================================================

describe('tool-level deny rules still govern the bash PTY tools', () => {
  it('a BashOutput deny rule wins over its stamped allow', async () => {
    const result = await outputChecker.check(
      { pid: 1234 },
      checkContext(BASH_OUTPUT_TOOL_NAME, {
        deny: { userSettings: [BASH_OUTPUT_TOOL_NAME] },
      }),
    );

    expect(result.kind).toBe('deny');
    if (result.kind === 'deny') {
      expect(result.extra?.denialReason?.attribution).toEqual(
        expect.objectContaining({
          type: 'rule',
          rule: expect.objectContaining({ ruleBehavior: 'deny' }),
        }),
      );
    }
  });

  it('a BashResize deny rule wins over its stamped allow', async () => {
    const result = await resizeChecker.check(
      { pid: 1234, cols: 120, rows: 40 },
      checkContext(BASH_RESIZE_TOOL_NAME, {
        deny: { userSettings: [BASH_RESIZE_TOOL_NAME] },
      }),
    );

    expect(result.kind).toBe('deny');
    if (result.kind === 'deny') {
      expect(result.extra?.denialReason?.attribution).toEqual(
        expect.objectContaining({
          type: 'rule',
          rule: expect.objectContaining({ ruleBehavior: 'deny' }),
        }),
      );
    }
  });
});
