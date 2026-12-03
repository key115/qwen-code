/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-export.ts の exportSessionTranscript() の単体テスト。
// - 検証対象は「どのストレージ（アクティブ/アーカイブ）から会話記録を読むか」と
//   「HTML 形式のときに元レコード（messages）が整形関数へ渡るか」の 2 点。
// - 整形処理そのもの（packages/cli/src/ui/utils/export/）は vi.mock で丸ごとスタブにし、
//   SessionService の読み込みメソッドは vi.spyOn でプロトタイプ単位に差し替えて、
//   ディスク I/O なしで分岐だけを確認する。
// - 本体の主な呼び出し元は packages/cli/src/serve/routes/session.ts の handleSessionExport()。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionService,
  type ResumedSessionData,
} from '@qwen-code/qwen-code-core';
import {
  collectSessionData,
  generateExportFilename,
  normalizeSessionData,
  toHtml,
  toJson,
  toJsonl,
  toMarkdown,
} from '../../ui/utils/export/index.js';
import {
  ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES,
  exportSessionTranscript,
} from './session-export.js';

// 【補足】エクスポート整形モジュールをモック化する。vi.mock はファイル先頭へ巻き上げ（hoist）られ、
// 上の import もこのモックを受け取る。各関数は vi.fn() の空実装で、戻り値は beforeEach で設定する。
vi.mock('../../ui/utils/export/index.js', () => ({
  collectSessionData: vi.fn(),
  generateExportFilename: vi.fn(),
  normalizeSessionData: vi.fn(),
  toHtml: vi.fn(),
  toJson: vi.fn(),
  toJsonl: vi.fn(),
  toMarkdown: vi.fn(),
}));

// 【補足】テスト用の固定セッション ID と、loadSession()/loadArchivedSession() が返す読み込み結果。
// messages を空にしておけば整形処理の中身に依存せずに済む。
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionData: ResumedSessionData = {
  conversation: {
    sessionId,
    projectHash: 'project-hash',
    startTime: '2025-01-01T00:00:00.000Z',
    lastUpdated: '2025-01-01T00:00:00.000Z',
    messages: [],
  },
  filePath: '/workspace/session.jsonl',
  lastCompletedUuid: null,
};

describe('exportSessionTranscript', () => {
  // 【補足】毎テストでモックの呼び出し履歴を消し、整形関数に最小限の戻り値を設定する。
  // normalizeSessionData は受け取った値をそのまま返す恒等関数にしている。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(collectSessionData).mockResolvedValue({
      sessionId,
      startTime: sessionData.conversation.startTime,
      messages: [],
    });
    vi.mocked(normalizeSessionData).mockImplementation((data) => data);
    vi.mocked(generateExportFilename).mockReturnValue('session.json');
    vi.mocked(toHtml).mockReturnValue('');
    vi.mocked(toJson).mockReturnValue('{}');
    vi.mocked(toJsonl).mockReturnValue('');
    vi.mocked(toMarkdown).mockReturnValue('');
  });

  // 【補足】vi.spyOn で差し替えた SessionService.prototype のメソッドを元に戻す
  // （プロトタイプへの変更は他のテストファイルにも波及し得るため必ず復元する）。
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】archiveState='archived' のとき、アーカイブ領域用の loadArchivedSession() が
  // サイズ上限（256 MiB）付きで呼ばれ、通常の loadSession() は呼ばれないことを確認する。
  // 上限定数の値自体も固定し、うっかり緩められる（メモリ枯渇の危険）のを防ぐ。
  it('loads archived storage when archiveState is archived', async () => {
    const loadArchivedSession = vi
      .spyOn(SessionService.prototype, 'loadArchivedSession')
      .mockResolvedValue(sessionData);
    const loadSession = vi.spyOn(SessionService.prototype, 'loadSession');

    await exportSessionTranscript({
      workspaceCwd: '/workspace',
      sessionId,
      format: 'json',
      archiveState: 'archived',
    });

    expect(ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES).toBe(256 * 1024 * 1024);
    expect(loadArchivedSession).toHaveBeenCalledWith(sessionId, {
      maxBytes: ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES,
    });
    expect(loadSession).not.toHaveBeenCalled();
  });

  // 【補足】archiveState を省略した既定の経路では通常領域の loadSession() だけが使われ、
  // アーカイブ側は呼ばれないことを確認する（既存の呼び出し元の挙動を変えないための回帰テスト）。
  it('loads active storage when archiveState is omitted', async () => {
    const loadArchivedSession = vi.spyOn(
      SessionService.prototype,
      'loadArchivedSession',
    );
    const loadSession = vi
      .spyOn(SessionService.prototype, 'loadSession')
      .mockResolvedValue(sessionData);

    await exportSessionTranscript({
      workspaceCwd: '/workspace',
      sessionId,
      format: 'json',
    });

    expect(loadSession).toHaveBeenCalledWith(sessionId);
    expect(loadArchivedSession).not.toHaveBeenCalled();
  });

  // 【補足】HTML 形式では正規化データに加えて元レコード（conversation.messages）が
  // toHtml の第 2 引数に渡ることを確認する。HTML 描画は元レコードから投影する実装のため、
  // 渡し忘れると内容が欠落する（session-export.ts の ExportFormatDefinition.render のコメント参照）。
  it('passes original records to the HTML document renderer', async () => {
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      sessionData,
    );

    await exportSessionTranscript({
      workspaceCwd: '/workspace',
      sessionId,
      format: 'html',
    });

    expect(toHtml).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId }),
      sessionData.conversation.messages,
    );
  });
});
