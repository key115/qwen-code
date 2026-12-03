/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

// 【補足】このファイルの役割: Edit ツール（packages/core/src/tools/edit.ts）の単体テスト。
// Edit ツールはモデルが old_string → new_string の文字列置換（old_string が空なら新規作成）を行うツールで、
// このテストは一時ディレクトリに本物のファイルを書き、本物のファイルシステムサービス・権限マネージャー・
// FileReadCache を使って次の観点を検証する:
// - Unicode エスケープ（\uXXXX）と実文字の取り違えを安全に回復する仕組み（Unicode escape recovery）
// - 空白・引用符などの曖昧一致（fuzzy match）での置換範囲、一致件数の検証、replace_all
// - 事前 Read の強制（prior-read enforcement）: モデルが読んでいない/読んだ後に変更されたファイルへの書き込み拒否と、
//   安全な場合の自動回復（stale recovery）
// - 確認ダイアログ、承認モード、ユーザーによる修正、エンコーディング・BOM・改行コードの保持
// - プロジェクトメモリやチームメモリなど特別な書き込み先の扱い、テレメトリ用の diffStat
// 【補足】vi.hoisted() で作った変数は、ファイル先頭へ巻き上げられる vi.mock() のファクトリ内からも参照できる。
// - mockGenerateJson: LLM クライアントの generateJson のモック（LLM による補正処理を呼ばせないため）
// - mockRecoveryDebug: 'EDIT_PRIOR_READ' タグのデバッグログだけを差し替えて、回復処理のログ出力を検証する
const mockGenerateJson = vi.hoisted(() => vi.fn());
const mockRecoveryDebug = vi.hoisted(() => vi.fn());
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return tag === 'EDIT_PRIOR_READ'
        ? { ...logger, debug: mockRecoveryDebug }
        : logger;
    },
  };
});

// 【補足】外部エディタでの差分表示（openDiff）とテレメトリ送信（logFileOperation）はテストでは不要なのでモックにする。
vi.mock('../utils/editor.js', () => ({
  openDiff: vi.fn(),
}));

vi.mock('../telemetry/loggers.js', () => ({
  logFileOperation: vi.fn(),
}));

import type { Mock } from 'vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { EditToolParams } from './edit.js';
import { applyReplacement, EditTool } from './edit.js';
import type { FileDiff } from './tools.js';
import { ToolErrorType } from './tool-error.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { getAutoMemoryRoot } from '../memory/paths.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import type { TextFileIo } from '../services/fileSystemService.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import {
  canonicalWorktreePath,
  grantUnattendedFixes,
  openBackgroundFix,
  recordConfirmedWatch,
  recordWatchTask,
  resetUnattendedFixGrantsForTests,
} from './autofix-pr-grants.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
// eslint-disable-next-line import/no-internal-modules -- Static regression data, not a module implementation.
import replayCases from './fixtures/edit-stale-recovery.json' with { type: 'json' };

// 【補足】edit-stale-recovery.json は「古い Read からの回復」の回帰テスト用データ（後半の replay テストで使う）。
// `with { type: 'json' }` は JSON モジュールを import するための import 属性（ESM の構文）。

// 【補足】以下はテスト用の小さなヘルパー:
// - readText: ファイル内容を UTF-8 で読む
// - edit: EditToolParams を短く作る（old_string / new_string の既定は 'old' / 'new'）
// - modelDiffStat: ユーザー修正なし（user_* が全て 0）の diffStat 期待値を作る
const readText = (filePath: string) => fs.readFileSync(filePath, 'utf8');

const edit = (
  file_path: string,
  old_string = 'old',
  new_string = 'new',
  extra: Partial<EditToolParams> = {},
): EditToolParams => ({ file_path, old_string, new_string, ...extra });

/** A model-only diffStat: [added lines, removed lines, added chars, removed chars]. */
// （モデルのみの diffStat: [追加行数, 削除行数, 追加文字数, 削除文字数]）
const modelDiffStat = (
  addedLines: number,
  removedLines: number,
  addedChars: number,
  removedChars: number,
) => ({
  model_added_lines: addedLines,
  model_removed_lines: removedLines,
  model_added_chars: addedChars,
  model_removed_chars: removedChars,
  user_added_lines: 0,
  user_removed_lines: 0,
  user_added_chars: 0,
  user_removed_chars: 0,
});

describe('EditTool', () => {
  let tool: EditTool;
  let tempDir: string;
  let rootDir: string;
  let mockConfig: Config;
  let llmClient: any;
  let baseLlmClient: any;
  let fileReadCache: FileReadCache;
  let mockFileHistoryService: { trackEdit: ReturnType<typeof vi.fn> };
  let fsService: StandardFileSystemService;

  // 【補足】各テストの準備: 一時ディレクトリ配下の root をワークスペース（プロジェクトルート）とし、
  // 本物の PermissionManager（ルールなし）・FileReadCache・StandardFileSystemService を使う。
  // Config は EditTool が参照するメソッドだけを持つ大きなスタブ（`as unknown as Config` で型を合わせる）。
  // ファイル履歴サービス（trackEdit）はモックにして、「書き込みが行われたか」の判定に使う。
  beforeEach(() => {
    vi.restoreAllMocks();
    mockRecoveryDebug.mockClear();
    vi.unstubAllEnvs();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-tool-test-'));
    rootDir = path.join(tempDir, 'root');
    fs.mkdirSync(rootDir);
    fileReadCache = new FileReadCache();
    mockFileHistoryService = { trackEdit: vi.fn() };
    fsService = new StandardFileSystemService();
    llmClient = { generateJson: mockGenerateJson };
    baseLlmClient = { generateJson: vi.fn() };

    const permissionManager = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => undefined,
      getPermissionsDeny: () => undefined,
      getProjectRoot: () => rootDir,
      getCwd: () => rootDir,
    });
    permissionManager.initialize();
    mockConfig = {
      storage: {
        getProjectTempDir: () => path.join(tempDir, 'project-temp'),
        getProjectDir: () => path.join(tempDir, 'project'),
        getUserSkillsDirs: () => [path.join(tempDir, 'skills')],
        getWorkflowRunsDir: () => path.join(tempDir, 'workflow-runs'),
      },
      getPlansDir: () => path.join(tempDir, 'plans'),
      getPermissionManager: () => permissionManager,
      getLlmClient: vi.fn().mockReturnValue(llmClient),
      getBaseLlmClient: vi.fn().mockReturnValue(baseLlmClient),
      getTargetDir: () => rootDir,
      getProjectRoot: () => rootDir,
      getApprovalMode: vi.fn(),
      setApprovalMode: vi.fn(),
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileSystemService: () => fsService,
      getIdeMode: () => false,
      getApiKey: () => 'test-api-key',
      getModel: () => 'test-model',
      getSandbox: () => false,
      getDebugMode: () => false,
      getQuestion: () => undefined,
      getFullContext: () => false,
      getToolDiscoveryCommand: () => undefined,
      getToolCallCommand: () => undefined,
      getMcpServerCommand: () => undefined,
      getMcpServers: () => undefined,
      getUserAgent: () => 'test-agent',
      getUserMemory: () => '',
      setUserMemory: vi.fn(),
      getMemoryFileCount: () => 0,
      setMemoryFileCount: vi.fn(),
      getToolRegistry: () => ({}) as any, // Minimal mock for ToolRegistry （ToolRegistry の最小限のモック）
      getDefaultFileEncoding: vi.fn().mockReturnValue('utf-8'),
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: vi.fn().mockReturnValue(false),
      getFileHistoryService: () => mockFileHistoryService,
      isRecordArtifactEnabled: vi.fn().mockReturnValue(false),
    } as unknown as Config;

    // Default to not skipping confirmation
    // 既定では確認を省略しない（承認モードを DEFAULT にする）
    (mockConfig.getApprovalMode as Mock).mockClear();
    (mockConfig.getApprovalMode as Mock).mockReturnValue(ApprovalMode.DEFAULT);

    tool = new EditTool(mockConfig);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * Simulate the model having read `filePath` earlier in the session so
   * prior-read enforcement does not reject the edit. Tests of pure Edit
   * behaviour (diffing, encoding, replace_all, etc.) call this after writing
   *
   * 日本語
   * セッション内でモデルが以前に `filePath` を読んだ状態を再現し、事前 Read の強制で編集が拒否されないようにする。
   * Edit そのものの振る舞い（差分、エンコーディング、replace_all など）のテストは、フィクスチャファイルを
   * 書いた後、`tool.execute` を呼ぶ前にこれを呼ぶ。
   * 【補足】full は「ファイル全体を読んだか」、cacheable は読み取り結果をキャッシュ可能か。
   * stats（更新時刻・サイズ等）を記録しておくことで、後でファイルが変更されたかを判定できる。
   * the fixture file and before invoking `tool.execute`.
   */
  function seedPriorRead(filePath: string, full = true, cacheable = true) {
    const stats = fs.statSync(filePath);
    fileReadCache.recordRead(filePath, stats, { full, cacheable });
    return stats;
  }

  /** Writes the fixture file and seeds a prior full read of it. */
  // （フィクスチャファイルを書き、それを全体読み込み済みの状態にする）
  function seedFile(filePath: string, content: string) {
    fs.writeFileSync(filePath, content, 'utf8');
    seedPriorRead(filePath);
  }

  // 【補足】run: build → execute を一度に行う。confirm: 確認ダイアログの内容を取得する。
  // autoEditOnce: 次の 1 回だけ承認モードを AUTO_EDIT（編集は自動承認）にする。
  const run = (params: EditToolParams) =>
    tool.build(params).execute(new AbortController().signal);
  const confirm = (params: EditToolParams) =>
    tool.build(params).getConfirmationDetails(new AbortController().signal);
  const autoEditOnce = () =>
    (mockConfig.getApprovalMode as Mock).mockReturnValueOnce(
      ApprovalMode.AUTO_EDIT,
    );

  // 【補足】Unicode エスケープ回復のテスト群。モデルはファイル中の `\u4f60\u597d`（エスケープ表記）を
  // 実文字 '你好' として old_string に書いてくる（またはその逆）ことがある。Edit ツールはこの食い違いを
  // 吸収して一致させ、置換後もファイル側の表記（エスケープか実文字か、大文字/小文字の 16 進）を保つ。
  // ただし、エスケープの途中で分割される・二重バックスラッシュ（\\u は文字通りのバックスラッシュ）を
  // 誤解釈する・置換結果が隣接文字と結合して別のエスケープになる、といった危険なケースは回復せず
  // 「見つからない（EDIT_NO_OCCURRENCE_FOUND）」で拒否し、ファイルを一切変えないことを確認する。
  // getModifyContext().getProposedContent() はユーザーが外部エディタで修正する際の提案内容で、
  // 実際の書き込み結果と一致すること（プレビューと実際がずれないこと）も合わせて検証している。
  describe('Unicode escape recovery', () => {
    it.each([
      ['你好', String.raw`\u4f60\u597d`, String.raw`\u518d\u89c1`, '再见'],
      [String.raw`\u4f60\u597d`, '你好', '再见', String.raw`\u518d\u89c1`],
      [String.raw`\u4F60\u597D`, '你好', '你们', String.raw`\u4F60\u4EEC`],
    ])(
      // 【補足】[ディスク上の表記, old_string, new_string, 期待される結果] の組。
      // ディスクが実文字ならエスケープで書かれた new_string も実文字に、ディスクがエスケープなら
      // 実文字で書かれた new_string もエスケープ（元の大文字/小文字の 16 進表記）にして書き込む。
      'edits %j and preserves its Unicode representation',
      async (disk, old, next, expected) => {
        const filePath = path.join(rootDir, 'unicode.txt');
        seedFile(filePath, `label = "${disk}";\n`);
        const params = edit(
          filePath,
          `label = "${old}";`,
          `label = "${next}";`,
        );

        expect(
          await tool
            .getModifyContext(new AbortController().signal)
            .getProposedContent(params),
        ).toBe(`label = "${expected}";\n`);
        expect(readText(filePath)).toBe(`label = "${disk}";\n`);
        const result = await run(params);

        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe(`label = "${expected}";\n`);
        expect(mockFileHistoryService.trackEdit).toHaveBeenCalledOnce();
      },
    );

    it.each([false, true])(
      // 【補足】ファイル内に同じ文字列が「実文字」と「エスケープ」の 2 通りで存在する場合、どちらを
      // 置換すべきか曖昧なので拒否する。
      'rejects different equivalent representations with replace_all=%s',
      async (replaceAll) => {
        const filePath = path.join(rootDir, 'ambiguous.txt');
        const content = '你好\n' + String.raw`\u4F60\u597D` + '\n';
        seedFile(filePath, content);

        const result = await run(
          edit(filePath, String.raw`\u4f60\u597d`, '再见', {
            replace_all: replaceAll,
          }),
        );

        expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
        expect(readText(filePath)).toBe(content);
        expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      // 【補足】回復後の候補が複数ある場合も、通常どおり「一致件数が 1 件であること」の検証が働くことを確認する
      // （replace_all なら全て置換、そうでなければ件数不一致エラー）。
      'retains identical-candidate uniqueness with replace_all=%s',
      async (replaceAll) => {
        const filePath = path.join(rootDir, 'repeated-unicode.txt');
        const content = '你好\n你好\n';
        seedFile(filePath, content);

        const result = await run(
          edit(filePath, String.raw`\u4f60\u597d`, String.raw`\u518d\u89c1`, {
            replace_all: replaceAll,
          }),
        );

        if (replaceAll) {
          expect(result.error).toBeUndefined();
          expect(readText(filePath)).toBe('再见\n再见\n');
        } else {
          expect(result.error?.type).toBe(
            ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
          );
          expect(readText(filePath)).toBe(content);
          expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
        }
      },
    );

    it.each([false, true])(
      // 【補足】`\\u4f60` は「バックスラッシュ文字 + u4f60」であり Unicode エスケープではない。
      // こうした保護すべき部分を含む場合は回復しない。
      'rejects protected canonical substrings with replace_all=%s',
      async (replaceAll) => {
        const filePath = path.join(rootDir, 'protected-unicode.txt');
        const content =
          String.raw`\u4f60\u597d` + '\n' + String.raw`\\u4f60\u597d` + '\n';
        seedFile(filePath, content);

        const result = await run(
          edit(filePath, '你好', '再见', { replace_all: replaceAll }),
        );

        expect(readText(filePath)).toBe(content);
        expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
        expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
      },
    );

    // 【補足】old_string がそのまま（完全一致で）見つかる場合は回復処理を使わず、new_string もデコードせずに書く。
    it('gives an exact match priority without decoding the replacement', async () => {
      const filePath = path.join(rootDir, 'exact-unicode.txt');
      const escaped = String.raw`\u4f60\u597d`;
      const next = String.raw`\u518d\u89c1`;
      seedFile(filePath, `${escaped}\n你好\n`);

      const result = await run(edit(filePath, '你好', next));

      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe(`${escaped}\n${next}\n`);
    });

    it('rejects overlapping protected canonical substrings', async () => {
      const filePath = path.join(rootDir, 'overlapping-unicode.txt');
      const content = String.raw`\\u4f60\u4f60\u4f60`;
      seedFile(filePath, content);

      const result = await run(
        edit(filePath, '你你', '再见', { replace_all: true }),
      );

      expect(readText(filePath)).toBe(content);
      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
      expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
    });

    // 【補足】置換文字列中の `\\u`（文字通りのバックスラッシュ）や `$&` `$$`（String.replace の特殊パターン）が
    // 解釈されずにそのまま書かれることを確認する。
    it('preserves doubled backslashes and literal dollar replacements', async () => {
      const filePath = path.join(rootDir, 'escaped-replacement.txt');
      seedFile(filePath, '你好\n');
      const next = String.raw`\u518d\u89c1 \\u4f60 \n \u0022 $& $$`;

      const result = await run(edit(filePath, String.raw`\u4f60\u597d`, next));

      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe(
        String.raw`再见 \\u4f60 \n \u0022 $& $$` + '\n',
      );
    });

    it('recovers text immediately after a completed backslash pair', async () => {
      const filePath = path.join(rootDir, 'paired-backslash.txt');
      const content = String.raw`{"p": "C:\\share\u4f60\u597d"}`;
      const expected = String.raw`{"p": "C:\\client\u4f60\u597d"}`;
      seedFile(filePath, content);
      const params = edit(filePath, 'share你好', 'client你好');

      expect(
        await tool
          .getModifyContext(new AbortController().signal)
          .getProposedContent(params),
      ).toBe(expected);
      expect(readText(filePath)).toBe(content);

      const result = await run(params);

      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe(expected);
      expect(mockFileHistoryService.trackEdit).toHaveBeenCalledOnce();
    });

    // 【補足】曖昧一致（行末空白の違いを無視）で、インデント付きの別の行を誤って置換しないこと
    // （行全体の境界で一致させること）を、エディタ用の提案内容で確認する。
    it('keeps whole-line matching boundaries in editor proposals', async () => {
      const filePath = path.join(rootDir, 'fuzzy-proposal.txt');
      const content = ' const x = 1 \nfoo\nconst x = 1 \nbar\n';
      seedFile(filePath, content);

      const proposed = await tool
        .getModifyContext(new AbortController().signal)
        .getProposedContent(edit(filePath, 'const x = 1\n', 'replacement\n'));

      expect(proposed).toBe(' const x = 1 \nfoo\nreplacement\nbar\n');
      expect(readText(filePath)).toBe(content);
    });

    // 【補足】old_string の一致範囲がエスケープシーケンス（\u4f60, \x41, \n, \u{...} など）の途中で切れる場合は
    // 回復しない。途中で切ると壊れたエスケープが残るため。
    it.each([
      [String.raw`{"a": "\u4f60\u597d\u518d"}`, '你好\\'],
      [String.raw`\u4f60\u4f60`, '60你'],
      ['你好\\\\', String.raw`\u4f60\u597d` + '\\'],
      [String.raw`a\n\u4f60\u597d`, 'n你好'],
      [String.raw`\u4f60\u597d\t`, '你好\\'],
      [String.raw`/\s\u4f60\u597d/`, 's你好'],
      [String.raw`a\x41\u4f60\u597d`, '41你好'],
      [String.raw`x = "\u4f60\x41";`, '你\\'],
      [String.raw`a\u{4f60}\u4f60\u597d`, 'f60}你好'],
      [String.raw`x\u{1F600}\u4f60`, '1F600}你'],
      [String.raw`a\u{4f60}\u4f60\u597d`, '}你好'],
    ])('refuses recovery that splits an escape in %j', async (content, old) => {
      const filePath = path.join(rootDir, 'partial-escape.txt');
      seedFile(filePath, content);
      const params = edit(filePath, old, 'X');

      const proposed = await tool
        .getModifyContext(new AbortController().signal)
        .getProposedContent(params);
      const result = await run(params);

      expect(proposed).toBe(content);
      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
      expect(readText(filePath)).toBe(content);
      expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
    });

    it.each([
      [String.raw`p = "\u4f60\u597d";`, '你好', 'C:\\路径'],
      [String.raw`{"a": "\u4f60\u597d\n"}`, '你好', 'X\\'],
      [String.raw`\u4f60\u597d`, '你', 'C:\\'],
      [String.raw`\u4f60;\u4f60\n`, '你', 'X\\'],
      [String.raw`{"a": "\u4f60"}`, '你', 'C:\\'],
      [String.raw`x = \u4f60north;`, '你', 'X\\'],
      [String.raw`\u4f60test`, '你', 'X\\'],
    ])(
      // 【補足】置換後の文字列が隣の文字とくっついて新しいエスケープになってしまうケース
      // （例: 末尾のバックスラッシュ + 後続の 'n' → '\n'）は、意味が変わるため拒否する。
      'refuses replacement escape fusion in %j',
      async (content, old, next) => {
        const filePath = path.join(rootDir, 'replacement-escape.txt');
        seedFile(filePath, content);
        const params = edit(filePath, old, next, { replace_all: true });

        const proposed = await tool
          .getModifyContext(new AbortController().signal)
          .getProposedContent(params);
        const result = await run(params);

        expect(proposed).toBe(content);
        expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
        expect(readText(filePath)).toBe(content);
        expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
      },
    );

    // 【補足】非常に大きな回復対象（4,000 文字）でも、正規表現エンジンのエラー（スタック溢れ等）を起こさず、
    // 安全に「見つからない」として拒否することを確認する。
    it('refuses a large Unicode recovery without an engine error', async () => {
      const filePath = path.join(rootDir, 'large-unicode.txt');
      const old = '你'.repeat(4_000);
      const content = String.raw`\u4f60`.repeat(4_000);
      seedFile(filePath, content);
      const params = edit(filePath, old, 'X');

      const proposed = await tool
        .getModifyContext(new AbortController().signal)
        .getProposedContent(params);
      const result = await run(params);

      expect(proposed).toBe(content);
      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
      expect(readText(filePath)).toBe(content);
      expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
    });

    // 【補足】一致しない場合のエディタ提案内容は元の内容そのまま（CRLF と LF が混在していても変えない）。
    it('preserves mixed line endings when a proposal cannot match', async () => {
      const filePath = path.join(rootDir, 'mixed-proposal.txt');
      const content = 'first\r\nsecond\n';
      seedFile(filePath, content);

      const proposed = await tool
        .getModifyContext(new AbortController().signal)
        .getProposedContent(edit(filePath, 'missing', 'replacement'));

      expect(proposed).toBe(content);
      expect(readText(filePath)).toBe(content);
    });

    it.each([
      ['\n', false],
      ['\r\n', false],
      ['\n', true],
      ['\r\n', true],
    ])(
      // 【補足】削除（new_string が空）で、提案内容と実際の書き込み結果が一致することを、改行コード（LF/CRLF）と
      // スコープ付き I/O（textFileIo: 実行環境側の排他的なファイル I/O）の有無の組み合わせで確認する。
      // scoped が true のときは fsService に textFileIo のモック（inspect / withMutation）を差し込む。
      'matches deletion proposal/write for %j with scoped I/O=%s',
      async (eol, scoped) => {
        const filePath = path.join(rootDir, 'unicode-deletion.txt');
        seedFile(filePath, String.raw`\u4f60\u597d` + `${eol}next${eol}`);
        if (scoped) {
          const io: TextFileIo = {
            inspect: vi.fn(async () => ({
              kind: 'file' as const,
              response: await fsService.readTextFile({ path: filePath }),
              stats: fs.statSync(filePath),
            })),
            withMutation: async (_path, signal, operation) =>
              operation({
                original: await io.inspect(filePath, signal),
                write: async (params) => {
                  await fsService.writeTextFile(params);
                  return fs.statSync(filePath);
                },
              }),
          };
          Object.assign(fsService, { textFileIo: io });
        }
        const params = edit(filePath, '你好', '');

        const proposed = await tool
          .getModifyContext(new AbortController().signal)
          .getProposedContent(params);
        const result = await run(params);

        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe(`next${eol}`);
        expect(proposed).toBe(readText(filePath));
      },
    );
  });

  // 【補足】曖昧一致（行末の空白などを無視した一致）と末尾改行の境界に関するテスト群。
  // 曖昧一致で置換するとき、一致した行以外（インデント付きの似た行、長い行の先頭部分、空行など）を
  // 書き換えないこと、replace_all の有無にかかわらず同じ結果になることを確認する。
  describe('fuzzy trailing-newline boundaries', () => {
    it.each(
      [
        {
          name: 'primary fuzzy match beside an indented line',
          content: ' const x = 1 \nfoo\n\nconst x = 1 \n\nafter\n',
          oldString: 'const x = 1\n',
          newString: 'replacement\n',
          expected: ' const x = 1 \nfoo\n\nreplacement\n\nafter\n',
        },
        {
          name: 'fallback fuzzy match beside an indented line',
          content: ' const x = 1 \nfoo\nconst x = 1 \nbar\n',
          oldString: 'const x = 1\n',
          newString: 'replacement\n',
          expected: ' const x = 1 \nfoo\nreplacement\nbar\n',
        },
        {
          name: 'fuzzy EOF match beside an indented line',
          content: ' const x = 1 \nfoo\nconst x = 1 ',
          oldString: 'const x = 1\n',
          newString: 'replacement\n',
          expected: ' const x = 1 \nfoo\nreplacement',
        },
        {
          name: 'fuzzy EOF deletion beside an indented newline suffix',
          content: ' a \nx\na ',
          oldString: 'a\n',
          newString: '',
          expected: ' a \nx\n',
        },
        {
          name: 'fuzzy match beside a longer line prefix',
          content: 'const x = 1 extra\nconst x = 1 \n',
          oldString: 'const x = 1  ',
          newString: 'replacement',
          expected: 'const x = 1 extra\nreplacement\n',
        },
        {
          name: 'multiline fuzzy match beside an indented block',
          content:
            ' const x = 1 \nnext \nother\nconst x = 1 \nnext \n\nafter\n',
          oldString: 'const x = 1\nnext\n',
          newString: 'replacement\n',
          expected: ' const x = 1 \nnext \nother\nreplacement\n\nafter\n',
        },
        {
          name: 'multiline fuzzy match beside a longer final line',
          content: 'first \nsecond extra\nx\nfirst \nsecond \ny\n',
          oldString: 'first\nsecond\n',
          newString: 'replacement\n',
          expected: 'first \nsecond extra\nx\nreplacement\ny\n',
        },
        {
          name: 'overlapping blank-line fuzzy match',
          content: 'x\n\n\n',
          oldString: '\n \n',
          newString: 'replacement\n',
          expected: 'x\nreplacement\n',
        },
        {
          name: 'fuzzy replacement with literal dollar sequences',
          content: ' const x = 1 \nfoo\n\nconst x = 1 \n\nafter\n',
          oldString: 'const x = 1\n',
          newString: "$& $` $' $$\n",
          expected: " const x = 1 \nfoo\n\n$& $` $' $$\n\nafter\n",
        },
      ].flatMap((testCase) =>
        [false, true].map((replaceAll) => ({ ...testCase, replaceAll })),
      ),
    )(
      // 【補足】上の各ケースを replace_all=false/true の両方で実行する（flatMap で組み合わせを生成）。
      // テスト名の $name / $replaceAll はオブジェクトのプロパティで置き換えられる。
      'preserves unmatched lines during $name (all: $replaceAll)',
      async (testCase) => {
        const filePath = path.join(rootDir, 'scoped-fuzzy-match.txt');
        seedFile(filePath, testCase.content);

        const result = await run(
          edit(filePath, testCase.oldString, testCase.newString, {
            replace_all: testCase.replaceAll,
          }),
        );

        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe(testCase.expected);
        expect(mockFileHistoryService.trackEdit).toHaveBeenCalledTimes(1);
      },
    );

    it.each([false, true])(
      // 【補足】一致件数は「行全体として曖昧一致した行」だけを数える（' a ' は数えるが、インデント違いは別扱い）。
      // 2 件一致で replace_all でなければ件数不一致エラーとなり、書き込みは行われない。
      'counts only repeated whole fuzzy lines (all: %s)',
      async (replaceAll) => {
        const content = ' a \nfoo\na \n\na \nb\n';
        const filePath = path.join(rootDir, 'scoped-repeated-lines.txt');
        seedFile(filePath, content);
        const write = vi.spyOn(fsService, 'writeTextFile');

        const result = await run(
          edit(filePath, 'a\n', 'replacement\n', { replace_all: replaceAll }),
        );

        if (replaceAll) {
          expect(result.error).toBeUndefined();
          expect(readText(filePath)).toBe(
            ' a \nfoo\nreplacement\n\nreplacement\nb\n',
          );
          expect(write).toHaveBeenCalledTimes(1);
        } else {
          expect(result.error?.type).toBe(
            ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
          );
          expect(result.llmContent).toContain('Found 2 occurrences');
          expect(readText(filePath)).toBe(content);
          expect(write).not.toHaveBeenCalled();
          expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      ['literal', 'prefix old\nold\n', 'old'],
      ['character-normalized', 'prefix “old”\n“old”\n', '"old"'],
    ])(
      // 【補足】行の途中での一致（文字通り、または “” → "" のような文字正規化での一致）も置換されることを確認する。
      'retains %s mid-line replacements',
      async (_mode, content, oldString) => {
        const filePath = path.join(rootDir, 'mid-line.txt');
        seedFile(filePath, content);

        const result = await run(
          edit(filePath, oldString, 'new', { replace_all: true }),
        );

        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe('prefix new\nnew\n');
      },
    );

    // 【補足】同じ行が 2 回現れる場合（曖昧一致でも文字通りでも）、replace_all なしでは件数不一致で拒否し、書き込まない。
    it.each([
      ['fuzzy', 'a \n\na \nb\n'],
      ['literal', 'a\n\na\nb\n'],
    ])('rejects repeated %s lines without writing', async (_mode, content) => {
      const filePath = path.join(rootDir, 'repeated-lines.txt');
      seedFile(filePath, content);
      const write = vi.spyOn(fsService, 'writeTextFile');

      const result = await run(edit(filePath, 'a\n', 'replacement\n'));

      expect(result.error?.type).toBe(
        ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
      );
      expect(result.llmContent).toContain('Found 2 occurrences');
      expect(readText(filePath)).toBe(content);
      expect(write).not.toHaveBeenCalled();
      expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
    });

    it.each([
      ['fuzzy', 'a \n\na \nb\n'],
      ['literal', 'a\n\na\nb\n'],
    ])(
      // 【補足】replace_all: true を明示すれば両方とも置換される。
      'replaces both repeated %s lines when explicitly enabled',
      async (_mode, content) => {
        const filePath = path.join(rootDir, 'repeated-lines.txt');
        seedFile(filePath, content);

        const result = await run(
          edit(filePath, 'a\n', 'replacement\n', { replace_all: true }),
        );

        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe('replacement\n\nreplacement\nb\n');
      },
    );

    // 【補足】削除・置換時に、前後の空行・空白のみの行・ファイル末尾（EOF）の改行の有無などの周辺内容が
    // 余計に消えたり増えたりしないことを、多数の境界ケースで確認する。
    it.each([
      {
        name: 'deletion before a blank line',
        content: 'before\nremove-me \n\nafter\n',
        oldString: 'remove-me\n',
        newString: '',
        expected: 'before\n\nafter\n',
      },
      {
        name: 'replacement before a blank line',
        content: 'before\nremove-me \n\nafter\n',
        oldString: 'remove-me\n',
        newString: 'replacement\n',
        expected: 'before\nreplacement\n\nafter\n',
      },
      {
        name: 'multiline string replacement',
        content: 'before\nconst value = `first \nsecond`;\n\nafter\n',
        oldString: 'const value = `first\nsecond`;\n',
        newString: 'const value = `replacement`;\n',
        expected: 'before\nconst value = `replacement`;\n\nafter\n',
      },
      {
        name: 'deletion with multiple requested newlines',
        content: 'before\nremove-me \n\n\nafter\n',
        oldString: 'remove-me\n\n',
        newString: '',
        expected: 'before\n\nafter\n',
      },
      {
        name: 'deletion before a whitespace-only line',
        content: 'before\nremove-me \n \nafter\n',
        oldString: 'remove-me\n',
        newString: '',
        expected: 'before\n \nafter\n',
      },
      {
        name: 'deletion at EOF with a newline',
        content: 'before\nremove-me \n',
        oldString: 'remove-me\n',
        newString: '',
        expected: 'before\n',
      },
      {
        name: 'replacement at EOF without a newline',
        content: 'before\nremove-me ',
        oldString: 'remove-me\n',
        newString: 'replacement\n',
        expected: 'before\nreplacement',
      },
      {
        name: 'literal deletion before a blank line',
        content: 'before\nremove-me\n\nafter\n',
        oldString: 'remove-me\n',
        newString: '',
        expected: 'before\n\nafter\n',
      },
      {
        name: 'implicit whole-line deletion without a requested newline',
        content: 'before\nremove-me \n\nafter\n',
        oldString: 'remove-me  ',
        newString: '',
        expected: 'before\n\nafter\n',
      },
    ])('preserves surrounding content during $name', async (testCase) => {
      const filePath = path.join(rootDir, 'newline-boundary.txt');
      seedFile(filePath, testCase.content);

      const result = await run(
        edit(filePath, testCase.oldString, testCase.newString),
      );

      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe(testCase.expected);
    });
  });

  /** An invocation whose calculateEdit aborts `controller`, then throws `error`. */
  // （calculateEdit の中で `controller` を中断し、その後 `error` を投げる呼び出しインスタンスを作る）
  // 【補足】private メソッド calculateEdit を `as any` でスパイして差し替え、計算中に中断が起きた状況を作る。
  // 後半の中断（abort）関連テストで使う。
  const abortingInvocation = (
    fileName: string,
    controller: AbortController,
    error: Error,
  ) => {
    const invocation = tool.build(edit(path.join(rootDir, fileName)));
    const calculateSpy = vi
      .spyOn(invocation as any, 'calculateEdit')
      .mockImplementation(async () => {
        if (!controller.signal.aborted) {
          controller.abort();
        }
        throw error;
      });
    return { invocation, calculateSpy };
  };

  // 【補足】置換の純粋関数 applyReplacement(現在内容, old, new, isNewFile) のテスト群。
  // 特に重要なのは、JavaScript の String.prototype.replace が置換文字列中の `$&` `$'` `` $` `` `$1` `$$` を
  // 特殊パターンとして解釈してしまう問題を回避し、すべて文字通りに書き込むこと。
  // （Java の String.replaceAll でも `$` や `\` が特別扱いされるのと同じ落とし穴）
  describe('applyReplacement', () => {
    const replace = (current: string, oldStr: string, newStr: string) =>
      applyReplacement(current, oldStr, newStr, false);

    it('should return newString if isNewFile is true', () => {
      expect(applyReplacement(null, 'old', 'new', true)).toBe('new');
      expect(applyReplacement('existing', 'old', 'new', true)).toBe('new');
    });

    it('should return newString if currentContent is null and oldString is empty (defensive)', () => {
      expect(applyReplacement(null, '', 'new', false)).toBe('new');
    });

    it('should return empty string if currentContent is null and oldString is not empty (defensive)', () => {
      expect(applyReplacement(null, 'old', 'new', false)).toBe('');
    });

    it('should replace oldString with newString in currentContent', () => {
      expect(replace('hello old world old', 'old', 'new')).toBe(
        'hello new world new',
      );
    });

    it('should return currentContent if oldString is empty and not a new file', () => {
      expect(replace('hello world', '', 'new')).toBe('hello world');
    });

    it('should treat $ literally and not as replacement pattern', () => {
      expect(
        replace(
          "price is $100 and pattern end is ' '",
          'price is $100',
          'price is $200',
        ),
      ).toBe("price is $200 and pattern end is ' '");
    });

    it("should treat $' literally and not as a replacement pattern", () => {
      expect(replace('foo', 'foo', "bar$'baz")).toBe("bar$'baz");
    });

    it('should treat $& literally and not as a replacement pattern', () => {
      expect(replace('hello world', 'hello', '$&-replacement')).toBe(
        '$&-replacement world',
      );
    });

    it('should treat $` literally and not as a replacement pattern', () => {
      expect(replace('prefix-middle-suffix', 'middle', 'new$`content')).toBe(
        'prefix-new$`content-suffix',
      );
    });

    it('should treat $1, $2 capture groups literally', () => {
      expect(replace('test string', 'test', '$1$2replacement')).toBe(
        '$1$2replacement string',
      );
    });

    it('should use replaceAll for normal strings without problematic $ sequences', () => {
      expect(replace('normal text replacement', 'text', 'string')).toBe(
        'normal string replacement',
      );
    });

    it('should handle multiple occurrences with problematic $ sequences', () => {
      expect(replace('foo bar foo baz', 'foo', "test$'end")).toBe(
        "test$'end bar test$'end baz",
      );
    });

    it('should handle complex regex patterns with $ at end', () => {
      expect(
        replace(
          "| select('match', '^[sv]d[a-z]$')",
          "'^[sv]d[a-z]$'",
          "'^[sv]d[a-z]$' # updated",
        ),
      ).toBe("| select('match', '^[sv]d[a-z]$' # updated)");
    });

    it('should handle empty replacement with problematic $ in newString', () => {
      // No replacement because oldStr is not found
      // oldStr が見つからないので置換されない
      expect(replace('test content', 'nothing', "replacement$'text")).toBe(
        'test content',
      );
    });

    it('should handle $$ (escaped dollar) correctly', () => {
      expect(replace('price value', 'value', '$$100')).toBe('price $$100');
    });
  });

  // 【補足】チームメモリ（.qwen/team-memory/ 配下。リポジトリにコミットされ共同作業者全員と共有されるメモリ）への
  // 書き込みに関するテスト群。API キー等の秘密情報を書き込ませないガード、権限判定（常に ask）、
  // /autofix-pr のバックグラウンド修復用 worktree への書き込み時の確認要否を検証する。
  describe('team memory', () => {
    const teamFile = () =>
      path.join(rootDir, '.qwen', 'team-memory', 'feedback', 'x.md');
    // Prior-read enforcement off so the test can edit an existing file directly.
    // 事前 Read の強制をオフにして、テストが既存ファイルを直接編集できるようにする。
    const writeTeamFile = (content: string) => {
      (mockConfig.getFileReadCacheDisabled as Mock).mockReturnValue(true);
      const file = teamFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return file;
    };

    // 【補足】GitHub トークン形式（ghp_ + 36 文字）を含む new_string は、引数検証の段階で拒否される。
    it('blocks a secret written to a team-memory path via new_string', () => {
      expect(
        tool.validateToolParams(
          edit(teamFile(), '', `token = ghp_${'a'.repeat(36)}`),
        ),
      ).toMatch(/shared with all repository collaborators/i);
    });

    it('allows clean content on a team-memory path', () => {
      expect(
        tool.validateToolParams(
          edit(teamFile(), '', 'Use real DBs in integration tests.'),
        ),
      ).toBeNull();
    });

    // 【補足】/autofix-pr のバックグラウンド修復が使う worktree への書き込みは、通常（メインエージェントなど）は
    // ユーザー確認が必要（requiresUserInteraction: true）。ただし、その修復エージェント自身（'fix-agent'）と
    // それが起動した子エージェント（'fix-agent-child'）からの書き込みは確認不要。別のエージェントや
    // worktree 外のパスには影響しない。runWithAgentContext() で「どのエージェントとして実行中か」を設定している。
    // openFixAt() はこのファイル末尾のヘルパーで、無人修復の権限付与とバックグラウンド修復の開始を再現する。
    it("asks the user for a write into a background fix's worktree, but for its own agent", async () => {
      const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-wt-'));
      try {
        await openFixAt(worktree, 'fix-agent');
        const file = path.join(worktree, 'src', 'a.ts');
        expect(
          tool
            .build({ file_path: file, old_string: '', new_string: 'x' })
            .requiresUserInteraction?.(),
        ).toBe(true);
        expect(
          await runWithAgentContext('fix-agent', async () =>
            tool
              .build({ file_path: file, old_string: '', new_string: 'x' })
              .requiresUserInteraction?.(),
          ),
        ).toBe(false);
        // An agent the fix agent started is its own; another agent is not.
        // 修復エージェントが起動したエージェントは自分の一部とみなすが、別のエージェントはそうではない。
        expect(
          await runWithAgentContext('fix-agent-child', async () =>
            tool
              .build({ file_path: file, old_string: '', new_string: 'x' })
              .requiresUserInteraction?.(),
          ),
        ).toBe(false);
        expect(
          await runWithAgentContext('session-agent', async () =>
            tool
              .build({ file_path: file, old_string: '', new_string: 'x' })
              .requiresUserInteraction?.(),
          ),
        ).toBe(true);
        const outside = path.join(path.dirname(worktree), 'elsewhere.ts');
        expect(
          tool
            .build({ file_path: outside, old_string: '', new_string: 'x' })
            .requiresUserInteraction?.(),
        ).toBe(false);
      } finally {
        resetUnattendedFixGrantsForTests();
        fs.rmSync(worktree, { recursive: true, force: true });
      }
    });

    // 【補足】個人用メモリと違い、チームメモリへの書き込みは自動許可されず、常に 'ask'（提案して確認を求める）。
    it('proposes (asks) team writes — never auto-allowed like private memory', async () => {
      const permission = await tool
        .build({ file_path: teamFile(), old_string: '', new_string: 'x' })
        .getDefaultPermission();
      expect(permission).toBe('ask');
    });

    it('blocks a secret assembled across edits (scans full result, not just new_string)', async () => {
      // Existing content holds only the prefix (body < 36 → no match alone).
      // 既存の内容はプレフィックスだけを持つ（本体が 36 文字未満なので、単独では検出されない）。
      const file = writeTeamFile(`ghp_${'a'.repeat(10)}`);
      // new_string has no `ghp_` prefix, so the validate-time scan passes;
      // only the merged result `ghp_` + 36 chars is a real token.
      // new_string には `ghp_` プレフィックスが無いので、引数検証時のスキャンは通る。
      // 置換後の結果（`ghp_` + 36 文字）になって初めて本物のトークンになる。そのため結果全体をスキャンする必要がある。
      const result = await run(edit(file, 'a'.repeat(10), 'a'.repeat(36)));
      expect(JSON.stringify(result)).toMatch(
        /shared with all repository collaborators/i,
      );
    });

    it('reports the pre-existing-secret message and leaves the file untouched', async () => {
      // Seed the on-disk file with a FULL detectable token so currentContent
      // itself trips the scanner — exercises the preExisting branch.
      // ディスク上のファイルに「完全な」検出可能トークンを置き、currentContent 自体がスキャナーに引っかかるようにする
      // ―― 既存の秘密情報（preExisting）用の分岐を通すため。
      const original = `secret = ghp_${'a'.repeat(36)}\nkeep`;
      const file = writeTeamFile(original);
      // Edit a clean line; the committed secret survives in the merged result.
      // 問題の無い行を編集する。コミット済みの秘密情報は置換後の結果にも残る。
      const result = await run(edit(file, 'keep', 'kept'));
      expect(JSON.stringify(result)).toMatch(
        /secret already exists in the current file content/i,
      );
      // The blocked edit must not have written anything.
      // ブロックされた編集は何も書き込んでいてはならない。
      expect(readText(file)).toBe(original);
    });
  });

  // 【補足】引数検証（validateToolParams）のテスト群: 絶対パス必須、ワークスペース外のパスも許可
  // （外部パス対応。権限は別途確認ダイアログで判断）、シェル風にエスケープされたパス（`my\ file.txt`）の復元。
  // Windows ではバックスラッシュがパス区切りなので、エスケープ関連は skipIf で Windows を除外している。
  describe('validateToolParams', () => {
    it('should return null for valid params', () => {
      expect(
        tool.validateToolParams(edit(path.join(rootDir, 'test.txt'))),
      ).toBeNull();
    });

    it('should return error for relative path', () => {
      expect(tool.validateToolParams(edit('test.txt'))).toMatch(
        /File path must be absolute/,
      );
    });

    it('should allow path outside root (external path support)', () => {
      const error = tool.validateToolParams(
        edit(path.join(tempDir, 'outside-root.txt')),
      );
      expect(error).toBeNull();
    });

    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped spaces in file_path',
      () => {
        const params = edit(path.join(rootDir, 'my\\ file.txt'));
        expect(tool.validateToolParams(params)).toBeNull();
        expect(params.file_path).toBe(path.join(rootDir, 'my file.txt'));
      },
    );

    it.skipIf(process.platform === 'win32')(
      'should unescape multiple shell-escaped characters in file_path',
      () => {
        const params = edit(
          path.join(rootDir, 'project\\ \\(v2\\)\\ \\&\\ more.txt'),
        );
        expect(tool.validateToolParams(params)).toBeNull();
        expect(params.file_path).toBe(
          path.join(rootDir, 'project (v2) & more.txt'),
        );
      },
    );

    it.skipIf(process.platform === 'win32')(
      'should preserve literal backslashes in file_path',
      () => {
        // On Windows, backslashes are path separators and unescapePath is a
        // no-op, so this only validates literal-backslash preservation where
        // backslashes are not path separators.
        // Windows ではバックスラッシュがパス区切りで unescapePath は何もしないので、このテストは
        // バックスラッシュがパス区切りでない環境でだけ、文字通りのバックスラッシュが保持されることを検証する。
        const pathWithBackslash = path.join(
          rootDir,
          'path\\\\with\\\\slashes.txt',
        );
        const params = edit(pathWithBackslash);
        expect(tool.validateToolParams(params)).toBeNull();
        // Double backslashes (literal) should be preserved
        // 二重バックスラッシュ（文字通りのもの）は保持されるべき
        expect(params.file_path).toBe(pathWithBackslash);
      },
    );
  });

  // 【補足】確認ダイアログ（getConfirmationDetails）のテスト群。正常時は差分付きの「Confirm Edit: <ファイル名>」を返し、
  // old_string が見つからない・複数見つかる場合は例外（スケジューラがモデルにエラーとして返す）になる。
  // 読み込みエラーが Error でないプレーンオブジェクトでも、"[object Object]" にならず message が伝わることも確認する。
  describe('getConfirmationDetails', () => {
    const testFile = 'edit_me.txt';
    let filePath: string;
    const confirmationFor = (fileName: string) =>
      expect.objectContaining({
        title: `Confirm Edit: ${fileName}`,
        fileName,
        fileDiff: expect.any(String),
      });

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it('should throw an error if params are invalid', async () => {
      expect(() => tool.build(edit('relative.txt'))).toThrow();
    });

    it('should request confirmation for valid edit', async () => {
      seedFile(filePath, 'some old content here');
      expect(await confirm(edit(filePath))).toEqual(confirmationFor(testFile));
    });

    it('should throw if old_string is not found', async () => {
      seedFile(filePath, 'some content here');
      await expect(confirm(edit(filePath, 'not_found'))).rejects.toThrow();
    });

    it('should throw if multiple occurrences of old_string are found', async () => {
      seedFile(filePath, 'old old content here');
      await expect(confirm(edit(filePath))).rejects.toThrow();
    });

    it('should surface plain object read errors without object stringification', async () => {
      seedFile(filePath, 'some old content here');
      vi.spyOn(fsService, 'readTextFile').mockRejectedValueOnce({
        message: 'Plain object read error',
      });

      const err = await confirm(edit(filePath)).catch(
        (error: unknown) => error,
      );

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(
        'Error preparing edit: Plain object read error',
      );
      expect((err as Error).message).not.toContain('[object Object]');
    });

    it('should request confirmation for creating a new file (empty old_string)', async () => {
      const newFileName = 'new_file.txt';
      const params = edit(
        path.join(rootDir, newFileName),
        '',
        'new file content',
      );
      expect(await confirm(params)).toEqual(confirmationFor(newFileName));
    });

    // 【補足】計算中に中断された場合は、エラーを握りつぶさずそのまま再送出する（中断の扱いは呼び出し側に任せる）。
    it('should rethrow calculateEdit errors when the abort signal is triggered', async () => {
      const abortController = new AbortController();
      const abortError = new Error('Abort requested');
      const { invocation, calculateSpy } = abortingInvocation(
        'abort-confirmation.txt',
        abortController,
        abortError,
      );

      await expect(
        invocation.getConfirmationDetails(abortController.signal),
      ).rejects.toBe(abortError);

      calculateSpy.mockRestore();
    });
  });

  // 【補足】実行（execute）のテスト群。実際にファイルが書き換わること、モデル向けの結果文、ユーザー向けの差分表示、
  // ファイル履歴（バックアップ）・コミット帰属（AI/人間の寄与）・セッション成果物（artifact）の記録、
  // 新規作成時の BOM、各種エラー（未発見・複数一致・既存ファイルの新規作成）などを確認する。
  describe('execute', () => {
    const testFile = 'execute_me.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it('should throw error if file path is not absolute', async () => {
      expect(() => tool.build(edit('relative.txt'))).toThrow(
        /File path must be absolute/,
      );
    });

    it('should throw error if file path is empty', async () => {
      expect(() => tool.build(edit(''))).toThrow(
        /The 'file_path' parameter must be non-empty./,
      );
    });

    // 【補足】execute() でも、計算中の中断で発生したエラーは結果に変換せず reject（例外）として伝わる。
    it('should reject when calculateEdit fails after an abort signal', async () => {
      const abortController = new AbortController();
      const abortError = new Error('Abort requested during execute');
      const { invocation, calculateSpy } = abortingInvocation(
        'abort-execute.txt',
        abortController,
        abortError,
      );

      await expect(invocation.execute(abortController.signal)).rejects.toBe(
        abortError,
      );

      calculateSpy.mockRestore();
    });

    it('should edit an existing file and return diff with fileName', async () => {
      const initialContent = 'This is some old text.';
      const newContent = 'This is some new text.'; // old -> new （old を new に置換した内容）
      seedFile(filePath, initialContent);
      const writeSpy = vi.spyOn(fsService, 'writeTextFile');

      const result = await run(edit(filePath));

      expect(result.llmContent).toBe(`The file: ${filePath} has been updated.`);
      expect(result.llmContent).not.toMatch(/Showing lines/);
      expect(readText(filePath)).toBe(newContent);
      expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
      const display = result.returnDisplay as FileDiff;
      expect(display.fileDiff).toMatch(initialContent);
      expect(display.fileDiff).toMatch(newContent);
      expect(display.fileName).toBe(testFile);
      // `filePath` must carry the full path: UI consumers (e.g. the VSCode
      // companion) cannot resolve a clickable location from `fileName`
      // alone once the file is outside the workspace root.
      // `filePath` は完全なパスを持たなければならない: UI 側（例: VSCode 拡張）は、ファイルがワークスペース
      // ルートの外にある場合、`fileName` だけではクリック可能な場所を解決できないため。
      // 【補足】toolWriteOrigin: 'edit' は、どのツールによる書き込みかをファイルシステムサービスに伝える印。
      expect(display.filePath).toBe(filePath);
      expect(writeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ toolWriteOrigin: 'edit' }),
      );
    });

    // 【補足】セッション成果物（artifact）記録のテスト群。記録が有効なとき、CSV や Markdown など成果物らしいファイルを
    // 編集・作成すると、ワークスペース成果物として自動記録される（result.artifacts に入り、モデルにもその旨を伝える）。
    // それ以外のファイルや record_as_artifact: false の場合は既存の成果物の更新（updateOnly）だけ、
    // ワークスペース外・失敗時・記録無効時は何も記録しない。
    describe('session artifacts', () => {
      beforeEach(() => {
        (mockConfig.isRecordArtifactEnabled as Mock).mockReturnValue(true);
      });

      it('records an edited artifact-like file', async () => {
        const csvPath = path.join(rootDir, 'orders.csv');
        seedFile(csvPath, 'id,old\n1,a\n');

        const result = await run(edit(csvPath, 'old', 'newer-col'));

        expect(result.llmContent).toContain(
          'automatically recorded as a workspace artifact with workspacePath "orders.csv"',
        );
        expect(result.llmContent).not.toMatch(/Showing lines/);
        expect(result.artifacts).toEqual([
          {
            title: 'orders.csv',
            kind: 'file',
            storage: 'workspace',
            workspacePath: 'orders.csv',
            mimeType: 'text/csv',
            sizeBytes: fs.statSync(csvPath).size,
          },
        ]);
      });

      it('records an artifact-like file created by edit', async () => {
        const notePath = path.join(rootDir, 'notes', 'summary.md');
        autoEditOnce();

        const result = await run(edit(notePath, '', '# Summary\n'));

        expect(result.llmContent).toMatch(/Created new file/);
        expect(result.artifacts).toEqual([
          expect.objectContaining({
            title: 'summary.md',
            kind: 'file',
            workspacePath: 'notes/summary.md',
          }),
        ]);
        expect(result.artifacts?.[0]).not.toHaveProperty('updateOnly');
      });

      it('only refreshes an existing artifact when record_as_artifact is false', async () => {
        const csvPath = path.join(rootDir, 'orders.csv');
        seedFile(csvPath, 'id,old\n1,a\n');

        const result = await run(
          edit(csvPath, 'old', 'new', { record_as_artifact: false }),
        );

        expect(result.llmContent).not.toContain('automatically recorded');
        expect(result.artifacts).toEqual([
          expect.objectContaining({
            workspacePath: 'orders.csv',
            updateOnly: true,
          }),
        ]);
      });

      it('only refreshes an existing artifact for other files', async () => {
        const sourcePath = path.join(rootDir, 'src', 'index.ts');
        fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
        seedFile(sourcePath, 'export const old = 1;\n');

        const result = await run(edit(sourcePath));

        expect(result.llmContent).not.toContain('automatically recorded');
        expect(result.artifacts).toEqual([
          expect.objectContaining({
            workspacePath: 'src/index.ts',
            updateOnly: true,
          }),
        ]);
      });

      it('does not record files outside the workspace', async () => {
        const outsidePath = path.join(tempDir, 'outside.csv');
        seedFile(outsidePath, 'old\n');

        const result = await run(edit(outsidePath));

        expect(readText(outsidePath)).toBe('new\n');
        expect(result.artifacts).toBeUndefined();
      });

      it('does not record anything when the edit fails', async () => {
        const csvPath = path.join(rootDir, 'orders.csv');
        seedFile(csvPath, 'id,value\n');

        const result = await run(edit(csvPath, 'missing', 'replacement'));

        expect(result.error).toBeDefined();
        expect(result.artifacts).toBeUndefined();
      });

      it('does not record anything when artifact recording is disabled', async () => {
        (mockConfig.isRecordArtifactEnabled as Mock).mockReturnValue(false);
        const csvPath = path.join(rootDir, 'orders.csv');
        seedFile(csvPath, 'id,old\n');

        const result = await run(edit(csvPath));

        expect(result.llmContent).not.toContain('automatically recorded');
        expect(result.artifacts).toBeUndefined();
      });
    });

    // trackEdit is best-effort: a FileHistoryService failure (disk full,
    // permissions, corrupted state) must never break the edit tool.
    // trackEdit（ファイル履歴へのバックアップ）はベストエフォート: FileHistoryService の失敗（ディスク満杯、
    // 権限、状態の破損）で Edit ツールが壊れることがあってはならない。
    it('completes the edit even when trackEdit throws', async () => {
      seedFile(filePath, 'This is some old text.');
      mockFileHistoryService.trackEdit.mockRejectedValueOnce(
        new Error('disk full'),
      );

      const result = await run(edit(filePath));

      expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
      expect(readText(filePath)).toBe('This is some new text.');
      expect(result.llmContent).toBe(`The file: ${filePath} has been updated.`);
      expect(result.llmContent).not.toMatch(/Showing lines/);
    });

    // Pins the upstream-aligned ordering: trackEdit MUST run before the
    // pre-write checkPriorRead. Upstream `claude-code/src/tools/FileEditTool`
    // says of the equivalent block: "These awaits must stay OUTSIDE the
    // critical section below — a yield between the staleness check and
    // writeTextContent lets concurrent edits interleave." Otherwise the
    // multi-hundred-ms `trackEdit` sits between checkPriorRead and
    // writeTextFile, widening the stat-then-write race from microseconds to
    // seconds.
    //
    // Strategy: a `trackEdit` mock bumps the file's mtime. Only if trackEdit
    // runs BEFORE the pre-write check does that check see the mutation; the
    // broken order would check first (passing on pre-mutation stats), then
    // mutate, then silently clobber the external change on write. Asserting
    // on `result.error` tests the invariant rather than a call-order proxy,
    // so it survives refactors that change the number of `cache.check` calls.
    //
    // 日本語
    // 上流（upstream）に合わせた順序を固定する: trackEdit は書き込み前の checkPriorRead より「前」に
    // 実行されなければならない。上流の `claude-code/src/tools/FileEditTool` は同等の処理について
    // 「これらの await は下のクリティカルセクションの外に置くこと ―― 鮮度チェックと writeTextContent の間で
    // 処理を譲る（yield する）と、並行する編集が割り込めてしまう」と述べている。さもないと、数百ミリ秒かかる
    // `trackEdit` が checkPriorRead と writeTextFile の間に入り、stat してから書くまでの競合の窓が
    // マイクロ秒から秒単位にまで広がってしまう。
    //
    // 検証方法: `trackEdit` のモックでファイルの mtime（更新時刻）を進める。trackEdit が書き込み前チェックより
    // 前に実行された場合にだけ、そのチェックが変更を検出できる。誤った順序だとまずチェックし（変更前の stat で通過し）、
    // その後で変更が起き、書き込み時に外部の変更を黙って上書きしてしまう。呼び出し順の代理指標ではなく
    // `result.error` を検証することで不変条件そのものをテストしており、`cache.check` の呼び出し回数が変わる
    // リファクタリングにも耐えられる。
    // 【補足】TOCTOU = Time Of Check To Time Of Use（確認した時点と使う時点のずれによる競合）。
    it('backs up before the pre-write freshness check (TOCTOU ordering)', async () => {
      const initialContent = 'This is some old text.';
      seedFile(filePath, initialContent);

      mockFileHistoryService.trackEdit.mockImplementation(async () => {
        // An external write landing while trackEdit copies the file to the
        // backup directory. +5 s is reliably "newer" under the cache's ~1 s
        // comparison granularity on macOS.
        // trackEdit がファイルをバックアップディレクトリにコピーしている最中に、外部からの書き込みが発生した想定。
        // macOS ではキャッシュの比較粒度が約 1 秒なので、+5 秒なら確実に「より新しい」と判定される。
        const newTime = new Date(Date.now() + 5000);
        fs.utimesSync(filePath, newTime, newTime);
      });

      const result = await run(edit(filePath));

      // trackEdit must have actually fired.
      // trackEdit が実際に呼ばれていなければならない。
      expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(filePath);
      // The pre-write check caught the in-trackEdit mutation, proving
      // trackEdit ran BEFORE it.
      // 書き込み前チェックが trackEdit 中の変更を検出した ―― つまり trackEdit がそれより前に実行されたことの証明。
      expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
      // The file on disk is unchanged (rejected, not overwritten).
      // ディスク上のファイルは変わっていない（上書きされず拒否された）。
      expect(readText(filePath)).toBe(initialContent);
    });

    // The Edit tool feeds the commit-attribution singleton on success so
    // commit notes can later report per-file AI/human ratios. Service-level
    // tests for `recordEdit` exist; these guard the wiring at the tool
    // boundary (e.g. someone moving the call out of the success path).
    // Edit ツールは成功時にコミット帰属（commit-attribution）のシングルトンへ情報を渡し、後でコミットノートが
    // ファイルごとの AI/人間の寄与率を報告できるようにする。`recordEdit` 自体のサービス単位のテストは別にあり、
    // ここではツール境界での配線（例: 誰かが呼び出しを成功経路の外へ移してしまうこと）を守る。
    describe('commit-attribution wiring', () => {
      beforeEach(() => {
        CommitAttributionService.resetInstance();
      });

      it('records AI-originated edits in the attribution service', async () => {
        const updated = 'new line';
        // Prior-read enforcement (origin/main #3774) requires the file
        // to have been Read before Edit can mutate it.
        // 事前 Read の強制（origin/main #3774）により、Edit で変更する前にファイルが Read されている必要がある。
        seedFile(filePath, 'old line');

        await run(edit(filePath));

        const attribution =
          CommitAttributionService.getInstance().getFileAttribution(filePath);
        expect(attribution).toBeDefined();
        // The exact char count is a computeCharContribution detail; only
        // assert the entry exists with a positive contribution.
        // 正確な文字数は computeCharContribution の実装詳細なので、エントリが存在し寄与が正であることだけを検証する。
        expect(attribution!.aiContribution).toBeGreaterThan(0);
        // Length sanity: contribution is bounded by the new content.
        // 長さの妥当性確認: 寄与は新しい内容の長さを超えない。
        expect(attribution!.aiContribution).toBeLessThanOrEqual(updated.length);
      });

      // 【補足】ユーザーが確認時に内容を修正した編集（modified_by_user）は AI の寄与として記録しない。
      it('skips attribution when the edit is modified_by_user', async () => {
        seedFile(filePath, 'old line');

        await run(edit(filePath, 'old', 'new', { modified_by_user: true }));

        expect(
          CommitAttributionService.getInstance().getFileAttribution(filePath),
        ).toBeUndefined();
      });
    });

    it('should create a new file if old_string is empty and file does not exist, and return created message', async () => {
      const newFileName = 'brand_new_file.txt';
      const newFilePath = path.join(rootDir, newFileName);
      const fileContent = 'Content for the new file.';
      autoEditOnce();
      const writeSpy = vi.spyOn(fsService, 'writeTextFile');

      const result = await run(edit(newFilePath, '', fileContent));

      expect(result.llmContent).toBe(
        `Created new file: ${newFilePath} with provided content.`,
      );
      expect(result.llmContent).not.toMatch(/Showing lines/);
      expect(fs.existsSync(newFilePath)).toBe(true);
      expect(readText(newFilePath)).toBe(fileContent);
      expect(writeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ toolWriteOrigin: 'edit' }),
      );

      const display = result.returnDisplay as FileDiff;
      expect(display.fileDiff).toMatch(/\+Content for the new file\./);
      expect(display.fileName).toBe(newFileName);
      expect(display.diffStat).toStrictEqual(modelDiffStat(1, 0, 25, 0));
    });

    it('should create new file with BOM when defaultFileEncoding is utf-8-bom', async () => {
      (mockConfig.getDefaultFileEncoding as Mock).mockReturnValue('utf-8-bom');
      const newFilePath = path.join(rootDir, 'bom_new_file.txt');
      const fileContent = 'Content for BOM file.';
      autoEditOnce();

      await run(edit(newFilePath, '', fileContent));

      const fileBuffer = fs.readFileSync(newFilePath);
      expect(fileBuffer[0]).toBe(0xef);
      expect(fileBuffer[1]).toBe(0xbb);
      expect(fileBuffer[2]).toBe(0xbf);
      expect(fileBuffer.toString('utf8')).toContain(fileContent);
    });

    it('should create new file without BOM when defaultFileEncoding is utf-8', async () => {
      // Config defaults to utf-8
      // Config の既定は utf-8
      const newFilePath = path.join(rootDir, 'no_bom_new_file.txt');
      const fileContent = 'Content without BOM.';
      autoEditOnce();

      await run(edit(newFilePath, '', fileContent));

      const fileBuffer = fs.readFileSync(newFilePath);
      expect(fileBuffer[0]).not.toBe(0xef);
      expect(fileBuffer.toString('utf8')).toBe(fileContent);
    });

    it('should preserve BOM character in content when editing existing file', async () => {
      const bomFilePath = path.join(rootDir, 'existing_bom.txt');
      // BOM is the \ufeff character in a string
      // BOM（バイトオーダーマーク）は文字列中では U+FEFF という 1 文字として現れる
      seedFile(bomFilePath, '\ufeff// Original line\nconst x = 1;');
      autoEditOnce();

      await run(edit(bomFilePath, 'const x = 1;', 'const x = 2;'));

      const resultContent = readText(bomFilePath);
      expect(resultContent.charCodeAt(0)).toBe(0xfeff); // BOM preserved （BOM が保持されている）
      expect(resultContent).toContain('const x = 2;');
    });

    it('should return error if old_string is not found in file', async () => {
      seedFile(filePath, 'Some content.');
      const result = await run(edit(filePath, 'nonexistent', 'replacement'));
      expect(result.llmContent).toMatch(
        /0 occurrences found for old_string in/,
      );
      expect(result.returnDisplay).toMatch(
        /Failed to edit, could not find the string to replace./,
      );
    });

    it('should return error if multiple occurrences of old_string are found and replace_all is false', async () => {
      seedFile(filePath, 'multiple old old strings');
      const result = await run(edit(filePath));
      expect(result.llmContent).toMatch(/replace_all was not enabled/);
      expect(result.returnDisplay).toMatch(
        /Failed to edit because the text matches multiple locations/,
      );
    });

    it('should successfully replace multiple occurrences when replace_all is true', async () => {
      seedFile(filePath, 'old text\nold text\nold text');

      const result = await run(
        edit(filePath, 'old', 'new', { replace_all: true }),
      );

      expect(result.llmContent).toBe(`The file: ${filePath} has been updated.`);
      expect(result.llmContent).not.toMatch(/Showing lines/);
      expect(readText(filePath)).toBe('new text\nnew text\nnew text');
      const display = result.returnDisplay as FileDiff;

      expect(display.fileDiff).toMatch(/-old text\n-old text\n-old text/);
      expect(display.fileDiff).toMatch(/\+new text\n\+new text\n\+new text/);
      expect(display.fileName).toBe(testFile);
      expect(display.diffStat).toStrictEqual(modelDiffStat(3, 3, 24, 24));
    });

    it('should return error if trying to create a file that already exists (empty old_string)', async () => {
      seedFile(filePath, 'Existing content');
      const result = await run(edit(filePath, '', 'new content'));
      expect(result.llmContent).toMatch(/File already exists, cannot create/);
      expect(result.returnDisplay).toMatch(
        /Attempted to create a file that already exists/,
      );
    });

    // 【補足】ユーザーが確認時に new_string を修正した場合、モデルはその内容を知らないので、
    // 「ユーザーが修正した」旨と編集後ファイルの該当行（スニペット）を結果に含めて伝える。
    it('includes modification message and updated snippet when modified_by_user is true', async () => {
      seedFile(filePath, 'This is some old text.');

      const result = await run(
        edit(filePath, 'old', 'user-new', { modified_by_user: true }),
      );

      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe('This is some user-new text.');
      expect(result.llmContent).toContain(
        'User modified the `new_string` content before approving.',
      );
      expect(result.llmContent).toMatch(
        /Showing lines \d+-\d+ of \d+ from the edited file:/,
      );
    });

    // 【補足】ユーザー修正でファイル全体が old/new になった場合でも、結果に含めるスニペットは
    // 範囲が制限され、ファイル全体を出力してコンテキストを浪費しないことを確認する。
    it('bounds output for whole-file params produced by user modification', async () => {
      const original = Array.from({ length: 80 }, (_, i) => `line ${i}`).join(
        '\n',
      );
      const modified = original.replace('line 40', 'user replacement');
      seedFile(filePath, original);
      const params = tool
        .getModifyContext(new AbortController().signal)
        .createUpdatedParams(
          original,
          modified,
          edit(filePath, 'line 40', 'model replacement'),
        );
      const result = await run(params);
      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe(modified);
      expect(result.llmContent).toContain(
        'User modified the `new_string` content before approving.',
      );
      expect(result.llmContent).toContain('user replacement');
      expect(result.llmContent).toMatch(/Showing lines/);
      expect(result.llmContent).not.toContain('line 10');
      expect(result.llmContent).not.toContain(modified);
    });

    it.each([false, true])(
      'asks for Read when user-modified output is too large (new file=%s)',
      async (newFile) => {
        const original = newFile ? '' : 'old';
        if (!newFile) seedFile(filePath, original);
        const modified = 'user replacement'.repeat(2000);
        const params = tool
          .getModifyContext(new AbortController().signal)
          .createUpdatedParams(
            original,
            modified,
            edit(filePath, original, 'model replacement'),
          );
        const result = await run(params);
        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe(modified);
        expect(result.llmContent).toContain('User modified');
        expect(result.llmContent).toContain('Read');
        expect(result.llmContent).not.toContain(modified);
      },
    );

    it('should not include modification message when proposed content is not modified', async () => {
      fs.writeFileSync(filePath, 'This is some old text.', 'utf8');
      autoEditOnce();

      const result = await run(
        edit(filePath, 'old', 'new', { modified_by_user: false }),
      );

      expect(result.llmContent).not.toMatch(
        /User modified the `new_string` content/,
      );
    });

    it('should not include modification message when modified_by_user is not provided', async () => {
      fs.writeFileSync(filePath, 'This is some old text.', 'utf8');
      autoEditOnce();

      const result = await run(edit(filePath));

      expect(result.llmContent).not.toMatch(
        /User modified the `new_string` content/,
      );
    });

    it('should return error if old_string and new_string are identical', async () => {
      seedFile(filePath, 'This is some identical text.');
      const result = await run(edit(filePath, 'identical', 'identical'));
      expect(result.llmContent).toMatch(/No changes to apply/);
      expect(result.returnDisplay).toMatch(/No changes to apply/);
    });

    it('should return EDIT_NO_CHANGE error if replacement results in identical content', async () => {
      // This can happen if the literal string replacement with `replaceAll` results in no change.
      // `replaceAll` による文字通りの置換で、結果的に何も変わらない場合に起こりうる。
      const initialContent = 'line 1\nline  2\nline 3'; // Note the double space （空白が 2 つ連続している点に注意）
      seedFile(filePath, initialContent);

      const result = await run(
        edit(
          filePath,
          // old_string has a single space, so it won't be found by replaceAll
          // old_string は空白 1 つなので、replaceAll では見つからない
          'line 1\nline 2\nline 3',
          'line 1\nnew line 2\nline 3',
        ),
      );

      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
      expect(result.returnDisplay).toMatch(
        /Failed to edit, could not find the string to replace./,
      );
      // Ensure the file was not actually changed
      // ファイルが実際には変更されていないことを確認する
      expect(readText(filePath)).toBe(initialContent);
    });
  });

  // 【補足】エラー種別（ToolErrorType）ごとのテスト群。モデルはエラー種別とメッセージを見て次の行動
  // （読み直す・old_string を直す・replace_all を付ける等）を決めるため、種別が正しいことが重要。
  // 書き込み失敗がプレーンオブジェクトでも "[object Object]" にならないことも確認する。
  describe('Error Scenarios', () => {
    const testFile = 'error_test.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it('should return FILE_NOT_FOUND error', async () => {
      const result = await run(edit(filePath, 'any'));
      expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
    });

    it('should return ATTEMPT_TO_CREATE_EXISTING_FILE error', async () => {
      seedFile(filePath, 'existing content');
      const result = await run(edit(filePath, '', 'new content'));
      expect(result.error?.type).toBe(
        ToolErrorType.ATTEMPT_TO_CREATE_EXISTING_FILE,
      );
    });

    it('should return NO_OCCURRENCE_FOUND error', async () => {
      seedFile(filePath, 'content');
      const result = await run(edit(filePath, 'not-found'));
      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
    });

    it('should return EXPECTED_OCCURRENCE_MISMATCH error when replace_all is false and text is not unique', async () => {
      seedFile(filePath, 'one one two');
      const result = await run(edit(filePath, 'one'));
      expect(result.error?.type).toBe(
        ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
      );
    });

    it('should return NO_CHANGE error', async () => {
      seedFile(filePath, 'content');
      const result = await run(edit(filePath, 'content', 'content'));
      expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_CHANGE);
    });

    it('should return EDIT_PREPARATION_FAILURE with plain object read error messages', async () => {
      seedFile(filePath, 'content');
      vi.spyOn(fsService, 'readTextFile').mockRejectedValueOnce({
        message: 'Plain object read error',
      });

      const result = await run(edit(filePath, 'content', 'new content'));

      expect(result.error?.type).toBe(ToolErrorType.EDIT_PREPARATION_FAILURE);
      expect(result.llmContent).toContain(
        'Error preparing edit: Plain object read error',
      );
      expect(result.llmContent).not.toContain('[object Object]');
    });

    it('should throw INVALID_PARAMETERS error for relative path', async () => {
      expect(() => tool.build(edit('relative/path.txt', 'a', 'b'))).toThrow();
    });

    it('should return FILE_WRITE_FAILURE on write error', async () => {
      seedFile(filePath, 'content');
      vi.spyOn(fsService, 'writeTextFile').mockRejectedValueOnce(
        new Error('Simulated write error'),
      );

      const result = await run(edit(filePath, 'content', 'new content'));
      expect(result.error?.type).toBe(ToolErrorType.FILE_WRITE_FAILURE);
    });

    it('should surface plain object write error messages without object stringification', async () => {
      seedFile(filePath, 'content');
      vi.spyOn(fsService, 'writeTextFile').mockRejectedValueOnce({
        message: 'Plain object edit error',
      });

      const result = await run(edit(filePath, 'content', 'new content'));

      expect(result.error?.type).toBe(ToolErrorType.FILE_WRITE_FAILURE);
      expect(result.llmContent).toContain(
        'Error executing edit: Plain object edit error',
      );
      expect(result.llmContent).not.toContain('[object Object]');
    });
  });

  // 【補足】UI に表示する短い説明（getDescription）のテスト。変更がなければ「No file changes to ...」、
  // それ以外はファイルの短縮パスを返す。
  describe('getDescription', () => {
    const descriptionOf = (fileName: string, oldStr: string, newStr: string) =>
      tool
        .build(edit(path.join(rootDir, fileName), oldStr, newStr))
        .getDescription();

    it('should return "No file changes to..." if old_string and new_string are the same', () => {
      // shortenPath will be called internally, resulting in just the file name
      // 内部で shortenPath が呼ばれ、結果はファイル名だけになる
      expect(
        descriptionOf('test.txt', 'identical_string', 'identical_string'),
      ).toBe('No file changes to test.txt');
    });

    it('should return the file path when old and new strings differ', () => {
      expect(
        descriptionOf(
          'test.txt',
          'this is the old string value',
          'this is the new string value',
        ),
      ).toBe('test.txt');
    });

    it('should return the file path for short strings', () => {
      expect(descriptionOf('short.txt', 'old', 'new')).toBe('short.txt');
    });
  });

  // 【補足】FileReadCache（どのファイルをいつ読んだ/書いたかのセッション内記録）との連携テスト。
  // Edit の書き込み後に lastWriteAt が記録され、後続の Read が古いプレースホルダーを返さないことを確認する。
  describe('FileReadCache integration', () => {
    it('records a write into the cache so a follow-up Read sees lastWriteAt', async () => {
      // Without this hook, ReadFile's `(lastWriteAt === undefined ||
      // lastReadAt > lastWriteAt)` guard would let a post-edit Read return
      // the pre-edit placeholder when the filesystem's mtime resolution is
      // too coarse to detect the edit.
      // このフック（書き込みの記録）が無いと、ReadFile の `(lastWriteAt === undefined || lastReadAt > lastWriteAt)`
      // というガードにより、ファイルシステムの mtime の分解能が粗すぎて編集を検出できない場合に、
      // 編集後の Read が編集前のプレースホルダー（「変更なし」の省略表示）を返してしまう。
      const filePath = path.join(rootDir, 'cached.txt');
      fs.writeFileSync(filePath, 'old content');

      // Simulate the model having Read the file before Edit fires.
      // Edit が実行される前に、モデルがファイルを Read した状態を再現する。
      const beforeRead = fileReadCache.check(seedPriorRead(filePath));
      expect(beforeRead.state).toBe('fresh');
      if (beforeRead.state === 'fresh') {
        expect(beforeRead.entry.lastWriteAt).toBeUndefined();
      }

      const result = await run(edit(filePath, 'old content', 'new content'));
      expect(result.error).toBeUndefined();

      const after = fileReadCache.check(fs.statSync(filePath));
      // After the edit, the cache entry's mtime+size match the new
      // file state and lastWriteAt has been stamped.
      // 編集後、キャッシュエントリの mtime とサイズは新しいファイルの状態と一致し、lastWriteAt が記録されている。
      expect(after.state).toBe('fresh');
      if (after.state === 'fresh') {
        expect(after.entry.lastWriteAt).toBeDefined();
        // lastReadAt was set by the simulated pre-edit Read; the post-write
        // timestamp must dominate it so later Reads skip the placeholder.
        // lastReadAt は編集前の模擬 Read で設定されたもの。書き込み後のタイムスタンプがそれ以上でなければならず、
        // そうすることで以降の Read はプレースホルダーを使わない。
        expect(after.entry.lastWriteAt!).toBeGreaterThanOrEqual(
          after.entry.lastReadAt!,
        );
      }
    });
  });

  // 【補足】事前 Read の強制（prior-read enforcement、packages/core/src/tools/priorReadEnforcement.ts の checkPriorRead()）の
  // テスト群。モデルが read_file で読んでいないファイルや、読んだ後に変更されたファイルを、内容を推測したまま
  // 書き換えてしまう事故を防ぐ。ここでは、未読・inode が検証できないファイルシステム・部分読み込み・
  // バイナリの読み込み・ディレクトリ・stat 失敗などの各ケースで、許可/拒否とエラー種別・メッセージを確認する。
  // メッセージは「もう一度読めば解決するか」を正しく伝える必要がある（解決しないのに再読込を促すと無限ループになる）。
  describe('prior-read enforcement', () => {
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, 'enforce_target.txt');
    });

    it('rejects an edit when the file has not been read in this session', async () => {
      fs.writeFileSync(filePath, 'untouched content', 'utf8');
      // No seedPriorRead: the model tries to Edit a file it never received
      // via ReadFile.
      // seedPriorRead を呼ばない: モデルが ReadFile で一度も受け取っていないファイルを Edit しようとする状況。
      const result = await run(edit(filePath, 'untouched', 'modified'));

      expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
      expect(result.error?.message).toMatch(
        /has not been read in this session/,
      );
      // File must remain untouched.
      // ファイルは変更されずに残っていなければならない。
      expect(readText(filePath)).toBe('untouched content');
    });

    it('rejects an edit terminally when the filesystem reports ino 0', async () => {
      // FAT/exFAT and some SMB mounts report `ino: 0` for every file, so
      // the cache cannot prove the model read *this* file. Re-reading
      // would not help, so the model must be told to stop rather than be
      // sent round the "re-read it first" loop forever.
      // FAT/exFAT や一部の SMB マウントはすべてのファイルで `ino: 0` を報告するため、キャッシュはモデルが
      // 「このファイル」を読んだことを証明できない。読み直しても解決しないので、「先に読み直して」の
      // ループを永遠に回らせるのではなく、モデルに中止するよう伝えなければならない。
      // 【補足】fs.promises.stat をスパイし、対象ファイルだけ ino を 0 に書き換えて再現している。
      seedFile(filePath, 'untouched content');
      const nativeStat = fs.promises.stat;
      const stat = vi
        .spyOn(fs.promises, 'stat')
        .mockImplementation(async (target: fs.PathLike) => {
          const stats = await nativeStat(target);
          if (target === filePath) {
            Object.defineProperty(stats, 'ino', { value: 0 });
          }
          return stats;
        });

      try {
        const result = await run(edit(filePath, 'untouched', 'modified'));

        expect(result.error?.type).toBe(
          ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
        );
        expect(result.error?.message).toMatch(/does not provide a verifiable/);
        expect(result.error?.message).toMatch(/use a different mechanism/i);
        // Not the message that tells the model to re-read — that would
        // loop, because the re-read cannot change the inode.
        // モデルに読み直しを促すメッセージではないこと ―― 読み直しても inode は変わらないのでループしてしまう。
        expect(result.error?.message).not.toMatch(/Re-read it with/);
        expect(readText(filePath)).toBe('untouched content');
      } finally {
        stat.mockRestore();
      }
    });

    it('allows an edit after a ranged (offset/limit) read', async () => {
      // A partial read counts as a prior read: forcing a re-read of a
      // multi-thousand-line file to change one line is wasteful, and the
      // `0 occurrences` failure already catches what the full-read rule
      // defended against (a fabricated old_string that misses the actual
      // bytes). Matches Claude Code's `readFileState`, which also accepts
      // partial reads.
      //
      // 日本語
      // 部分読み込みも事前 Read として扱う: 1 行変えるために数千行のファイルを全部読み直させるのは無駄であり、
      // 全体読み込みのルールが防ごうとしていたもの（実際のバイト列と合わない捏造された old_string）は
      // `0 occurrences` の失敗ですでに捕捉できる。部分読み込みも受け入れる Claude Code の `readFileState` と同じ挙動。
      fs.writeFileSync(filePath, 'line a\nline b\nline c\n', 'utf8');
      seedPriorRead(filePath, false);
      autoEditOnce();

      const result = await run(edit(filePath, 'line a', 'X'));
      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe('X\nline b\nline c\n');
    });

    // 【補足】11MB を超える大きなテキストファイルでも、部分読み込みの後なら編集できることを確認する
    // （全体を読み込めないサイズのファイルが永遠に編集不能になるのを防ぐ）。
    it('allows editing a large text file after a ranged read', async () => {
      const initialContent = [
        'target',
        'context 1',
        'context 2',
        'context 3',
        'context 4',
        'x'.repeat(11 * 1024 * 1024),
      ].join('\n');
      fs.writeFileSync(filePath, initialContent, 'utf8');
      seedPriorRead(filePath, false);
      autoEditOnce();

      const result = await run(edit(filePath, 'target', 'updated'));

      expect(result.error).toBeUndefined();
      expect(readText(filePath).startsWith('updated\n')).toBe(true);
    });

    it('rejects an edit when the previous read was non-cacheable (binary / pdf / image)', async () => {
      // ReadFile records every successful read, including binary / PDF /
      // image reads that produce a structured payload rather than text;
      // lastReadCacheable=false marks those and Edit must not accept them.
      // ReadFile は成功したすべての読み込みを記録する。テキストではなく構造化されたペイロードを返す
      // バイナリ / PDF / 画像の読み込みも含む。それらには lastReadCacheable=false が付き、Edit はそれを受け入れてはならない。
      fs.writeFileSync(filePath, 'pretend this is binary', 'utf8');
      seedPriorRead(filePath, true, false);

      const result = await run(edit(filePath, 'pretend', 'X'));
      expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
      // Asking for another read_file would loop the agent forever (such a
      // read also leaves lastReadCacheable=false), so the message must
      // explain the dead end instead.
      // もう一度 read_file を求めるとエージェントが永遠にループする（そうした読み込みでも lastReadCacheable=false の
      // ままなので）。そのためメッセージでは、行き止まりであることを説明しなければならない。
      expect(result.error?.message).toMatch(
        /binary \/ image \/ audio \/ video \/ PDF \/ notebook payload/,
      );
      expect(result.error?.message).toContain('notebook_edit');
      expect(result.error?.message).not.toMatch(/Use the read_file tool first/);
      // EditTool's verb is "edit", not "overwrite" — the wrong one would
      // confuse in-place edits.
      // EditTool の動詞は "overwrite" ではなく "edit"。誤った動詞だとその場での編集と混同させてしまう。
      expect(result.error?.message).toMatch(/if you need to edit it\./);
      expect(result.error?.message).not.toMatch(
        /if you need to overwrite it\./,
      );
    });

    it('rejects an edit on a directory with TARGET_IS_DIRECTORY', async () => {
      // Pre-fix, the directory exemption returned ok:true and readTextFile
      // would either throw EISDIR (caught by execute as
      // EDIT_PREPARATION_FAILURE) or — in WriteFile.getConfirmationDetails —
      // collapse into UNHANDLED_EXCEPTION. The structured rejection gives a
      // stable error code wherever the call hits the pipeline.
      // 修正前は、ディレクトリの例外扱いで ok:true が返り、readTextFile が EISDIR を投げる（execute で
      // EDIT_PREPARATION_FAILURE として捕捉）か、あるいは WriteFile.getConfirmationDetails では
      // UNHANDLED_EXCEPTION に潰れてしまっていた。構造化された拒否にすることで、呼び出しがパイプラインの
      // どこに到達しても安定したエラーコードになる。
      const dirPath = path.join(rootDir, 'enforce-dir');
      fs.mkdirSync(dirPath);
      const result = await run(edit(dirPath, 'foo', 'bar'));
      expect(result.error?.type).toBe(ToolErrorType.TARGET_IS_DIRECTORY);
      expect(result.error?.message).toMatch(/is a directory/);
    });

    it('rejects an edit with a stat failure other than ENOENT (fail-closed)', async () => {
      // Symmetric with WriteFile's EACCES test. checkPriorRead is shared
      // today, but if a future Edit-side fallback downgraded a real verify
      // failure to EDIT_REQUIRES_PRIOR_READ, only the write path would
      // catch it without this test.
      // WriteFile の EACCES テストと対になるもの。checkPriorRead は現在共有されているが、将来 Edit 側の
      // フォールバックが本物の検証失敗を EDIT_REQUIRES_PRIOR_READ に格下げしてしまった場合、
      // このテストが無いと書き込み側（WriteFile）でしか検出できない。
      // 【補足】fail-closed = 判定できないときは安全側（拒否）に倒すこと。
      fs.writeFileSync(filePath, 'untouched', 'utf8');
      const statSpy = vi
        .spyOn(fs.promises, 'stat')
        .mockRejectedValueOnce(
          Object.assign(new Error('EACCES'), { code: 'EACCES' }),
        );

      const result = await run(edit(filePath, 'untouched', 'modified'));

      expect(result.error?.type).toBe(
        ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
      );
      expect(result.error?.message).toMatch(/Could not stat .*\(EACCES\)/);
      expect(readText(filePath)).toBe('untouched');

      statSpy.mockRestore();
    });

    it('does not let an unread file be probed via NO_OCCURRENCE_FOUND', async () => {
      // Regression for the read-less content oracle: pre-fix, a model could
      // call Edit with candidate old_strings on an unread file and tell
      // NO_OCCURRENCE_FOUND from OCCURRENCE_MATCH to reverse-engineer the
      // contents. With enforcement before calculateEdit, the call must get
      // the prior-read error whether or not the candidate would have matched.
      // Read なしで中身を探る「オラクル（判定装置）」の回帰テスト: 修正前は、モデルが未読ファイルに対して
      // 候補の old_string で Edit を呼び、NO_OCCURRENCE_FOUND か一致かの違いから内容を逆算できてしまった。
      // calculateEdit より前に強制チェックを行うことで、候補が一致するかどうかに関係なく
      // 事前 Read のエラーが返らなければならない（例: 'hunter2' というパスワードを当て推量で確かめられない）。
      fs.writeFileSync(filePath, 'sensitive token: hunter2', 'utf8');

      const result = await run(edit(filePath, 'hunter2', 'redacted'));
      expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
      expect(result.error?.type).not.toBe(
        ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
      );
    });

    it('rejects confirmation requests on an unread file before showing a diff', async () => {
      // The user must not see a diff computed from current bytes the model
      // never received — they would approve assuming the model worked from
      // those bytes.
      // モデルが一度も受け取っていない現在のバイト列から計算した差分をユーザーに見せてはならない ――
      // ユーザーは「モデルがそのバイト列を見た上で作業した」と思い込んで承認してしまうため。
      fs.writeFileSync(filePath, 'unread content', 'utf8');
      await expect(
        confirm(edit(filePath, 'unread', 'modified')),
      ).rejects.toThrow(/has not been read in this session/);
    });

    it('returns FILE_CHANGED_SINCE_READ when a stale file no longer contains old_string', async () => {
      seedFile(filePath, 'one');
      // Out-of-band modification: change content and bump mtime far enough
      // ahead that even coarse-resolution filesystems detect it.
      // 帯域外（out-of-band）の変更: 内容を変え、分解能の粗いファイルシステムでも検出できるほど mtime を先に進める。
      // 【補足】変更後の内容には old_string（'one'）が含まれないので、自動回復できず FILE_CHANGED_SINCE_READ になる。
      fs.writeFileSync(filePath, 'two with more bytes', 'utf8');
      const future = new Date(Date.now() + 60_000);
      fs.utimesSync(filePath, future, future);

      const result = await run(edit(filePath, 'one', 'three'));

      expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
      expect(result.error?.message).toMatch(/has been modified since/);
      // File must remain at the externally-modified content.
      // ファイルは外部で変更された内容のままでなければならない。
      expect(readText(filePath)).toBe('two with more bytes');
    });

    it('exempts new-file creation from prior-read enforcement', async () => {
      // old_string === '' on a non-existent path is EditTool's new-file
      // idiom; there is nothing to read first, so enforcement must not fire.
      // 存在しないパスに old_string === '' を渡すのは EditTool の新規作成の書き方。
      // 先に読むものが無いので、強制チェックは発動してはならない。
      const newPath = path.join(rootDir, 'brand-new-edit.txt');
      autoEditOnce();

      const result = await run(edit(newPath, '', 'fresh creation'));

      expect(result.error).toBeUndefined();
      expect(readText(newPath)).toBe('fresh creation');
    });

    it('allows a create-then-edit-then-edit chain without an intervening read', async () => {
      // The author of a brand-new file has, by definition, "seen" the bytes
      // it just wrote. Without recordWrite seeding read metadata, the second
      // edit would be rejected because lastReadWasFull / lastReadCacheable
      // would still be unset on the entry recordWrite created.
      // 新規ファイルの作成者は、定義上、自分が書いたバイト列を「見て」いる。recordWrite が読み込みのメタデータを
      // 記録しなければ、recordWrite が作ったエントリの lastReadWasFull / lastReadCacheable が未設定のままなので、
      // 2 回目の編集は拒否されてしまう。
      const newPath = path.join(rootDir, 'create-then-edit.txt');
      (mockConfig.getApprovalMode as Mock).mockReturnValue(
        ApprovalMode.AUTO_EDIT,
      );

      const created = await run(edit(newPath, '', 'first content\n'));
      expect(created.error).toBeUndefined();

      const edited = await run(edit(newPath, 'first', 'second'));
      expect(edited.error).toBeUndefined();
      expect(readText(newPath)).toBe('second content\n');
    });

    it('allows Edit after Write→partial-Read', async () => {
      // The Write authors the bytes (recordWrite seeds the cache), and a
      // follow-up partial Read at the same fingerprint must not disqualify
      // the next Edit. With `lastReadWasFull` no longer required this is the
      // generic "partial read counts" path; pre-fix it failed because the
      // partial read overwrote the full-read flag recordWrite had stamped,
      // and enforcement still required that flag.
      // Write がバイト列を書き（recordWrite がキャッシュに記録）、同じ指紋（fingerprint）のまま続けて部分 Read しても、
      // 次の Edit が失格になってはならない。`lastReadWasFull` が不要になった今では、これは一般的な
      // 「部分読み込みも数える」経路だが、修正前は部分 Read が recordWrite の付けた全体読み込みフラグを上書きし、
      // 強制チェックがまだそのフラグを要求していたため失敗していた。
      const newPath = path.join(rootDir, 'write-then-partial-read.txt');
      (mockConfig.getApprovalMode as Mock).mockReturnValue(
        ApprovalMode.AUTO_EDIT,
      );

      const created = await run(
        edit(newPath, '', 'line one\nline two\nline three\n'),
      );
      expect(created.error).toBeUndefined();

      // Partial follow-up Read (offset/limit); pre-fix this overwrote
      // lastReadWasFull/lastReadCacheable to false.
      // 続けて部分 Read（offset/limit）を行う。修正前はこれが lastReadWasFull/lastReadCacheable を false に上書きしていた。
      seedPriorRead(newPath, false);

      const edited = await run(edit(newPath, 'line two', 'second line'));
      expect(edited.error).toBeUndefined();
      expect(readText(newPath)).toBe('line one\nsecond line\nline three\n');
    });

    it('allows a chain of edits without re-reading between them', async () => {
      // The first Edit's recordWrite stamps `lastWriteAt` and refreshes the
      // fingerprint, so the second Edit's stat is `fresh` and proceeds
      // without an intervening Read.
      // 1 回目の Edit の recordWrite が `lastWriteAt` を記録し指紋を更新するので、2 回目の Edit の stat は
      // `fresh`（最新）と判定され、間に Read を挟まなくても進める。
      seedFile(filePath, 'alpha');

      const first = await run(edit(filePath, 'alpha', 'beta'));
      expect(first.error).toBeUndefined();

      const second = await run(edit(filePath, 'beta', 'gamma'));
      expect(second.error).toBeUndefined();
      expect(readText(filePath)).toBe('gamma');
    });

    it('bypasses enforcement entirely when fileReadCacheDisabled is true', async () => {
      fs.writeFileSync(filePath, 'untouched', 'utf8');
      // No seed: with the cache disabled the model is on the pre-cache
      // contract, so Edit must succeed without a prior Read. mockReturnValue,
      // not ...Once: calculateEdit calls getFileReadCacheDisabled twice
      // (before readTextFile and in the post-read TOCTOU re-check) and both
      // must see disabled=true to actually bypass.
      // seedPriorRead しない: キャッシュが無効なら、モデルはキャッシュ導入前の取り決めに従うので、
      // 事前 Read なしで Edit が成功しなければならない。...Once ではなく mockReturnValue を使う:
      // calculateEdit は getFileReadCacheDisabled を 2 回（readTextFile の前と、読み込み後の TOCTOU 再確認で）
      // 呼ぶので、実際に迂回するには両方で disabled=true が見えている必要がある。
      (mockConfig.getFileReadCacheDisabled as Mock).mockReturnValue(true);
      const result = await run(edit(filePath, 'untouched', 'modified'));
      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe('modified');
    });

    it('attaches a structured ToolErrorType when getConfirmationDetails rejects', async () => {
      // Without an `errorType` on the thrown Error, the tool scheduler
      // reports every confirmation-time rejection as UNHANDLED_EXCEPTION —
      // losing the EDIT_REQUIRES_PRIOR_READ / FILE_CHANGED_SINCE_READ
      // contract this PR introduces.
      // throw された Error に `errorType` が無いと、ツールスケジューラは確認時の拒否をすべて
      // UNHANDLED_EXCEPTION として報告してしまい、この PR が導入した EDIT_REQUIRES_PRIOR_READ /
      // FILE_CHANGED_SINCE_READ という取り決めが失われる。
      fs.writeFileSync(filePath, 'unread content', 'utf8');
      const caught = await confirm(edit(filePath, 'unread', 'modified')).catch(
        (err: unknown) => err,
      );
      expect((caught as { errorType?: string })?.errorType).toBe(
        ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
      );
    });

    // 【補足】「許可された、完全一致による古い Read からの回復（stale recovery）」のテスト群。
    // モデルが読んだ後にファイルが外部で変更されても、次の条件をすべて満たせば Edit を拒否せず、現在の内容に対して
    // 置換を行う: replace_all でない / 変更がある（no-op でない）/ old_string が現在の内容に完全一致で 1 件だけある /
    // そのファイルを確認なしで read_file できる権限がある。回復した場合、モデルは変更後の内容を知らないので、
    // 結果に「読んだ後に変更されていた」旨と編集箇所周辺の行を含めて知らせる。
    // modifyExternally() は外部変更を再現するヘルパー（内容を書き換え、mtime を既定で 60 秒先に進める）。
    describe('authorized exact stale recovery', () => {
      const modifyExternally = (
        target: string,
        content: string,
        deltaMs = 60_000,
      ) => {
        fs.writeFileSync(target, content, 'utf8');
        const future = new Date(Date.now() + deltaMs);
        fs.utimesSync(target, future, future);
      };

      // 【補足】fixtures/edit-stale-recovery.json に保存した実例（匿名化済み）の再現テスト。
      // 外部変更（末尾改行の削除）を保ったまま置換できることを確認する。
      it('replays public anonymous stale case-048 and preserves its external newline change', async () => {
        const fixture = replayCases.stale;
        seedFile(filePath, fixture.previousContent);
        modifyExternally(filePath, fixture.currentContent);

        const result = await run(
          edit(filePath, fixture.oldString, fixture.newString),
        );

        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain('recovery checks');
        expect(readText(filePath)).toBe(
          fixture.currentContent.replace(fixture.oldString, fixture.newString),
        );
        expect(readText(filePath).endsWith('\n')).toBe(false);
      });

      // 【補足】一致しない実例では、ファイルを変更せず EDIT_NO_OCCURRENCE_FOUND を返すことを確認する。
      it('replays public anonymous no-match case-021 without mutating its excerpt', async () => {
        const fixture = replayCases.noMatch;
        seedFile(filePath, fixture.content);

        const result = await run(
          edit(filePath, fixture.oldString, fixture.newString),
        );

        expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_OCCURRENCE_FOUND);
        expect(readText(filePath)).toBe(fixture.content);
      });

      // 【補足】回復の基本ケース。確認すること:
      //   1. 書き込み結果が「外部変更 + 今回の置換」になる
      //   2. 'stale edit recovery' のデバッグログが 1 回だけ出る
      //   3. モデル向け結果に、変更されていた旨と編集後の行が含まれる
      //   4. キャッシュエントリに readBaselineNeedsRefresh: true（読み込みの基準を更新すべき）が付き、
      //      モデルの履歴にはファイル内容が無い（readResidentInHistory: false）と記録される
      //   5. 続く編集も「回復チェック」を経由して成功する（確認ダイアログ表示だけでは状態が変わらない）
      it('recovers when a previously read text file changed elsewhere and old_string matches uniquely', async () => {
        seedFile(filePath, 'header-v1\ntarget line\nfooter\n');
        modifyExternally(filePath, 'header-v2\ntarget line\nfooter\n');

        const result = await run(edit(filePath, 'target line', 'updated line'));

        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe('header-v2\nupdated line\nfooter\n');
        expect(
          mockRecoveryDebug.mock.calls.filter(
            ([message]) => message === 'stale edit recovery',
          ),
        ).toEqual([['stale edit recovery', { path: filePath }]]);
        expect(result.llmContent).toContain(
          `The file: ${filePath} has been updated.`,
        );
        expect(result.llmContent).toContain(
          'The file had been modified since it was last read in this session',
        );
        expect(result.llmContent).toMatch(
          /Showing lines \d+-\d+ of \d+ from the edited file:/,
        );
        const postCheck = fileReadCache.check(fs.statSync(filePath));
        expect(postCheck.state).toBe('fresh');
        if (postCheck.state === 'fresh') {
          expect(postCheck.entry.readBaselineNeedsRefresh).toBe(true);
          expect(postCheck.entry.readResidentInHistory).toBe(false);
        }
        await confirm(edit(filePath, 'updated line', 'again'));
        if (postCheck.state === 'fresh') {
          expect(postCheck.entry.readBaselineNeedsRefresh).toBe(true);
        }
        const followup = await run(edit(filePath, 'updated line', 'again'));
        expect(followup.error).toBeUndefined();
        expect(followup.llmContent).toContain('recovery checks');
        expect(readText(filePath)).toBe('header-v2\nagain\nfooter\n');
      });

      // 【補足】外部変更で対象行が別の場所（if 文の中）へ移動していても、現在の内容で一意に一致すればそこを置換する。
      // 「元の意味上の位置」を保証できないので、結果に実際の編集箇所を示してモデルに確認させる。
      it('replaces the current unique target without claiming its original semantic location', async () => {
        seedFile(filePath, 'a\nawait save();\nb\n');
        modifyExternally(filePath, 'a\nb\nif (x) { await save(); }\n');
        const result = await run(
          edit(filePath, 'await save();', 'await flushNow();'),
        );
        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe('a\nb\nif (x) { await flushNow(); }\n');
        expect(result.llmContent).toContain('if (x) { await flushNow(); }');
      });

      // 【補足】回復後でも、非テキスト（バイナリ等）として読まれたファイルは回復の対象外で、
      // 事前 Read エラー（読み直しても解決しない旨）を返すことを確認する。
      it('preserves the terminal non-text rejection after recovery', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');
        modifyExternally(filePath, 'header-v2\ntarget\n');
        expect(
          (await run(edit(filePath, 'target', 'updated'))).error,
        ).toBeUndefined();
        seedPriorRead(filePath, true, false);
        const result = await run(edit(filePath, 'updated', 'again'));
        expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
        expect(result.llmContent).toContain('binary');
        expect(readText(filePath)).toBe('header-v2\nupdated\n');
      });

      // 【補足】書き込みが「一時ファイルに書いて rename する」原子的置換（inode が毎回変わる）でも、
      // 回復状態（readBaselineNeedsRefresh）が連続する編集の間で引き継がれることを確認する。
      it('carries recovery state across atomic inode replacement on consecutive edits', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');
        modifyExternally(filePath, 'header-v2\ntarget\n');
        vi.spyOn(fsService, 'writeTextFile').mockImplementation(
          async (params) => {
            const replacement = `${params.path}.replacement`;
            fs.writeFileSync(replacement, params.content);
            fs.renameSync(replacement, params.path);
            return {};
          },
        );
        for (const [oldText, newText] of [
          ['target', 'updated'],
          ['updated', 'again'],
        ]) {
          const beforeInode = fs.statSync(filePath).ino;
          const result = await run(edit(filePath, oldText, newText));
          expect(result.error).toBeUndefined();
          expect(result.llmContent).toContain('recovery checks');
          expect(fs.statSync(filePath).ino).not.toBe(beforeInode);
          const current = fileReadCache.check(fs.statSync(filePath));
          expect(current.state).toBe('fresh');
          if (current.state === 'fresh')
            expect(current.entry.readBaselineNeedsRefresh).toBe(true);
        }
        expect(readText(filePath)).toBe('header-v2\nagain\n');
      });

      it.each([
        'replace_all',
        'no-op',
        'fuzzy',
        'multiple',
        'permission',
      ] as const)(
        // 【補足】回復後に指紋が「最新」になっていても、回復チェックを迂回させないことを確認する。
        // 回復の条件を満たさない次の 5 パターンでは FILE_CHANGED_SINCE_READ で拒否される:
        // replace_all / 変更なし / 曖昧一致（空白違い）/ 複数一致 / ReadFile に ask ルールがある（確認なしで読めない）。
        'does not bypass recovery checks on a fresh fingerprint (%s)',
        async (reason) => {
          seedFile(filePath, 'header-v1\ntarget\n');
          modifyExternally(filePath, 'header-v2\ntarget\n');
          expect(
            (await run(edit(filePath, 'target', 'updated updated'))).error,
          ).toBeUndefined();
          const params = edit(filePath, 'updated updated', 'again');
          if (reason === 'replace_all') params.replace_all = true;
          if (reason === 'no-op') params.new_string = params.old_string;
          if (reason === 'fuzzy') params.old_string = 'updated  updated';
          if (reason === 'multiple') params.old_string = 'updated';
          if (reason === 'permission') {
            const pm = new PermissionManager({
              getPermissionsAllow: () => undefined,
              getPermissionsAsk: () => ['ReadFile'],
              getPermissionsDeny: () => undefined,
              getProjectRoot: () => rootDir,
              getCwd: () => rootDir,
            });
            pm.initialize();
            mockConfig.getPermissionManager = () => pm;
          }
          const result = await run(params);
          expect(result.error?.type).toBe(
            ToolErrorType.FILE_CHANGED_SINCE_READ,
          );
          expect(readText(filePath)).toBe('header-v2\nupdated updated\n');
        },
      );

      // 【補足】外部変更後に複数一致する場合は回復せず、件数不一致ではなく FILE_CHANGED_SINCE_READ を返す
      // （モデルには「まず読み直すべき」と伝えるのが正しいため）。回復ログも出ない。
      it('rejects with FILE_CHANGED_SINCE_READ when stale file has multiple matches', async () => {
        seedFile(filePath, 'target\nfooter\n');
        modifyExternally(filePath, 'target\nmiddle\ntarget\nfooter\n');

        const result = await run(edit(filePath, 'target', 'updated'));

        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
        expect(result.error?.type).not.toBe(
          ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
        );
        expect(readText(filePath)).toBe('target\nmiddle\ntarget\nfooter\n');
        expect(mockRecoveryDebug).not.toHaveBeenCalled();
      });

      // 【補足】確認ダイアログを準備しただけでは書き込みも回復ログも発生しない（回復の記録は実際の実行時のみ）。
      it('does not log a successful recovery while only preparing confirmation', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');
        modifyExternally(filePath, 'header-v2\ntarget\n');

        const details = await confirm(edit(filePath, 'target', 'updated'));

        expect(details.type).toBe('edit');
        expect(readText(filePath)).toBe('header-v2\ntarget\n');
        expect(mockRecoveryDebug).not.toHaveBeenCalled();
      });

      it('rejects with FILE_CHANGED_SINCE_READ when replace_all is true on a stale file', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');
        modifyExternally(filePath, 'header-v2\ntarget\n');

        const result = await run(
          edit(filePath, 'target', 'updated', { replace_all: true }),
        );

        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
        expect(readText(filePath)).toBe('header-v2\ntarget\n');
      });

      // 【補足】外部変更後は、曖昧一致（全角引用符 “” と半角 "" の違いなど）では回復しない。完全一致のみ許可する。
      it('rejects fuzzy-only matches on a stale file (exact literal only)', async () => {
        seedFile(filePath, 'v1\nconst s = \u201Chello\u201D;\n');
        modifyExternally(filePath, 'v2\nconst s = \u201Chello\u201D;\n');

        const result = await run(
          edit(filePath, 'const s = "hello";', 'const s = "bye";'),
        );

        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
        expect(readText(filePath)).toBe('v2\nconst s = \u201Chello\u201D;\n');
      });

      it('rejects when prior read was non-cacheable (cacheable: false)', async () => {
        fs.writeFileSync(filePath, 'v1\ntarget\n', 'utf8');
        seedPriorRead(filePath, true, false);
        modifyExternally(filePath, 'v2\ntarget\n');

        const result = await run(edit(filePath, 'target', 'updated'));

        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
      });

      // 【補足】確認なしで read_file できないファイルでは回復しない（回復は暗黙の再読み込みなので、読む権限の迂回になるため）。
      // 順に確認するケース: ワークスペース外 / ワークスペース外だが ReadFile の allow ルールあり（既定権限が allow でない）/
      // .qwenignore の対象 / ReadFile に ask または deny ルールがある。
      it('rejects when Read permission is not auto-allowed (outside workspace, qwenignore, or PM rule)', async () => {
        const outsidePath = path.join(tempDir, 'outside.txt');
        seedFile(outsidePath, 'v1\ntarget\n');
        modifyExternally(outsidePath, 'v2\ntarget\n');
        const outsideResult = await run(edit(outsidePath, 'target', 'updated'));
        expect(outsideResult.error?.type).toBe(
          ToolErrorType.FILE_CHANGED_SINCE_READ,
        );
        expect(readText(outsidePath)).toBe('v2\ntarget\n');

        const allowReadManager = new PermissionManager({
          getPermissionsAllow: () => ['ReadFile'],
          getPermissionsAsk: () => undefined,
          getPermissionsDeny: () => undefined,
          getProjectRoot: () => rootDir,
          getCwd: () => rootDir,
        });
        allowReadManager.initialize();
        const allowReadConfig = {
          ...mockConfig,
          getPermissionManager: () => allowReadManager,
        } as unknown as Config;
        const allowedRuleResult = await new EditTool(allowReadConfig)
          .build(edit(outsidePath, 'target', 'updated'))
          .execute(new AbortController().signal);
        expect(allowedRuleResult.error?.type).toBe(
          ToolErrorType.FILE_CHANGED_SINCE_READ,
        );
        expect(readText(outsidePath)).toBe('v2\ntarget\n');

        fs.writeFileSync(path.join(rootDir, '.qwenignore'), 'ignored.txt\n');
        const ignoredPath = path.join(rootDir, 'ignored.txt');
        seedFile(ignoredPath, 'v1\ntarget\n');
        modifyExternally(ignoredPath, 'v2\ntarget\n');
        const fileService = new FileDiscoveryService(rootDir);
        const ignoredConfig = {
          ...mockConfig,
          getFileService: () => fileService,
        } as unknown as Config;
        const ignoredResult = await new EditTool(ignoredConfig)
          .build(edit(ignoredPath, 'target', 'updated'))
          .execute(new AbortController().signal);
        expect(ignoredResult.error?.type).toBe(
          ToolErrorType.FILE_CHANGED_SINCE_READ,
        );

        for (const rule of ['ask', 'deny'] as const) {
          const pm = new PermissionManager({
            getPermissionsAllow: () => undefined,
            getPermissionsAsk: () =>
              rule === 'ask' ? ['ReadFile'] : undefined,
            getPermissionsDeny: () =>
              rule === 'deny' ? ['ReadFile'] : undefined,
            getProjectRoot: () => rootDir,
            getCwd: () => rootDir,
          });
          pm.initialize();
          const pmConfig = {
            ...mockConfig,
            getPermissionManager: () => pm,
          } as unknown as Config;
          seedFile(filePath, 'v1\ntarget\n');
          modifyExternally(filePath, 'v2\ntarget\n');
          const pmResult = await new EditTool(pmConfig)
            .build(edit(filePath, 'target', 'updated'))
            .execute(new AbortController().signal);
          expect(pmResult.error?.type).toBe(
            ToolErrorType.FILE_CHANGED_SINCE_READ,
          );
        }
      });

      it.each([false, true])(
        // 【補足】確認ダイアログ表示時点のファイル内容は「凍結スナップショット」として保存され、実行時にはその
        // スナップショットと比較される。ダイアログ表示中に並行して Read が行われキャッシュが「最新」になっても、
        // その後さらにファイルが変わっていれば（changed=true）拒否し、変わっていなければ実行する。
        // ユーザーが承認した差分と実際の書き込みがずれないようにするための仕組み。
        'checks the frozen snapshot after a concurrent Read (changed=%s)',
        async (changed) => {
          seedFile(filePath, 'header-v1\ntarget\n');
          modifyExternally(filePath, 'header-v2\ntarget\n');
          const inv = tool.build(edit(filePath, 'target', 'updated'));
          const details = await inv.getConfirmationDetails(
            new AbortController().signal,
          );
          expect(details.type).toBe('edit');
          if (details.type === 'edit') {
            expect(details.warnings).toEqual([
              expect.stringContaining('changed since'),
            ]);
          }
          if (changed)
            modifyExternally(filePath, 'header-v3\ntarget\n', 120_000);
          seedPriorRead(filePath);
          expect(fileReadCache.check(fs.statSync(filePath)).state).toBe(
            'fresh',
          );
          const result = await inv.execute(new AbortController().signal);
          if (changed) {
            expect(result.error?.type).toBe(
              ToolErrorType.FILE_CHANGED_SINCE_READ,
            );
            expect(result.llmContent).toContain('snapshot captured');
            expect(result.llmContent).not.toContain('mtime or size changed');
            expect(readText(filePath)).toBe('header-v3\ntarget\n');
          } else {
            expect(result.error).toBeUndefined();
            expect(readText(filePath)).toBe('header-v2\nupdated\n');
          }
        },
      );

      // 【補足】確認待ちの編集がある間に、別の回復付き編集が実行されて指紋が更新された場合も、
      // 確認待ちの編集はスナップショット不一致として拒否されることを確認する。
      it('reports a frozen snapshot mismatch after another recovered edit refreshes the fingerprint', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');
        modifyExternally(filePath, 'header-v2\ntarget\n');
        expect(
          (await run(edit(filePath, 'target', 'updated'))).error,
        ).toBeUndefined();
        const pending = tool.build(edit(filePath, 'updated', 'final'));
        await pending.getConfirmationDetails(new AbortController().signal);

        expect(
          (await run(edit(filePath, 'updated', 'concurrent update'))).error,
        ).toBeUndefined();
        const current = fileReadCache.check(fs.statSync(filePath));
        expect(current.state).toBe('fresh');
        if (current.state === 'fresh') {
          expect(current.entry.readBaselineNeedsRefresh).toBe(true);
        }

        const result = await pending.execute(new AbortController().signal);
        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
        expect(result.llmContent).toContain('snapshot captured');
        expect(result.llmContent).not.toContain('mtime or size changed');
        expect(readText(filePath)).toBe('header-v2\nconcurrent update\n');
      });

      // 【補足】外部変更が無い通常の確認ダイアログには「変更されている」警告を付けない。
      it('does not attach a stale warning to a fresh confirmation', async () => {
        seedFile(filePath, 'target\n');
        const details = await confirm(edit(filePath, 'target', 'updated'));
        if (details.type === 'edit') expect(details.warnings).toBeUndefined();
      });

      // 【補足】ワークスペース外でも、本番で既定に読み取りが許可されている場所（プロジェクトの一時ディレクトリ等）なら回復できる。
      it('uses production default-read roots outside the workspace', async () => {
        const target = path.join(
          mockConfig.storage.getProjectTempDir(),
          'target.txt',
        );
        fs.mkdirSync(path.dirname(target), { recursive: true });
        seedFile(target, 'v1\ntarget\n');
        modifyExternally(target, 'v2\ntarget\n');
        const result = await run(edit(target, 'target', 'updated'));
        expect(result.error).toBeUndefined();
        expect(readText(target)).toBe('v2\nupdated\n');
      });

      // 【補足】自動メモリ（auto memory）の管理対象ファイルは回復できるが、同じベースディレクトリにある
      // 管理対象外の非公開ランタイムファイル（settings.json）は回復の対象にしない。
      // vi.stubEnv() で環境変数を一時的に差し替え、メモリのベースディレクトリを一時ディレクトリに向けている。
      it('allows only managed memory paths, not adjacent private runtime files', async () => {
        vi.stubEnv(
          'QWEN_CODE_MEMORY_BASE_DIR',
          path.join(fs.realpathSync(tempDir), 'memory-base'),
        );
        vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '0');
        const memoryFile = path.join(getAutoMemoryRoot(rootDir), 'notes.md');
        fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
        seedFile(memoryFile, 'v1\ntarget\n');
        modifyExternally(memoryFile, 'v2\ntarget\n');
        const allowed = await run(edit(memoryFile, 'target', 'updated'));
        expect(allowed.error).toBeUndefined();
        const privateFile = path.join(tempDir, 'memory-base', 'settings.json');
        seedFile(privateFile, 'v1\ntarget\n');
        modifyExternally(privateFile, 'v2\ntarget\n');
        const rejected = await run(edit(privateFile, 'target', 'updated'));
        expect(rejected.error?.type).toBe(
          ToolErrorType.FILE_CHANGED_SINCE_READ,
        );
        expect(readText(privateFile)).toBe('v2\ntarget\n');
      });

      // 【補足】スコープ付き I/O（textFileIo）を使う環境では回復を試みない（実装側の canAutoReadFileForStaleRecovery が false）。
      it('does not recover through scoped text I/O', async () => {
        seedFile(filePath, 'v1\ntarget\n');
        modifyExternally(filePath, 'v2\ntarget\n');
        const io: TextFileIo = {
          inspect: async () => ({
            kind: 'file',
            response: await fsService.readTextFile({ path: filePath }),
            stats: fs.statSync(filePath),
          }),
          withMutation: async (_path, signal, operation) =>
            operation({
              original: await io.inspect(filePath, signal),
              write: async (params) => {
                await fsService.writeTextFile(params);
                return fs.statSync(filePath);
              },
            }),
        };
        Object.assign(fsService, { textFileIo: io });
        const result = await run(edit(filePath, 'target', 'updated'));
        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
        expect(readText(filePath)).toBe('v2\ntarget\n');
      });

      // 【補足】確認ダイアログ時点（回復状態）のスナップショットを固定し、承認待ちの間にさらに外部変更があれば拒否する。
      // エラーメッセージは「mtime やサイズが変わった」ではなく「確認時に取得したスナップショットと違う」と伝える。
      it('pins confirmed stale snapshot and rejects if file changes again before execute', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');
        modifyExternally(filePath, 'header-v2\ntarget\n');

        const inv = tool.build(edit(filePath, 'target', 'updated'));
        const details = await inv.getConfirmationDetails(
          new AbortController().signal,
        );
        expect(details.type).toBe('edit');

        // Another external write lands while waiting for confirmation.
        // 確認待ちの間に、別の外部書き込みが発生する。
        modifyExternally(filePath, 'header-v3\ntarget\n', 120_000);
        const result = await inv.execute(new AbortController().signal);

        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
        expect(result.llmContent).toContain('snapshot captured');
        expect(result.llmContent).not.toContain('mtime or size changed');
        expect(readText(filePath)).toBe('header-v3\ntarget\n');
      });

      // 【補足】確認時のスナップショットと一致していれば、回復状態のままでも実行できる。
      it('applies confirmed stale edit when file matches the confirmed snapshot', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');
        modifyExternally(filePath, 'header-v2\ntarget\n');

        const inv = tool.build(edit(filePath, 'target', 'updated'));
        await inv.getConfirmationDetails(new AbortController().signal);
        const result = await inv.execute(new AbortController().signal);

        expect(result.error).toBeUndefined();
        expect(readText(filePath)).toBe('header-v2\nupdated\n');
      });

      // 【補足】確認時には最新だったのに、実行前に外部変更された場合は拒否する（承認時に見せた差分と違うため）。
      it('rejects fresh-confirmed edit that becomes stale before execute', async () => {
        seedFile(filePath, 'header-v1\ntarget\n');

        const inv = tool.build(edit(filePath, 'target', 'updated'));
        await inv.getConfirmationDetails(new AbortController().signal);

        modifyExternally(filePath, 'header-v2\ntarget\n');
        const result = await inv.execute(new AbortController().signal);

        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
        expect(readText(filePath)).toBe('header-v2\ntarget\n');
      });

      // 【補足】外部変更後の no-op 編集、および確認後にファイルが削除された場合も FILE_CHANGED_SINCE_READ になる。
      it('rejects no-op edits (old_string === new_string) and vanished files after confirmation with FILE_CHANGED_SINCE_READ', async () => {
        seedFile(filePath, 'v1\ntarget\n');
        modifyExternally(filePath, 'v2\ntarget\n');

        const noopResult = await run(edit(filePath, 'target', 'target'));
        expect(noopResult.error?.type).toBe(
          ToolErrorType.FILE_CHANGED_SINCE_READ,
        );

        const inv = tool.build(edit(filePath, 'target', 'updated'));
        await inv.getConfirmationDetails(new AbortController().signal);
        fs.unlinkSync(filePath);
        const deletedResult = await inv.execute(new AbortController().signal);
        expect(deletedResult.error?.type).toBe(
          ToolErrorType.FILE_CHANGED_SINCE_READ,
        );
      });
    });
  });

  describe.skipIf(process.platform === 'win32')(
    // 【補足】モデルが `@` 補完などからシェル風にエスケープしたパス（`my\ spaced\ file.txt`）を渡しても、
    // 内部でエスケープを外した実パスで読み書きできることを end-to-end で確認する（Windows は除外）。
    'escaped paths with spaces (end-to-end)',
    () => {
      it('should read and edit a file whose name contains spaces when given an escaped path', async () => {
        const realPath = path.join(rootDir, 'my spaced file.txt');
        // Prior-read enforcement is keyed off the *unescaped* path EditTool
        // resolves internally; seed that real path so this test exercises
        // the escape handling, not the enforcement layer.
        // 事前 Read の強制は EditTool が内部で解決した「エスケープを外した」パスをキーにしている。
        // その実パスで seed しておき、このテストが強制チェック層ではなくエスケープ処理を検証するようにする。
        seedFile(realPath, 'Hello old world!');
        autoEditOnce();

        // Pass an ESCAPED path (as the LLM might from at-completion)
        // エスケープされたパスを渡す（LLM が @ 補完から渡しうる形）
        const result = await run(
          edit(path.join(rootDir, 'my\\ spaced\\ file.txt')),
        );

        // Should succeed — not fail with file-not-found
        // 成功するべき ―― file-not-found で失敗してはならない
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toBe(
          `The file: ${realPath} has been updated.`,
        );
        expect(result.llmContent).not.toMatch(/Showing lines/);
        expect(readText(realPath)).toBe('Hello new world!');
      });

      it('should fail gracefully when escaped path points to nonexistent file', async () => {
        const result = await run(
          edit(path.join(rootDir, 'nonexistent\\ file.txt')),
        );

        // Should report file-not-found (unescaped path used, file truly doesn't exist)
        // file-not-found を報告するべき（エスケープを外したパスが使われ、ファイルは本当に存在しない）
        expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
      });
    },
  );

  // 【補足】ワークスペース境界の検証。Edit は外部パスにも対応しているので、引数検証ではワークスペース外も許可する
  // （安全性は権限判定と確認ダイアログで担保する）。
  describe('workspace boundary validation', () => {
    it('should validate paths are within workspace root', () => {
      expect(
        tool.validateToolParams(edit(path.join(rootDir, 'file.txt'))),
      ).toBeNull();
    });

    it('should allow paths outside workspace root (external path support)', () => {
      const error = tool.validateToolParams(
        edit('/etc/passwd', 'root', 'hacked'),
      );
      expect(error).toBeNull();
    });
  });
});

// 【補足】/autofix-pr のバックグラウンド修復を開いた状態を作るヘルパー（packages/core/src/tools/autofix-pr-grants.ts の API を使用）:
//   1. grantUnattendedFixes: worktree に対する無人修復の許可を与える
//   2. recordConfirmedWatch / recordWatchTask: PR #3 の監視が確認済みで、タスクがあることを記録する
//   3. openBackgroundFix: バックグラウンド修復を開始する
//   4. attach: 修復エージェント（agentId）を紐付け、`${agentId}-child` をその子エージェントとして認める
// 'team memory' の describe 内のテストで、修復 worktree への書き込み確認の要否を検証するのに使う。
async function openFixAt(worktree: string, agentId: string) {
  grantUnattendedFixes('s-write', {
    pr: 3,
    worktree: canonicalWorktreePath(worktree),
    check: async () => true,
    open: async () => ({ task: 't' }),
    close: async () => {},
  });
  recordConfirmedWatch('s-write', {
    pr: 3,
    repo: 'o/r',
    host: null,
    targetDir: path.dirname(worktree),
    preparedAt: null,
    worktree: canonicalWorktreePath(worktree),
    authorCanPush: true,
  });
  recordWatchTask('s-write', 3, { task: 't', reply: true, instructions: '' });
  const fix = await openBackgroundFix(
    's-write',
    worktree,
    new AbortController().signal,
  );
  // The fix agent started `${agentId}-child`.
  // 修復エージェントは `${agentId}-child` を起動した（ことにする）。
  fix.attach(
    agentId,
    () => {},
    (id) => id === `${agentId}-child`,
  );
  return fix;
}
