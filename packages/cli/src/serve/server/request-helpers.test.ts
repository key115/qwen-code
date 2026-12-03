/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: request-helpers.ts のうち、セッション ID を扱う 2 つのヘルパーを検証する。
// - requireSessionId(): ルートパラメーター `:id` を取り出し正規化する（routes/session.ts 等から呼ばれる）。
// - parseRefreshSessionIds(): リフレッシュ系ルートのボディ `{ sessionIds?: string[] }` を検証・正規化・
//   重複除去する。
// 正規化ルールは packages/cli/src/config/session-id.ts の normalizeSessionIdForLookup() にあり、
// 呼び出し元向け UUID だけを小文字化し、旧形式 ID や内部（Arena エージェント）ID の大文字小文字は保つ。
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { parseRefreshSessionIds, requireSessionId } from './request-helpers.js';

// 【補足】Express の Response の最小モック。`res.status(400).json(...)` の連鎖を受け止め、
// status が呼ばれたか（= エラー応答を送ったか）を検査できるようにする。
function mockRes(): { res: Response; status: ReturnType<typeof vi.fn> } {
  const status = vi.fn().mockReturnValue({ json: vi.fn() });
  return { res: { status } as unknown as Response, status };
}

describe('requireSessionId', () => {
  // 【補足】検証内容: 大文字の UUID が小文字に正規化されて返り、400 は送られないこと。
  // 大文字小文字の違いで同じセッションを別物として扱わないための確認。
  it('normalizes caller-visible UUID route parameters', () => {
    const { res, status } = mockRes();
    const req = {
      params: { id: '550E8400-E29B-41D4-A716-446655440000' },
    } as unknown as Request;

    expect(requireSessionId(req, res)).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
    expect(status).not.toHaveBeenCalled();
  });
});

describe('parseRefreshSessionIds', () => {
  // 【補足】検証内容: ボディ自体が無い場合も、`sessionIds` が無いオブジェクトの場合も「指定なし」を表す
  // {} を返し、セッション検索（getSessionSummary）も 400 応答も発生しないこと。
  // `%j` は it.each のタイトルに引数を JSON 形式で埋め込むプレースホルダー。
  it.each([undefined, {}])('accepts an omitted selection in %j', (body) => {
    const { res, status } = mockRes();
    const getSessionSummary = vi.fn();
    expect(parseRefreshSessionIds(body, res, { getSessionSummary })).toEqual(
      {},
    );
    expect(status).not.toHaveBeenCalled();
    expect(getSessionSummary).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: 配列・null・数値・文字列・真偽値など、オブジェクト以外のボディは 400 で拒否され、
  // セッション検索は一切行われないこと（不正入力で副作用を起こさないための確認）。
  it.each(['[]', '["session-1"]', 'null', '42', '"session-1"', 'true'])(
    'rejects a non-object request body %s without looking up sessions',
    (json) => {
      const { res, status } = mockRes();
      const getSessionSummary = vi.fn();
      expect(
        parseRefreshSessionIds(JSON.parse(json), res, { getSessionSummary }),
      ).toBeUndefined();
      expect(status).toHaveBeenCalledWith(400);
      expect(getSessionSummary).not.toHaveBeenCalled();
    },
  );

  // 【補足】検証内容: 大文字版と小文字版の同一 UUID は、正規化してから重複除去されるため 1 件になり、
  // getSessionSummary も正規化後の ID で 1 回だけ呼ばれること（正規化 → 重複除去 → 検索 の順序の確認）。
  it('normalizes caller UUIDs before deduplication and lookup', () => {
    const { res, status } = mockRes();
    const getSessionSummary = vi.fn();
    const id = '550e8400-e29b-41d4-a716-446655440000';

    expect(
      parseRefreshSessionIds({ sessionIds: [id.toUpperCase(), id] }, res, {
        getSessionSummary,
      }),
    ).toEqual({ sessionIds: [id] });
    expect(getSessionSummary).toHaveBeenCalledExactlyOnceWith(id);
    expect(status).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: UUID 形式でない旧形式 ID（'Legacy-Session'）や、UUID の後ろに `-agent-<名前>` が付く
  // 内部 ID は小文字化されず、そのままの表記で返り、検索にもそのまま使われること。
  // 小文字化してしまうと実在する ID と一致しなくなるため。
  it('preserves case in legacy and internal session IDs', () => {
    const { res } = mockRes();
    const getSessionSummary = vi.fn();
    const sessionIds = [
      'Legacy-Session',
      '550e8400-e29b-41d4-a716-446655440000-agent-MyAgent',
    ];

    expect(
      parseRefreshSessionIds({ sessionIds }, res, { getSessionSummary }),
    ).toEqual({ sessionIds });
    expect(getSessionSummary.mock.calls).toEqual(sessionIds.map((id) => [id]));
  });
});
