/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: integration-tests/concurrent-runner/export-html-from-chatrecord-jsonl.js の単体テスト。
// このスクリプトは、セッション記録の JSONL（1 行 1 JSON。各行が ChatRecord = 会話の 1 メッセージ記録）を読み、
// CLI のエクスポート API（@qwen-code/qwen-code/export の toHtml など）で HTML に変換する。
// 重要な仕様: 旧形式の「エクスポート済み JSONL」（先頭が session_metadata 行）は安全に描画できないため拒否する。
// エクスポート API はビルド済み CLI が必要なので、テストではスタブ（stubExportApi）に差し替える。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  looksLikeChatRecord,
  looksLikeExportJsonl,
  readJsonlObjects,
  renderHtmlFromObjects,
  selectChatRecords,
} from '../../integration-tests/concurrent-runner/export-html-from-chatrecord-jsonl.js';

const LEGACY_REJECTION =
  'Legacy exported JSONL cannot be rendered safely; provide source ChatRecord JSONL.';

// 【補足】テスト用の最小 ChatRecord を作るファクトリ。overrides で一部フィールドだけ上書きできる
// （`...overrides` はスプレッド構文。後ろに書いたプロパティが前の値を上書きする）。
function chatRecord(overrides = {}) {
  return {
    uuid: 'rec-1',
    parentUuid: null,
    sessionId: 'sess-1',
    timestamp: '2026-01-02T03:04:05.000Z',
    type: 'user',
    cwd: '/work',
    version: '0.1.0',
    ...overrides,
  };
}

// 【補足】旧形式エクスポート JSONL の先頭行（session_metadata）を模したオブジェクト。拒否されるべき入力。
function legacyMetadata(overrides = {}) {
  return {
    type: 'session_metadata',
    sessionId: 'sess-1',
    startTime: '2026-01-02T03:04:05.000Z',
    ...overrides,
  };
}

/** Stand-in for `@qwen-code/qwen-code/export`, which needs built CLI output. （ビルド済み CLI を必要とする `@qwen-code/qwen-code/export` の代役。vi.fn() で呼び出し引数を後から検証できる） */
function stubExportApi() {
  return {
    collectSessionMetadata: vi.fn(async (conversation) => ({
      sessionId: conversation.sessionId,
      messageCount: conversation.messages.length,
    })),
    toHtml: vi.fn(() => '<html>rendered</html>'),
  };
}

// 【補足】一時ディレクトリに JSONL ファイルを書き出し、そのパスを返す。作ったディレクトリは afterEach で削除する。
const tempDirs = [];
function writeJsonl(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'chatrecord-jsonl-'));
  tempDirs.push(dir);
  const file = join(dir, 'input.jsonl');
  writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('selectChatRecords', () => {
  it('rejects legacy exported JSONL with the exact message', () => {
    // The behaviour this pins is a deliberate flip: legacy exports used to be
    // rendered through a separate path. Dropping the throw, or letting
    // looksLikeExportJsonl stop matching the legacy shape, must not pass
    // silently — that would put already-rendered markup back on the page
    // without the export API's document allowlist ever seeing it.
    // ここで固定する挙動は意図的な方針転換である: 以前は旧形式のエクスポートを別経路で描画していた。
    // throw を外したり、looksLikeExportJsonl が旧形式に一致しなくなったりしても気付かずに通ってはならない。
    // そうなると、エクスポート API の文書許可リスト（allowlist）を一度も通らない描画済みマークアップが
    // 再びページに載ってしまう（＝XSS などの安全性の穴になる）。
    expect(() => selectChatRecords([legacyMetadata()])).toThrow(
      LEGACY_REJECTION,
    );
  });

  it('rejects on the first line alone, even with real records behind it', () => {
    expect(() => selectChatRecords([legacyMetadata(), chatRecord()])).toThrow(
      LEGACY_REJECTION,
    );
  });

  it('accepts ChatRecords and drops entries that are not one', () => {
    const keep = chatRecord({ uuid: 'rec-keep' });
    const records = selectChatRecords([keep, { note: 'not a record' }]);

    expect(records).toEqual([keep]);
  });

  it('reports an empty input distinctly from an unrecognized one', () => {
    expect(() => selectChatRecords([])).toThrow('Input JSONL is empty.');
    expect(() => selectChatRecords([{ note: 'nope' }])).toThrow(
      'Unrecognized JSONL format (expected ChatRecord-per-line).',
    );
  });
});

describe('renderHtmlFromObjects', () => {
  it('renders the ChatRecord happy path through the export API', async () => {
    const api = stubExportApi();
    const records = [
      chatRecord({ uuid: 'rec-1', timestamp: '2026-01-02T03:04:05.000Z' }),
      chatRecord({ uuid: 'rec-2', timestamp: '2026-01-02T02:00:00.000Z' }),
    ];

    const html = await renderHtmlFromObjects(records, api);

    expect(html).toBe('<html>rendered</html>');
    // startTime is the earliest record, not the first one in file order.
    // startTime はファイル上の先頭行ではなく、最も古いタイムスタンプのレコードから取る。
    // 【補足】toHtml の第 1 引数（sessionData）の messages は空で、実レコードは第 2 引数で渡される点も確認している。
    expect(api.collectSessionMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        startTime: '2026-01-02T02:00:00.000Z',
        messages: records,
      }),
      expect.anything(),
    );
    const [sessionData, passedRecords] = api.toHtml.mock.calls[0];
    expect(passedRecords).toEqual(records);
    expect(sessionData).toEqual(
      expect.objectContaining({
        sessionId: 'sess-1',
        messages: [],
        metadata: { sessionId: 'sess-1', messageCount: 2 },
      }),
    );
  });

  it('never reaches the renderer for legacy exported JSONL', async () => {
    const api = stubExportApi();

    await expect(
      renderHtmlFromObjects([legacyMetadata()], api),
    ).rejects.toThrow(LEGACY_REJECTION);
    expect(api.collectSessionMetadata).not.toHaveBeenCalled();
    expect(api.toHtml).not.toHaveBeenCalled();
  });
});

describe('looksLikeExportJsonl', () => {
  it('matches only the legacy metadata header shape', () => {
    expect(looksLikeExportJsonl([legacyMetadata()])).toBe(true);
    expect(looksLikeExportJsonl([chatRecord()])).toBe(false);
    expect(looksLikeExportJsonl([legacyMetadata({ type: 'user' })])).toBe(
      false,
    );
    expect(
      looksLikeExportJsonl([legacyMetadata({ startTime: undefined })]),
    ).toBe(false);
  });
});

describe('looksLikeChatRecord', () => {
  it('requires every field the renderer reads', () => {
    expect(looksLikeChatRecord(chatRecord())).toBe(true);
    expect(looksLikeChatRecord(null)).toBe(false);
    // parentUuid may be null, but the key has to be present.
    // parentUuid は null でもよいが、キー自体は存在しなければならない。
    // 【補足】分割代入の残余（`...withoutParent`）で parentUuid だけを除いたオブジェクトを作っている。
    const { parentUuid: _dropped, ...withoutParent } = chatRecord();
    expect(looksLikeChatRecord(withoutParent)).toBe(false);
    expect(looksLikeChatRecord(chatRecord({ sessionId: 7 }))).toBe(false);
  });
});

describe('readJsonlObjects', () => {
  it('parses one object per line and skips blank lines', async () => {
    const file = writeJsonl([
      JSON.stringify(chatRecord({ uuid: 'rec-1' })),
      '',
      JSON.stringify(chatRecord({ uuid: 'rec-2' })),
      '',
    ]);

    const objects = await readJsonlObjects(file);

    expect(objects.map((o) => o.uuid)).toEqual(['rec-1', 'rec-2']);
  });

  it('names the offending line when JSON is invalid', async () => {
    const file = writeJsonl([JSON.stringify(chatRecord()), '{ not json']);

    await expect(readJsonlObjects(file)).rejects.toThrow(
      /Invalid JSONL line[\s\S]*\{ not json/,
    );
  });
});
