/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { evaluateToolCall, rewritePathArgs } from './speculationToolGate.js';
import { OverlayFs } from './overlayFs.js';
import { ToolNames } from '../tools/tool-names.js';
import { ApprovalMode } from '../config/config.js';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割: packages/core/src/followup/speculationToolGate.ts の単体テスト。
// ツールゲートは、先行実行（speculation）中のツール呼び出しごとに次の 3 つのどれかを返す:
//   - 'allow': 安全な読み取り専用ツール → そのまま実行
//   - 'redirect': 書き込みツール → OverlayFs へ書き込み先を差し替えて実行（承認モードが自動編集を許す場合のみ）
//   - 'boundary': 先行実行をそこで打ち切る（ユーザーの確認が必要・外部通信・未知のツールなど）
// 先行実行は通常の権限確認フローを経由しないため、ユーザーの同意なしに危険な操作をしないための安全装置。
// 呼び出し元: packages/core/src/followup/speculation.ts の runSpeculativeLoop()（evaluateToolCall / rewritePathArgs）。

// 【補足】各テストで一時ディレクトリを作業ディレクトリとし、その上に OverlayFs を作る。
describe('speculationToolGate', () => {
  let testDir: string;
  let overlayFs: OverlayFs;

  beforeEach(async () => {
    testDir = join(tmpdir(), `gate-test-${randomUUID().slice(0, 8)}`);
    await mkdir(testDir, { recursive: true });
    overlayFs = new OverlayFs(testDir);
  });

  afterEach(async () => {
    await overlayFs.cleanup();
    await rm(testDir, { recursive: true, force: true });
  });

  // 【補足】読み取り専用ツール（read_file / grep / glob / ls / lsp）は、最も保守的な DEFAULT モードでも 'allow'。
  describe('SAFE_READ_ONLY_TOOLS', () => {
    it.each([
      ToolNames.READ_FILE,
      ToolNames.GREP,
      ToolNames.GLOB,
      ToolNames.LS,
      ToolNames.LSP,
    ])('allows %s', async (toolName) => {
      const result = await evaluateToolCall(
        toolName,
        {},
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('allow');
    });
  });

  // 【補足】書き込みツール（edit / write_file）は、承認モードが自動編集を許す AUTO_EDIT / AUTO / YOLO では 'redirect'
  // （オーバーレイへ書く）、DEFAULT / PLAN では 'boundary'（ユーザーの同意なしに書き込まない）。
  describe('WRITE_TOOLS', () => {
    it('redirects edit in auto-edit mode', async () => {
      const result = await evaluateToolCall(
        ToolNames.EDIT,
        {},
        overlayFs,
        ApprovalMode.AUTO_EDIT,
      );
      expect(result.action).toBe('redirect');
    });

    it('redirects write_file in yolo mode', async () => {
      const result = await evaluateToolCall(
        ToolNames.WRITE_FILE,
        {},
        overlayFs,
        ApprovalMode.YOLO,
      );
      expect(result.action).toBe('redirect');
    });

    it('redirects edit in auto mode', async () => {
      const result = await evaluateToolCall(
        ToolNames.EDIT,
        {},
        overlayFs,
        ApprovalMode.AUTO,
      );
      expect(result.action).toBe('redirect');
    });

    it('redirects write_file in auto mode', async () => {
      const result = await evaluateToolCall(
        ToolNames.WRITE_FILE,
        {},
        overlayFs,
        ApprovalMode.AUTO,
      );
      expect(result.action).toBe('redirect');
    });

    it('hits boundary for edit in default mode', async () => {
      const result = await evaluateToolCall(
        ToolNames.EDIT,
        {},
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('boundary');
    });

    it('hits boundary for write_file in plan mode', async () => {
      const result = await evaluateToolCall(
        ToolNames.WRITE_FILE,
        {},
        overlayFs,
        ApprovalMode.PLAN,
      );
      expect(result.action).toBe('boundary');
    });
  });

  // 【補足】シェルツールはコマンド内容で判定する。シェル AST 解析（utils/shellAstParser.ts）で読み取り専用と
  // 判定できたコマンド（ls -la）だけ 'allow'。破壊的なコマンド、安全性が判定できないコマンド（python -c など）、
  // 空コマンドはいずれも 'boundary'（疑わしきは実行しない）。
  describe('SHELL', () => {
    it('allows read-only shell commands', async () => {
      const result = await evaluateToolCall(
        ToolNames.SHELL,
        { command: 'ls -la' },
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('allow');
    });

    it('hits boundary for non-read-only shell commands', async () => {
      const result = await evaluateToolCall(
        ToolNames.SHELL,
        { command: 'rm -rf /' },
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('boundary');
    });

    it('hits boundary when shell safety is unknown', async () => {
      const result = await evaluateToolCall(
        ToolNames.SHELL,
        { command: "python -c 'print(1)'" },
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('boundary');
    });

    it('hits boundary for empty command', async () => {
      const result = await evaluateToolCall(
        ToolNames.SHELL,
        { command: '' },
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('boundary');
    });
  });

  // 【補足】サブエージェント起動・スキル・TODO/メモリ書き込み・ユーザーへの質問・プランモード切替・
  // Web アクセスなど、副作用やユーザーとの対話・外部通信を伴うツールは常に 'boundary'。
  describe('BOUNDARY_TOOLS', () => {
    it.each([
      ToolNames.AGENT,
      ToolNames.SKILL,
      ToolNames.TODO_WRITE,
      ToolNames.MEMORY,
      ToolNames.ASK_USER_QUESTION,
      ToolNames.EXIT_PLAN_MODE,
      ToolNames.ENTER_PLAN_MODE,
      ToolNames.TEAM_PLAN_APPROVAL,
      ToolNames.WEB_FETCH,
      ToolNames.WEB_SEARCH,
    ])('hits boundary for %s', async (toolName) => {
      const result = await evaluateToolCall(
        toolName,
        {},
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('boundary');
    });
  });

  // 【補足】一覧に無いツール（MCP サーバー提供のツール等）は安全性が分からないため 'boundary'、
  // 理由（reason）は 'unknown_tool:<ツール名>' 形式になる（許可リスト方式＝デフォルト拒否）。
  describe('unknown tools', () => {
    it('hits boundary for unknown tool names', async () => {
      const result = await evaluateToolCall(
        'mcp_custom_tool',
        {},
        overlayFs,
        ApprovalMode.DEFAULT,
      );
      expect(result.action).toBe('boundary');
      expect(result.reason).toContain('unknown_tool');
    });
  });

  // 【補足】rewritePathArgs(): 'redirect' 判定のツールの引数に含まれるパス（file_path / filePath / path のいずれか）を
  // オーバーレイ上のパス（一時ディレクトリ qwen-speculation 配下）にその場で書き換える。パス引数が無ければ何もしない。
  describe('rewritePathArgs', () => {
    it('rewrites file_path argument', async () => {
      const filePath = join(testDir, 'src', 'app.ts');
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(filePath, 'content');

      const args: Record<string, unknown> = { file_path: filePath };
      await rewritePathArgs(args, overlayFs);

      expect(args['file_path']).not.toBe(filePath);
      expect(String(args['file_path'])).toContain('qwen-speculation');
    });

    it('rewrites filePath argument (camelCase)', async () => {
      const filePath = join(testDir, 'file.ts');
      await writeFile(filePath, 'content');

      const args: Record<string, unknown> = { filePath };
      await rewritePathArgs(args, overlayFs);

      expect(args['filePath']).not.toBe(filePath);
    });

    it('does nothing when no path arguments present', async () => {
      const args: Record<string, unknown> = { command: 'ls' };
      await rewritePathArgs(args, overlayFs);

      expect(args['command']).toBe('ls');
    });

    it('rewrites path argument', async () => {
      const filePath = join(testDir, 'dir', 'file.ts');
      await mkdir(join(testDir, 'dir'), { recursive: true });
      await writeFile(filePath, 'content');

      const args: Record<string, unknown> = { path: filePath };
      await rewritePathArgs(args, overlayFs);

      expect(String(args['path'])).toContain('qwen-speculation');
    });
  });

  // 【補足】読み取りツールも、先行実行中に書き込んだ（オーバーレイにある）ファイルならオーバーレイ側を読むよう
  // evaluateToolCall が引数を書き換えること。書き込んでいないファイルは実パスのまま。
  // これにより先行実行中のエージェントは「自分が編集した後の内容」を一貫して読める。
  describe('read path resolution through overlay', () => {
    it('resolves read tool path to overlay after a write', async () => {
      const filePath = join(testDir, 'src', 'app.ts');
      await mkdir(join(testDir, 'src'), { recursive: true });
      await writeFile(filePath, 'original');

      // First: redirect a write (puts file in overlay)
      //
      // 日本語
      // まず書き込み先を変更し、ファイルをオーバーレイに置きます。
      await overlayFs.redirectWrite(filePath);

      // Then: evaluate a read tool — path should be resolved to overlay
      //
      // 日本語
      // 次に読み取りツールを判定します。対象のパスはオーバーレイに解決されるはずです。
      const args: Record<string, unknown> = { file_path: filePath };
      const result = await evaluateToolCall(
        ToolNames.READ_FILE,
        args,
        overlayFs,
        ApprovalMode.DEFAULT,
      );

      expect(result.action).toBe('allow');
      // The file_path arg should now point to the overlay
      //
      // 日本語
      // 引数 file_path はオーバーレイを指すはずです。
      expect(String(args['file_path'])).toContain('qwen-speculation');
      expect(String(args['file_path'])).not.toBe(filePath);
    });

    it('does not resolve read path when file was not written to overlay', async () => {
      const filePath = join(testDir, 'untouched.ts');
      await writeFile(filePath, 'content');

      const args: Record<string, unknown> = { file_path: filePath };
      await evaluateToolCall(
        ToolNames.READ_FILE,
        args,
        overlayFs,
        ApprovalMode.DEFAULT,
      );

      // Path should remain unchanged
      //
      // 日本語
      // パスはそのままのはずです。
      expect(args['file_path']).toBe(filePath);
    });
  });
});
