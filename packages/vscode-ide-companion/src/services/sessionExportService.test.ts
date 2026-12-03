/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: sessionExportService.ts のユニットテスト。
// VS Code のチャット入力欄で `/export html` などと打つと、
// webview/handlers/SessionMessageHandler.ts が parseExportSlashCommand() でコマンドを判定し、
// exportSessionToFile() で会話履歴をファイルに保存する。ここではその 2 関数を検証する。
// 外部依存（core の SessionService、CLI パッケージのエクスポート関数群、fs、vscode API）は
// すべてモックに置き換え、「どの関数がどんな引数で呼ばれるか」「戻り値がどうなるか」だけを見る。

// 【補足】vi.hoisted() で作ったモック関数は、ファイル先頭へ巻き上げられる vi.mock() の
// ファクトリ関数内からも参照できる（通常の const だと巻き上げ時点では未初期化でエラーになる）。
const {
  mockLoadSession,
  mockCollectSessionData,
  mockNormalizeSessionData,
  mockToHtml,
  mockToMarkdown,
  mockToJson,
  mockToJsonl,
  mockGenerateExportFilename,
  mockWriteFile,
  mockShowSaveDialog,
} = vi.hoisted(() => ({
  mockLoadSession: vi.fn(),
  mockCollectSessionData: vi.fn(),
  mockNormalizeSessionData: vi.fn(),
  mockToHtml: vi.fn(),
  mockToMarkdown: vi.fn(),
  mockToJson: vi.fn(),
  mockToJsonl: vi.fn(),
  mockGenerateExportFilename: vi.fn(),
  mockWriteFile: vi.fn(),
  mockShowSaveDialog: vi.fn(),
}));

// 【補足】core の SessionService をダミークラスに差し替える。本物はディスク上の JSONL を
// 読むが、テストでは loadSession() の戻り値を mockLoadSession で自由に決められるようにする。
vi.mock('@qwen-code/qwen-code-core', () => {
  class SessionService {
    constructor(_cwd: string) {}

    async loadSession(_sessionId: string) {
      return mockLoadSession();
    }
  }

  return {
    SessionService,
  };
});

// 【補足】CLI パッケージが提供するエクスポート処理（データ収集・正規化・各形式への変換・
// ファイル名生成）をモック化する。VS Code 拡張は CLI と同じ変換ロジックを再利用しており、
// ここでは「正しい順序・引数で呼び出しているか」だけを検証する。
vi.mock('@qwen-code/qwen-code/export', () => ({
  collectSessionData: mockCollectSessionData,
  normalizeSessionData: mockNormalizeSessionData,
  toHtml: mockToHtml,
  toMarkdown: mockToMarkdown,
  toJson: mockToJson,
  toJsonl: mockToJsonl,
  generateExportFilename: mockGenerateExportFilename,
}));

// 【補足】実際にファイルを書かないよう writeFile をモック化する。
vi.mock('node:fs/promises', () => ({
  writeFile: mockWriteFile,
}));

// 【補足】'vscode' モジュールは VS Code の拡張ホスト内でしか存在しないため、
// Vitest（素の Node.js）で動かすには必ずモックが必要。保存ダイアログ（showSaveDialog）と
// Uri.file() だけを最小限で用意している。
vi.mock('vscode', () => ({
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
  },
  window: {
    showSaveDialog: mockShowSaveDialog,
  },
}));

import {
  exportSessionToFile,
  parseExportSlashCommand,
} from './sessionExportService.js';

// 【補足】ディスクから読んだ想定の「生」レコード。HTML 変換（toHtml）には正規化後のデータとは
// 別に、この生レコード配列もそのまま渡されることを後のテストで確認する。
const rawSessionRecord = {
  uuid: 'raw-record-1',
  parentUuid: null,
  type: 'user',
  message: { role: 'user', parts: [{ text: 'raw transcript record' }] },
};

describe('sessionExportService', () => {
  // 【補足】各テストの前に呼び出し履歴をクリアし、「セッションが正常に読める」既定の
  // 振る舞いを設定し直す。失敗系のテストは必要なモックだけを上書きする。
  beforeEach(() => {
    vi.clearAllMocks();

    mockLoadSession.mockResolvedValue({
      conversation: {
        sessionId: 'session-1',
        startTime: '2025-01-01T00:00:00Z',
        messages: [rawSessionRecord],
      },
    });
    mockCollectSessionData.mockResolvedValue({
      sessionId: 'session-1',
      startTime: '2025-01-01T00:00:00Z',
      messages: [{ role: 'user', content: 'normalized export message' }],
    });
    mockNormalizeSessionData.mockImplementation((data) => data);
    mockToHtml.mockReturnValue('<html>export</html>');
    mockToMarkdown.mockReturnValue('# export');
    mockToJson.mockReturnValue('{"ok":true}');
    mockToJsonl.mockReturnValue('{"ok":true}');
    mockGenerateExportFilename.mockImplementation(
      (format: string) => `qwen-export.${format}`,
    );
  });

  // 【補足】入力文字列が /export コマンドかを判定するパーサーの検証。
  // null は「/export ではないので通常のメッセージとして CLI へ送る」という意味、
  // 例外は「/export だが使い方が誤っている」という意味で、呼び出し側が区別して扱う。
  describe('parseExportSlashCommand', () => {
    // 【補足】通常の文章や他のスラッシュコマンドを横取りしないことを確認する。
    it('returns null for non-export input', () => {
      expect(parseExportSlashCommand('hello')).toBeNull();
      expect(parseExportSlashCommand('/model')).toBeNull();
    });

    // 【補足】形式を省略した /export（末尾空白のみも含む）はエラーにする。
    // 既定の形式を勝手に選ばず、ユーザーに明示させる仕様。
    it('requires an explicit subcommand for bare /export', () => {
      expect(() => parseExportSlashCommand('/export')).toThrow(
        "Command '/export' requires a subcommand.",
      );
      expect(() => parseExportSlashCommand('/export   ')).toThrow(
        "Command '/export' requires a subcommand.",
      );
    });

    // 【補足】形式名は大文字小文字を区別せず、小文字に正規化して返す（JSON → json）。
    it('returns the requested export format', () => {
      expect(parseExportSlashCommand('/export html')).toBe('html');
      expect(parseExportSlashCommand('/export md')).toBe('md');
      expect(parseExportSlashCommand('/export JSON')).toBe('json');
    });

    // 【補足】未対応の形式（csv）や余分な引数がある場合は、使える形式を案内するエラーにする。
    it('rejects unsupported export arguments', () => {
      expect(() => parseExportSlashCommand('/export csv')).toThrow(
        'Unsupported /export format. Use /export html, /export md, /export json, or /export jsonl.',
      );
      expect(() => parseExportSlashCommand('/export md extra')).toThrow(
        'Unsupported /export format. Use /export html, /export md, /export json, or /export jsonl.',
      );
    });

    // 【補足】Webview の入力欄はカーソル位置確保などのためにゼロ幅スペース（U+200B）を
    // 先頭に入れることがある。これが残っていても /export と認識できることを確認する。
    it('strips leading zero-width space placeholder before parsing', () => {
      expect(parseExportSlashCommand('\u200B/export html')).toBe('html');
      expect(parseExportSlashCommand('\u200B/export md')).toBe('md');
    });

    // 【補足】ゼロ幅スペースだけの入力は空文字扱いになり、/export ではないので null。
    it('returns null for zero-width space only input', () => {
      expect(parseExportSlashCommand('\u200B')).toBeNull();
    });
  });

  // 【補足】エクスポートの本処理の検証。流れは次のとおり:
  //   1. SessionService.loadSession() でセッションを読む（無ければエラー）
  //   2. collectSessionData() → normalizeSessionData() でエクスポート用データを作る
  //   3. 形式に応じた変換関数（toHtml など）で文字列化する
  //   4. VS Code の保存ダイアログで保存先を選ばせる（キャンセルなら null を返して終了）
  //   5. fs.writeFile() で UTF-8 として書き込み、ファイル名と URI を返す
  describe('exportSessionToFile', () => {
    // 【補足】正常系: 上記 1〜5 がすべて期待どおりの引数で実行されることを確認する。
    // toHtml の第 2 引数に生レコード配列が渡ることも検証している（HTML 出力は生データも使うため）。
    it('writes the exported session to the user-chosen path', async () => {
      const chosenPath = path.join('/workspace', 'qwen-export.html');
      mockShowSaveDialog.mockResolvedValue({ fsPath: chosenPath });

      const result = await exportSessionToFile({
        sessionId: 'session-1',
        cwd: '/workspace',
        format: 'html',
      });

      expect(mockCollectSessionData).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1' }),
        expect.anything(),
      );
      expect(mockNormalizeSessionData).toHaveBeenCalled();
      expect(mockToHtml).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-1' }),
        [rawSessionRecord],
      );
      expect(mockShowSaveDialog).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Export Session as HTML',
        }),
      );
      expect(mockWriteFile).toHaveBeenCalledWith(
        chosenPath,
        '<html>export</html>',
        'utf-8',
      );
      expect(result).toEqual({
        filename: 'qwen-export.html',
        uri: { fsPath: chosenPath },
      });
    });

    // 【補足】保存ダイアログでキャンセルされた（undefined が返る）場合は、エラーにせず
    // null を返し、ファイルも書かないことを確認する。
    it('returns null when the user cancels the save dialog', async () => {
      mockShowSaveDialog.mockResolvedValue(undefined);

      const result = await exportSessionToFile({
        sessionId: 'session-1',
        cwd: '/workspace',
        format: 'html',
      });

      expect(result).toBeNull();
      expect(mockWriteFile).not.toHaveBeenCalled();
    });

    // 【補足】セッションが読み込めない（まだ保存されていない新規セッションなど）場合は、
    // 利用者向けのメッセージ付きで例外（Promise の reject）になることを確認する。
    it('throws when the target session cannot be loaded', async () => {
      mockLoadSession.mockResolvedValue(undefined);

      await expect(
        exportSessionToFile({
          sessionId: 'missing-session',
          cwd: '/workspace',
          format: 'json',
        }),
      ).rejects.toThrow('No active session found to export.');
    });
  });
});
