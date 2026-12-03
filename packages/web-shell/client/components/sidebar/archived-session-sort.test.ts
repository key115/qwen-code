// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  compareArchivedSessions,
  formatArchivedTimestamp,
  matchesArchivedSearch,
  readArchivedSessionSort,
  resolveArchivedSessionTimestamp,
  toServerArchivedSortBy,
  writeArchivedSessionSort,
} from './archived-session-sort';

// 【補足】このファイルの役割: archived-session-sort.ts（サイドバーの「アーカイブ済みセッション」一覧の
// 並び替え・検索・日時表示のヘルパー）の単体テスト。並び順の設定を接続先ホストごとに localStorage へ
// 保存する処理、デーモン（daemon、バックエンドのサーバープロセス）への sortBy 指定の変換、
// 4 種類の並び替えモード、検索の一致判定を検証する。jsdom 環境なので localStorage が使える。
//
// 【補足】テスト用の DaemonSessionSummary を作るヘルパー。`Partial<...> & { sessionId: string }` は
// 「全フィールド省略可だが sessionId だけは必須」という交差型（intersection type）。
function makeSummary(
  overrides: Partial<DaemonSessionSummary> & { sessionId: string },
): DaemonSessionSummary {
  return {
    workspaceCwd: '/tmp/project',
    isArchived: true,
    ...overrides,
  };
}

describe('archived-session-sort', () => {
  // 【補足】各テスト前に localStorage を空にし、各テスト後に vi.spyOn で差し替えたモックを元に戻す。
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】並び順の設定がホスト（接続先 URL）ごとに独立して保存されること、
  // 未保存時や不正な値（'bogus'）が保存されている場合は既定値 'updatedAt' に戻ることを確認する。
  it('persists archived sort preferences per host independently', () => {
    expect(readArchivedSessionSort('http://localhost:7777')).toBe('updatedAt');
    writeArchivedSessionSort('http://localhost:7777', 'alphabetical');
    writeArchivedSessionSort('http://localhost:8888', 'createdAt');
    expect(readArchivedSessionSort('http://localhost:7777')).toBe(
      'alphabetical',
    );
    expect(readArchivedSessionSort('http://localhost:8888')).toBe('createdAt');

    localStorage.setItem(
      'web-shell:archived-session-sort:http://localhost:7777',
      'bogus',
    );
    expect(readArchivedSessionSort('http://localhost:7777')).toBe('updatedAt');
  });

  // 【補足】Storage.prototype の getItem/setItem を例外を投げるモックに差し替え、localStorage が使えない環境
  // （プライベートブラウジングや埋め込み iframe 等）でも既定値を返し、書き込みで例外が漏れないことを確認する。
  it('handles disabled localStorage gracefully', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readArchivedSessionSort('http://localhost:7777')).toBe('updatedAt');
    expect(() =>
      writeArchivedSessionSort('http://localhost:7777', 'createdAt'),
    ).not.toThrow();
  });

  // 【補足】クライアント側の並び順を、デーモンの一覧 API に渡す sortBy に変換する。第 2 引数は
  // 「デーモンが lastUserPromptAt での並び替えに対応しているか」。非対応なら undefined（サーバーの既定順）、
  // createdAt/alphabetical はサーバー側に対応する順序が無いので updatedAt で取得してクライアント側で並べ直す。
  it('maps client sort to server sortBy based on daemon capability', () => {
    expect(toServerArchivedSortBy('updatedAt', false)).toBeUndefined();
    expect(toServerArchivedSortBy('lastUserPromptAt', false)).toBeUndefined();
    expect(toServerArchivedSortBy('lastUserPromptAt', true)).toBe(
      'lastUserPromptAt',
    );
    expect(toServerArchivedSortBy('createdAt', true)).toBe('updatedAt');
    expect(toServerArchivedSortBy('alphabetical', true)).toBe('updatedAt');
  });

  // 【補足】並び順の種類に応じて表示する日時（とその種類）を選ぶこと、alphabetical では updatedAt を使うこと、
  // 日付文字列が不正なら有効な別の日時へフォールバックし、どれも無ければ undefined になることを確認する。
  it('resolves timestamps by sort kind with valid fallbacks', () => {
    const session = makeSummary({
      sessionId: 's1',
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-10T00:00:00Z',
      lastUserPromptAt: '2026-10-05T00:00:00Z',
    });
    expect(resolveArchivedSessionTimestamp(session, 'updatedAt')).toEqual({
      iso: '2026-10-10T00:00:00Z',
      kind: 'updatedAt',
    });
    expect(
      resolveArchivedSessionTimestamp(session, 'lastUserPromptAt'),
    ).toEqual({
      iso: '2026-10-05T00:00:00Z',
      kind: 'lastUserPromptAt',
    });
    expect(resolveArchivedSessionTimestamp(session, 'createdAt')).toEqual({
      iso: '2026-10-01T00:00:00Z',
      kind: 'createdAt',
    });
    expect(resolveArchivedSessionTimestamp(session, 'alphabetical')).toEqual({
      iso: '2026-10-10T00:00:00Z',
      kind: 'updatedAt',
    });

    const malformed = makeSummary({
      sessionId: 's2',
      lastUserPromptAt: 'not-a-date',
      updatedAt: 'also-invalid',
      createdAt: '2026-10-02T00:00:00Z',
    });
    expect(
      resolveArchivedSessionTimestamp(malformed, 'lastUserPromptAt'),
    ).toEqual({
      iso: '2026-10-02T00:00:00Z',
      kind: 'createdAt',
    });
    expect(
      resolveArchivedSessionTimestamp(
        makeSummary({ sessionId: 's3' }),
        'updatedAt',
      ),
    ).toBeUndefined();
  });

  // 【補足】日時の整形: 不正な値や空文字は空文字列になり、有効な値は言語（en / zh-CN）に応じて整形されることを確認する。
  // 具体的な書式はタイムゾーンや実行環境のロケールデータで変わるため、年が含まれることだけを検証している。
  it('formats valid timestamps and returns empty string for invalid ones', () => {
    expect(formatArchivedTimestamp('invalid', 'en')).toBe('');
    expect(formatArchivedTimestamp('', 'en')).toBe('');
    const formattedEn = formatArchivedTimestamp('2026-11-25T10:33:00Z', 'en');
    expect(formattedEn.length).toBeGreaterThan(0);
    expect(formattedEn).toContain('2026');
    const formattedZh = formatArchivedTimestamp(
      '2026-11-25T10:33:00Z',
      'zh-CN',
    );
    expect(formattedZh).toContain('2026');
  });

  // 【補足】4 つの並び替えモード（更新日時・最終プロンプト日時・作成日時・名前順）すべてで結果が決定的になること、
  // 日時が欠けたセッション（untitled）は末尾に回り、名前順は大文字小文字を区別しないことを確認する。
  it('sorts archived sessions across all four modes deterministically', () => {
    const a = makeSummary({
      sessionId: 'b-id',
      displayName: 'beta task',
      createdAt: '2026-10-03T00:00:00Z',
      updatedAt: '2026-10-10T00:00:00Z',
      lastUserPromptAt: '2026-10-04T00:00:00Z',
    });
    const b = makeSummary({
      sessionId: 'a-id',
      displayName: 'Alpha task',
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-09T00:00:00Z',
      lastUserPromptAt: '2026-10-08T00:00:00Z',
    });
    const untitled = makeSummary({
      sessionId: 'c-id',
      displayName: '',
      createdAt: undefined,
      updatedAt: '2026-10-07T00:00:00Z',
    });

    expect(
      [a, b, untitled]
        .sort((x, y) => compareArchivedSessions(x, y, 'updatedAt'))
        .map((s) => s.sessionId),
    ).toEqual(['b-id', 'a-id', 'c-id']);

    expect(
      [a, b, untitled]
        .sort((x, y) => compareArchivedSessions(x, y, 'lastUserPromptAt'))
        .map((s) => s.sessionId),
    ).toEqual(['a-id', 'b-id', 'c-id']);

    expect(
      [a, b, untitled]
        .sort((x, y) => compareArchivedSessions(x, y, 'createdAt'))
        .map((s) => s.sessionId),
    ).toEqual(['b-id', 'a-id', 'c-id']);

    expect(
      [a, b, untitled]
        .sort((x, y) => compareArchivedSessions(x, y, 'alphabetical'))
        .map((s) => s.sessionId),
    ).toEqual(['a-id', 'b-id', 'c-id']);
  });

  // 【補足】検索語が表示名・セッション ID・ブランチ名・PR 番号（# 付きも可）・関連 Issue 番号のいずれかに
  // 大文字小文字を無視して一致すれば true、空や空白だけの検索語はすべて一致扱いになることを確認する。
  it('matches displayName, sessionId, and git metadata case-insensitively', () => {
    const session = makeSummary({
      sessionId: 'deadbeef-1111-4111-8111-111111111111',
      displayName: 'Fix sidebar filter',
      branch: { name: 'feat/archive-ui', baseBranch: 'main' },
      prs: [
        {
          number: 4242,
          url: 'https://github.com/QwenLM/qwen-code/pull/4242',
          issues: [
            {
              number: 17772,
              url: 'https://github.com/QwenLM/qwen-code/issues/17772',
            },
          ],
        },
      ],
    });
    expect(matchesArchivedSearch(session, '')).toBe(true);
    expect(matchesArchivedSearch(session, '   ')).toBe(true);
    expect(matchesArchivedSearch(session, 'SIDEBAR')).toBe(true);
    expect(matchesArchivedSearch(session, 'DEADBEEF')).toBe(true);
    expect(matchesArchivedSearch(session, 'archive-ui')).toBe(true);
    expect(matchesArchivedSearch(session, '#4242')).toBe(true);
    expect(matchesArchivedSearch(session, '17772')).toBe(true);
    expect(matchesArchivedSearch(session, 'nonexistent')).toBe(false);
  });
});
