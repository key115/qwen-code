/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import { handleList, SESSION_COL, TIME_COL, TITLE_COL } from './list.js';

// 【補足】このファイルの役割: packages/cli/src/commands/sessions/list.ts の handleList()
// （`qwen sessions list`。カレントプロジェクトの過去セッション一覧を表示する）の単体テスト。
// 主な検証内容:
// 1. 人間向けの表形式（SESSION ID / STARTED / TITLE / BRANCH / PROMPT 列）と、--json の JSON Lines 形式
// 2. タイトルの決め方（customTitle 優先、未設定なら最初のプロンプト）や欠損値の表示（ブランチ無し → '-'）
// 3. 件数（--limit、既定 20）と「まだあります」ヒントの出し分け（JSON モードでは stderr に出す）
// 4. セッション記録から読んだ文字列に含まれる改行・制御文字・ANSI エスケープを無害化してから表示すること
//    （記録ファイルの内容は信頼できないので、端末表示を乱したり偽装したりできないようにする）
// 5. SessionService の初期化や一覧取得が失敗したときに stderr へ理由を出し、終了コード 1 にすること
//
// 【補足】ここで import しているが、vi.mock() はファイル先頭に巻き上げられるので、list.js が読み込む
// stdioHelpers / settings / common はすべて下のモックに置き換わった状態で評価される。

const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockListSessions = vi.hoisted(() => vi.fn());
const mockInitSessionService = vi.hoisted(() => vi.fn());

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

vi.mock('../../config/settings.js', () => ({
  loadSettings: vi.fn(() => ({
    merged: { advanced: {} },
  })),
}));

// 【補足】SessionService の生成をモックし、listSessions() の戻り値（{ items, hasMore }）をテストごとに決める。
vi.mock('./common.js', () => ({
  initSessionService: mockInitSessionService,
}));

// 【補足】一覧に表示される 1 セッション分のデータ例。プロンプト・タイトルに中国語（CJK、全角）を使い、
// 表示幅の計算が全角文字でも崩れないことを合わせて確かめている。
const sampleSession = {
  sessionId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  cwd: '/Users/test/project',
  startTime: '2026-06-15T10:30:00.000Z',
  mtime: 1718447400000,
  prompt: '帮我写一个 React 组件',
  gitBranch: 'main',
  filePath: '/path/to/chats/a1b2c3d4.jsonl',
  customTitle: 'React 组件开发',
  titleSource: 'auto',
};

describe('sessions list command', () => {
  // 【補足】process.exit を何もしない関数に差し替える（本当に終了するとテストランナーごと止まるため）。
  // resetAllMocks で戻り値設定も消えるので、initSessionService の戻り値は毎回設定し直す。
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    mockInitSessionService.mockReturnValue({
      listSessions: mockListSessions,
    });
  });

  it('should display message when no sessions found', async () => {
    mockListSessions.mockResolvedValue({ items: [], hasMore: false });

    await handleList({});

    expect(mockWriteStdoutLine).toHaveBeenCalledWith('No sessions found.');
  });

  // 【補足】ヘッダー行に全列名が出て、データ行にセッション ID とタイトルが含まれることを確認する。
  it('should display sessions in human-readable table format', async () => {
    mockListSessions.mockResolvedValue({
      items: [sampleSession],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    expect(calls.some((c) => c.includes('SESSION ID'))).toBe(true);
    expect(calls.some((c) => c.includes('STARTED'))).toBe(true);
    expect(calls.some((c) => c.includes('TITLE'))).toBe(true);
    expect(calls.some((c) => c.includes('BRANCH'))).toBe(true);
    expect(calls.some((c) => c.includes('PROMPT'))).toBe(true);
    expect(
      calls.some((c) => c.includes('a1b2c3d4') && c.includes('React 组件开发')),
    ).toBe(true);
  });

  it('should display dash for missing git branch', async () => {
    mockListSessions.mockResolvedValue({
      items: [{ ...sampleSession, gitBranch: undefined }],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    expect(dataLine).toContain('-');
  });

  // 【補足】タイトルが無い（undefined）セッションは、代わりに最初のプロンプトを表示する。
  it('should fall back to prompt when customTitle is missing', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          ...sampleSession,
          customTitle: undefined,
          prompt: '你好',
        },
      ],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    expect(dataLine).toContain('你好');
  });

  it('should not fall back to prompt when customTitle is empty string', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          ...sampleSession,
          customTitle: '',
          prompt: '你好',
        },
      ],
      hasMore: false,
    });

    await handleList({});

    // customTitle '' is a valid value — should not fall back to prompt.
    // TITLE column starts after SESSION_COL + 1 + TIME_COL + 1.
    // customTitle の空文字列は有効な値なので prompt で補わない。
    // TITLE 列は SESSION_COL + 1 + TIME_COL + 1 の位置から始まる。
    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    const titleStart = SESSION_COL + 1 + TIME_COL + 1;
    const titleCol = dataLine!.slice(titleStart, titleStart + TITLE_COL);
    expect(titleCol.trim()).toBe('');
  });

  // 【補足】--json ではセッションごとに 1 行の JSON（JSON Lines）を出し、全項目がそのまま含まれること。
  // スクリプトや他ツールから一覧を機械的に処理できるようにするための形式。
  it('should output JSON Lines format when --json is set', async () => {
    mockListSessions.mockResolvedValue({
      items: [sampleSession],
      hasMore: false,
    });

    await handleList({ json: true });

    const calls = mockWriteStdoutLine.mock.calls;
    const jsonLines = calls.filter(
      (c) => c[0] !== undefined && c[0].trim().startsWith('{'),
    );
    expect(jsonLines.length).toBe(1);

    const parsed = JSON.parse(jsonLines[0][0]);
    expect(parsed.sessionId).toBe(sampleSession.sessionId);
    expect(parsed.startTime).toBe(sampleSession.startTime);
    expect(parsed.mtime).toBe(sampleSession.mtime);
    expect(parsed.prompt).toBe(sampleSession.prompt);
    expect(parsed.gitBranch).toBe('main');
    expect(parsed.customTitle).toBe('React 组件开发');
    expect(parsed.titleSource).toBe('auto');
    expect(parsed.filePath).toBe(sampleSession.filePath);
    expect(parsed.cwd).toBe(sampleSession.cwd);
  });

  // 【補足】JSON.stringify は undefined のプロパティを出力から落とすので、明示的に null にしてキーを残すことを確認する。
  // 利用側が「キーが無い」と「ブランチ無し」を区別しなくて済む。
  it('should output gitBranch as null in JSON when undefined', async () => {
    mockListSessions.mockResolvedValue({
      items: [{ ...sampleSession, gitBranch: undefined }],
      hasMore: false,
    });

    await handleList({ json: true });

    const calls = mockWriteStdoutLine.mock.calls;
    const jsonLines = calls.filter(
      (c) => c[0] !== undefined && c[0].trim().startsWith('{'),
    );
    expect(jsonLines.length).toBe(1);

    const parsed = JSON.parse(jsonLines[0][0]);
    expect(parsed.gitBranch).toBeNull();
  });

  // 【補足】--limit が listSessions の size になること。また、サブエージェント（agent / agent-host）が内部で
  // 作ったセッションは利用者が再開する対象ではないので、常に除外条件として渡すことを確認する。
  it('should pass limit option to listSessions', async () => {
    mockListSessions.mockResolvedValue({ items: [], hasMore: false });

    await handleList({ limit: 10 });

    expect(mockListSessions).toHaveBeenCalledWith({
      size: 10,
      excludeSourceTypes: ['agent-host', 'agent'],
    });
  });

  it('should default limit to 20', async () => {
    mockListSessions.mockResolvedValue({ items: [], hasMore: false });

    await handleList({});

    expect(mockListSessions).toHaveBeenCalledWith({
      size: 20,
      excludeSourceTypes: ['agent-host', 'agent'],
    });
  });

  it('should yield JSON without header for multiple sessions', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        sampleSession,
        {
          ...sampleSession,
          sessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        },
      ],
      hasMore: false,
    });

    await handleList({ json: true });

    const calls = mockWriteStdoutLine.mock.calls;
    const jsonLines = calls.filter(
      (c) => c[0] !== undefined && c[0].trim().startsWith('{'),
    );
    expect(jsonLines.length).toBe(2);
  });

  // 【補足】hasMore のヒント表示は「続きがあり、かつ 1 件以上表示した」ときだけ。以下 3 件でその組み合わせを確認する。
  it('should show hasMore hint when there are more sessions', async () => {
    mockListSessions.mockResolvedValue({
      items: [sampleSession],
      hasMore: true,
    });

    await handleList({});

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('Use --limit to show more'),
    );
  });

  it('should not show hasMore hint when hasMore is false', async () => {
    mockListSessions.mockResolvedValue({
      items: [sampleSession],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    expect(calls.some((c) => c.includes('Use --limit to show more'))).toBe(
      false,
    );
  });

  it('should not show hasMore hint when items is empty', async () => {
    mockListSessions.mockResolvedValue({
      items: [],
      hasMore: true,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    expect(calls.some((c) => c.includes('Use --limit to show more'))).toBe(
      false,
    );
  });

  it('should truncate long prompt with ellipsis', async () => {
    const longPrompt = 'A'.repeat(100);
    mockListSessions.mockResolvedValue({
      items: [{ ...sampleSession, customTitle: undefined, prompt: longPrompt }],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    // Truncated output should contain ellipsis
    // 切り詰めた出力には省略記号が入る。
    expect(dataLine).toContain('...');
    // Full original string must not appear
    // 切り詰める前の文字列全体は出力しない。
    expect(dataLine).not.toContain(longPrompt);
  });

  // 【補足】CJK 文字は 1 文字が表示幅 2 列なので、文字数ではなく表示幅で切り詰める必要がある。
  it('should truncate CJK characters correctly', async () => {
    const longCjk = '这是一个非常非常长的中文测试标题文本内容'.repeat(5);
    mockListSessions.mockResolvedValue({
      items: [{ ...sampleSession, customTitle: undefined, prompt: longCjk }],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    // Full CJK string must not appear (truncated by display width)
    // 表示幅で切り詰めるので、CJK 文字列が丸ごと表示されることはない。
    expect(dataLine).not.toContain(longCjk);
  });

  // --- sanitize() tests ---
  // sanitize() のテスト。

  it('should strip CR, LF, and TAB from prompt in human output', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        {
          ...sampleSession,
          customTitle: undefined,
          prompt: 'hello\r\n\tworld',
        },
      ],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    // CR, LF, and TAB must all be stripped
    // CR、LF、TAB をすべて取り除く。
    expect(dataLine).toContain('helloworld');
    expect(dataLine).not.toContain('\r');
    expect(dataLine).not.toContain('\n');
    expect(dataLine).not.toContain('\t');
  });

  it('should escape ANSI escape sequences in human output', async () => {
    // After escapeAnsiCtrlCodes, the ESC byte \x1b becomes the 6-char
    // literal "", so keep the prompt short enough to fit the column.
    // escapeAnsiCtrlCodes は ESC バイトを6文字のリテラル表記に変換する。
    // 変換後も列に収まる長さのプロンプトを使う。
    const prompt = '\x1b[31mRED\x1b[0m';
    mockListSessions.mockResolvedValue({
      items: [{ ...sampleSession, customTitle: undefined, prompt }],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    // Raw ANSI ESC byte must not appear (escapeAnsiCtrlCodes replaces it
    // with a literal  escape sequence).
    // escapeAnsiCtrlCodes がリテラルのエスケープ表記に置き換えるので、生の ANSI ESC バイトは現れない。
    expect(dataLine).not.toContain('\x1b');
    // The visible text should remain.
    // 目に見えるテキストは残す。
    expect(dataLine).toContain('RED');
  });

  it('should strip bell and backspace C0 control characters', async () => {
    const prompt = 'ab\x07c\x08d';
    mockListSessions.mockResolvedValue({
      items: [{ ...sampleSession, customTitle: undefined, prompt }],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    // C0 controls must be stripped, alphabetic chars remain
    // C0 制御文字を除き、英字は残す。
    expect(dataLine).toContain('abcd');
  });

  // 【補足】無害化が行き過ぎて、普通の英数字や空白まで消さないことを確認する。
  it('should not strip printable text in sanitize', async () => {
    mockListSessions.mockResolvedValue({
      items: [
        { ...sampleSession, customTitle: undefined, prompt: 'Hello World 123' },
      ],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    expect(dataLine).toContain('Hello World 123');
  });

  it('should sanitize and truncate the time column', async () => {
    // An invalid startTime hits the isNaN fallback in formatTime, returning
    // the raw string. sanitize + truncate must prevent raw injection there.
    // 無効な startTime では formatTime の isNaN 分岐が元の文字列を返す。
    // そこでも整形と長さ制限で、制御文字がそのまま出力されるのを防ぐ。
    mockListSessions.mockResolvedValue({
      items: [
        {
          ...sampleSession,
          startTime: 'not-a-date\r\n\x1b[31mEVIL\x1b[0m',
        },
      ],
      hasMore: false,
    });

    await handleList({});

    const calls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    const dataLine = calls.find(
      (c) => c.includes('a1b2c3d4') && !c.includes('SESSION ID'),
    );
    expect(dataLine).toBeDefined();
    // Raw evil sequences must be gone
    // 入力に含まれた生のエスケープシーケンスが残らないことを確かめる。
    expect(dataLine).not.toContain('\r');
    expect(dataLine).not.toContain('\n');
    expect(dataLine).not.toContain('\x1b');
    expect(dataLine).not.toContain('EVIL');
    // The sanitized result is 'not-a-date[31mEVIL[0m' — without the ESC byte,
    // and truncated. The key point is the raw escape is gone.
    // 整形後は ESC バイトを取り除いた文字列を長さに合わせて切り詰める。
    // ここで確認したいのはエスケープがそのまま残っていないこと。
  });

  // --- JSON mode hasMore tests ---
  // JSON モードの hasMore に関するテスト。

  it('should emit hasMore hint to stderr in JSON mode', async () => {
    mockListSessions.mockResolvedValue({
      items: [sampleSession],
      hasMore: true,
    });

    await handleList({ json: true });

    // Hint must go to stderr, not stdout
    // ヒントは標準エラーへ出す。
    // 標準出力には混ぜない。
    const stdoutCalls = mockWriteStdoutLine.mock.calls.map((c) => c[0]);
    expect(stdoutCalls.some((c) => c.includes('Use --limit'))).toBe(false);

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Use --limit to show more'),
    );
  });

  it('should not emit hasMore hint to stderr when hasMore is false in JSON mode', async () => {
    mockListSessions.mockResolvedValue({
      items: [sampleSession],
      hasMore: false,
    });

    await handleList({ json: true });

    const stderrCalls = mockWriteStderrLine.mock.calls.map((c) => c[0]);
    expect(stderrCalls.some((c) => c.includes('Use --limit'))).toBe(false);
  });

  it('should not emit hasMore hint to stderr when items is empty in JSON mode', async () => {
    mockListSessions.mockResolvedValue({
      items: [],
      hasMore: true,
    });

    await handleList({ json: true });

    const stderrCalls = mockWriteStderrLine.mock.calls.map((c) => c[0]);
    expect(stderrCalls.some((c) => c.includes('Use --limit'))).toBe(false);
  });

  // 【補足】設定読み込みなどで SessionService の初期化に失敗した場合、何に失敗したか（initialize session service）と
  // 元のエラー内容を stderr に出し、終了コード 1 で終わること。
  it('should handle initSessionService failure', async () => {
    mockInitSessionService.mockImplementation(() => {
      throw new Error('settings not found');
    });

    await handleList({});

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('initialize session service'),
    );
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('settings not found'),
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】一覧の読み込み自体が失敗した場合（ディスク障害など）も同様に理由を出して終了コード 1。
  it('should handle listSessions failure', async () => {
    mockListSessions.mockRejectedValue(new Error('disk full'));

    await handleList({});

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('failed to list sessions'),
    );
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('disk full'),
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
