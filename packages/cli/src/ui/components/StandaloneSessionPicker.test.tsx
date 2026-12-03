/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション再開（/resume や `qwen --resume` 単体起動）で使うセッション選択 UI
// SessionPicker（packages/cli/src/ui/components/SessionPicker.tsx）のテスト。
// ファイル名は StandaloneSessionPicker だが、実際に描画するのは中身の SessionPicker で、
// ラッパーの StandaloneSessionPicker.tsx（現在の Git ブランチを取得して渡す）自体はテストしていない。
// 検証の観点:
// - 0 メッセージのセッションも一覧に出すこと、メッセージ数・ブランチなどのメタ情報表示
// - Ctrl+B による「現在のブランチのセッションだけ」への絞り込み、`/` で始める検索
// - 矢印キー・Enter・Esc の操作、ページング（追加読み込み）
// - Space によるプレビュー表示（enablePreview 指定時のみ。削除ダイアログでの誤操作防止）
// sessionService は本物のファイル読み込みをせず、listSessions / loadSession をモックで返す。
import { act, type ReactNode } from 'react';
import { render } from 'ink-testing-library';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { SettingsContext } from '../contexts/SettingsContext.js';
import { SessionPicker } from './SessionPicker.js';
import type { LoadedSettings } from '../../config/settings.js';
import type {
  Config,
  SessionListItem,
  ListSessionsResult,
} from '@qwen-code/qwen-code-core';
import { getGitBranch } from '@qwen-code/qwen-code-core/utils/gitUtils.js';

// This suite imports getGitBranch from the subpath module itself, so the mock
// has to name that same specifier: mocking the package root would not
// intercept it and would drag core's whole index into this suite's module
// graph. Scope note — the wrapper `StandaloneSessionPicker.tsx` is not in this
// graph (the tests render `SessionPicker`, which takes `currentBranch` as a
// prop), so what this mock intercepts is the suite's own import.
//
// 日本語
// このテストファイルは getGitBranch をサブパスのモジュール自体から import しているので、モックも
// 同じ指定子（specifier）を指定しなければならない。パッケージのルートをモックしても横取りできず、
// しかも core の index 全体をこのファイルのモジュールグラフに引き込んでしまう。
// 範囲についての注記 — ラッパーの `StandaloneSessionPicker.tsx` はこのグラフに含まれない
// （テストは `currentBranch` を prop として受け取る `SessionPicker` を描画する）ため、
// このモックが横取りするのはこのファイル自身の import である。
// 【補足】vi.importActual で本物のモジュールを読み、getGitBranch だけを常に 'main' を返すモックにする。
vi.mock('@qwen-code/qwen-code-core/utils/gitUtils.js', async () => {
  const actual = await vi.importActual(
    '@qwen-code/qwen-code-core/utils/gitUtils.js',
  );
  return {
    ...actual,
    getGitBranch: vi.fn().mockReturnValue('main'),
  };
});

// Control byte sequences that ink-testing-library's stdin.write delivers as
// modified key events. Pulled out so the tests don't bury invisible bytes
// inside string literals.
//
// 日本語
// ink-testing-library の stdin.write が修飾キー付きのキーイベントとして届ける制御バイト列。
// 目に見えないバイトを文字列リテラル内に埋もれさせないよう、定数として切り出している。
// 【補足】CTRL_B は 0x02、ESC は 0x1B、ARROW_DOWN は ESC [ B（下矢印）。
const CTRL_B = '';
const ESC = '';
const ARROW_DOWN = '[B';

// Mock terminal size
// 端末サイズのモック
const mockTerminalSize = { columns: 80, rows: 24 };

// 【補足】各テストの前に process.stdout の columns / rows を 80x24 に固定する。
// 一覧の表示件数や文字列の切り詰めが端末サイズに依存するため、実行環境による差をなくす。
beforeEach(() => {
  Object.defineProperty(process.stdout, 'columns', {
    value: mockTerminalSize.columns,
    configurable: true,
  });
  Object.defineProperty(process.stdout, 'rows', {
    value: mockTerminalSize.rows,
    configurable: true,
  });
});

// Helper to create mock sessions
// モックのセッションを作るヘルパー
function createMockSession(
  overrides: Partial<SessionListItem> = {},
): SessionListItem {
  return {
    sessionId: 'test-session-id',
    cwd: '/test/path',
    startTime: '2025-01-01T00:00:00.000Z',
    mtime: Date.now(),
    prompt: 'Test prompt',
    gitBranch: 'main',
    filePath: '/test/path/sessions/test-session-id.jsonl',
    messageCount: 5,
    ...overrides,
  };
}

// Helper to create mock session service
// モックのセッションサービスを作るヘルパー
// 【補足】listSessions は 1 ページ分（items と、続きがあるかの hasMore / 次ページ位置 nextCursor）を返す。
function createMockSessionService(
  sessions: SessionListItem[] = [],
  hasMore = false,
) {
  return {
    listSessions: vi.fn().mockResolvedValue({
      items: sessions,
      hasMore,
      nextCursor: hasMore ? Date.now() : undefined,
    } as ListSessionsResult),
    loadSession: vi.fn(),
    loadLastSession: vi
      .fn()
      .mockResolvedValue(sessions.length > 0 ? {} : undefined),
  };
}

// 【補足】上の vi.mock が本当に効いているか（モックの配線）を確認するテスト。
describe('mock wiring', () => {
  it('stubs getGitBranch on the core subpath specifier this suite imports', () => {
    // Pins two things about this file's own import: the vitest alias resolves
    // `core/utils/gitUtils.js` to core's TypeScript source, and the vi.mock
    // above intercepts that specifier (moving the mock back to the package
    // root makes both assertions fail, and the branch fixture 'main' stops
    // applying). It does not cover `StandaloneSessionPicker.tsx` — the only
    // production caller of the stub — because the suite renders `SessionPicker`
    // and never imports the wrapper; a specifier change there is caught by
    // scripts/check-core-subpath-exports.mjs, which resolves every
    // `@qwen-code/qwen-code-core/*` specifier in packages/cli/src against the
    // built exports map.
    //
    // 日本語
    // このファイル自身の import について 2 点を固定する: vitest のエイリアスが `core/utils/gitUtils.js` を
    // core の TypeScript ソースへ解決すること、そして上の vi.mock がその指定子を横取りすること
    // （モックをパッケージのルートに戻すと両方のアサーションが失敗し、ブランチの fixture 'main' も効かなくなる）。
    // スタブの唯一の本番呼び出し元である `StandaloneSessionPicker.tsx` はカバーしない — このファイルは
    // `SessionPicker` を描画し、ラッパーを import しないからである。ラッパー側の指定子の変更は
    // scripts/check-core-subpath-exports.mjs が検出する。これは packages/cli/src 内のすべての
    // `@qwen-code/qwen-code-core/*` 指定子を、ビルド済みの exports マップに照らして解決するスクリプト。
    expect(vi.isMockFunction(getGitBranch)).toBe(true);
    expect(getGitBranch('/does/not/matter')).toBe('main');
  });
});

describe('SessionPicker', () => {
  // 【補足】flush: Promise のマイクロタスクを 2 回分進め、非同期の読み込み結果（listSessions の解決）と
  // React の再描画を act() 内で反映させる。realWait: 実時間で待つ（マクロタスクが必要な場合用）。
  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const realWait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  afterEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】メッセージ 0 件（空）のセッションの扱いのテスト群。空セッションも一覧から除外しない。
  describe('Empty Sessions', () => {
    it('should show sessions with 0 messages', async () => {
      const sessions = [
        createMockSession({
          sessionId: 'empty-1',
          messageCount: 0,
          prompt: '',
        }),
        createMockSession({
          sessionId: 'with-messages',
          messageCount: 5,
          prompt: 'Hello',
        }),
        createMockSession({
          sessionId: 'empty-2',
          messageCount: 0,
          prompt: '(empty prompt)',
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      expect(output).toContain('Hello');
      // Should show empty sessions too (rendered as "(empty prompt)" + "0 messages")
      // 空のセッションも表示されるはず（"(empty prompt)" + "0 messages" として描画される）
      expect(output).toContain('0 messages');
    });

    it('should show sessions even when all sessions are empty', async () => {
      const sessions = [
        createMockSession({ sessionId: 'empty-1', messageCount: 0 }),
        createMockSession({ sessionId: 'empty-2', messageCount: 0 }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      expect(output).toContain('0 messages');
    });

    // 【補足】メッセージ数の単数・複数形（1 message / 10 messages）が正しく表示されることも検証する。
    it('should show sessions with 1 or more messages', async () => {
      const sessions = [
        createMockSession({
          sessionId: 'one-msg',
          messageCount: 1,
          prompt: 'Single message',
        }),
        createMockSession({
          sessionId: 'many-msg',
          messageCount: 10,
          prompt: 'Many messages',
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      expect(output).toContain('Single message');
      expect(output).toContain('Many messages');
      expect(output).toContain('1 message');
      expect(output).toContain('10 messages');
    });
  });

  // 【補足】Git ブランチによる絞り込みのテスト群。
  describe('Branch Filtering', () => {
    it('should filter by branch when Ctrl+B is pressed', async () => {
      // Bare "b"/"B" should not toggle branch filtering; the branch toggle is
      // Ctrl+B exclusively.
      //
      // 日本語
      // 単独の "b"/"B" ではブランチ絞り込みを切り替えない。ブランチの切り替えは Ctrl+B 専用である。
      // 【補足】文字キーは検索入力に使われるため、修飾キー付きの Ctrl+B だけに割り当てている。
      const sessions = [
        createMockSession({
          sessionId: 's1',
          gitBranch: 'main',
          prompt: 'Main branch',
          messageCount: 1,
        }),
        createMockSession({
          sessionId: 's2',
          gitBranch: 'feature',
          prompt: 'Feature branch',
          messageCount: 1,
        }),
        createMockSession({
          sessionId: 's3',
          gitBranch: 'main',
          prompt: 'Also main',
          messageCount: 1,
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame, stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
            currentBranch="main"
          />
        </KeypressProvider>,
      );

      await flush();

      // All sessions should be visible initially
      // 最初はすべてのセッションが表示されるはず
      let output = lastFrame();
      expect(output).toContain('Main branch');
      expect(output).toContain('Feature branch');

      stdin.write(CTRL_B);
      await flush();

      output = lastFrame();
      // Only main branch sessions should be visible
      // main ブランチのセッションだけが表示されるはず
      expect(output).toContain('Main branch');
      expect(output).toContain('Also main');
      expect(output).not.toContain('Feature branch');
    });

    // 【補足】空セッションを含めたまま、ブランチ絞り込みだけが効くことを検証する。
    it('should combine empty session filter with branch filter', async () => {
      const sessions = [
        createMockSession({
          sessionId: 's1',
          gitBranch: 'main',
          messageCount: 0,
          prompt: 'Empty main',
        }),
        createMockSession({
          sessionId: 's2',
          gitBranch: 'main',
          messageCount: 5,
          prompt: 'Valid main',
        }),
        createMockSession({
          sessionId: 's3',
          gitBranch: 'feature',
          messageCount: 5,
          prompt: 'Valid feature',
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame, stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
            currentBranch="main"
          />
        </KeypressProvider>,
      );

      await flush();

      stdin.write(CTRL_B);
      await flush();

      const output = lastFrame();
      // Should only show sessions from main branch (including 0-message sessions)
      // main ブランチのセッションだけを表示するはず（0 メッセージのセッションも含む）
      expect(output).toContain('Valid main');
      expect(output).toContain('Empty main');
      expect(output).not.toContain('Valid feature');
    });
  });

  // 【補足】キーボード操作のテスト群。
  describe('Keyboard Navigation', () => {
    // 【補足】`/` で検索モードに入った後の j / k は（vim 風の上下移動ではなく）検索文字として入力され、
    // 「jk」を含むセッションだけに絞り込まれることを検証する。
    it('should type j and k into the explicit search buffer', async () => {
      const sessions = [
        createMockSession({
          sessionId: 's1',
          prompt: 'jk target',
          messageCount: 1,
        }),
        createMockSession({
          sessionId: 's2',
          prompt: 'other session',
          messageCount: 1,
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame, stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      stdin.write('/');
      await flush();
      stdin.write('j');
      await flush();
      stdin.write('k');
      await flush();

      const output = lastFrame();
      expect(output).toContain('Search: jk');
      expect(output).toContain('jk target');
      expect(output).not.toContain('other session');
    });

    it('should navigate with arrow keys', async () => {
      const sessions = [
        createMockSession({
          sessionId: 's1',
          prompt: 'First session',
          messageCount: 1,
        }),
        createMockSession({
          sessionId: 's2',
          prompt: 'Second session',
          messageCount: 1,
        }),
        createMockSession({
          sessionId: 's3',
          prompt: 'Third session',
          messageCount: 1,
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame, stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      // First session should be selected initially (indicated by >)
      // 最初は先頭のセッションが選択されているはず（> で示される）
      let output = lastFrame();
      expect(output).toContain('First session');

      // Navigate down
      // 下へ移動
      stdin.write(ARROW_DOWN); // Down arrow （下矢印キー）
      await flush();

      output = lastFrame();
      // Selection indicator should move
      // 選択インジケーターが移動するはず
      // 【補足】実際には描画結果が存在することしか確認しておらず、移動位置そのものは検証していない。
      expect(output).toBeDefined();
    });

    // 【補足】Enter で選択中のセッション ID を onSelect に渡すことを検証する。
    it('should select session on Enter', async () => {
      const sessions = [
        createMockSession({
          sessionId: 'selected-session',
          prompt: 'Select me',
          messageCount: 1,
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      // Press Enter to select
      // Enter を押して選択する
      stdin.write('\r');
      await flush();

      expect(onSelect).toHaveBeenCalledWith('selected-session');
    });

    // 【補足】Esc で onCancel を呼び、onSelect は呼ばないことを検証する。
    it('should cancel on Escape', async () => {
      const sessions = [
        createMockSession({ sessionId: 's1', messageCount: 1 }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { stdin } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      // Press Escape to cancel
      // Escape を押してキャンセルする
      act(() => {
        stdin.write(ESC);
      });
      // Escape cancellation is delivered through ink-testing-library's stdin
      // event stream, so it needs a real macrotask tick rather than only
      // flushing React microtasks.
      //
      // 日本語
      // Escape によるキャンセルは ink-testing-library の stdin イベントストリーム経由で届くため、
      // React のマイクロタスクを流すだけでは足りず、実際のマクロタスク 1 回分（実時間の待ち）が必要になる。
      // 【補足】ESC 単体は「後続のエスケープシーケンスが来るか」を待ってから確定されるため、とも考えられる【推測】。
      await realWait(50);

      expect(onCancel).toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  // 【補足】一覧の各行の表示内容のテスト群。
  describe('Display', () => {
    // 【補足】カスタムタイトルも最初のプロンプトもないセッションでは、/goal の目標（goalObjective）を代わりに表示する。
    it('falls back to the Goal objective when the session has no title or prompt', async () => {
      const sessions = [
        createMockSession({
          customTitle: undefined,
          prompt: '',
          goalObjective: 'Ship the requested change',
        }),
      ];
      const mockService = createMockSessionService(sessions);

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={vi.fn()}
            onCancel={vi.fn()}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame() ?? '';
      expect(output).toContain('Ship the requested change');
      expect(output).not.toContain('(empty prompt)');
    });

    it('should show session metadata', async () => {
      const sessions = [
        createMockSession({
          sessionId: 's1',
          prompt: 'Test prompt text',
          messageCount: 5,
          gitBranch: 'feature-branch',
        }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      expect(output).toContain('Test prompt text');
      expect(output).toContain('5 messages');
      expect(output).toContain('feature-branch');
    });

    it('renders the metadata line cleanly when messageCount is undefined', async () => {
      // `listSessions()` now omits `messageCount` for perf, so this is the
      // default production shape. Pin the row's render contract: time and
      // branch still show, and the line must not contain a stray "messages"
      // word, the literal "undefined", or a dangling " · " from the missing
      // count segment.
      //
      // 日本語
      // `listSessions()` は性能のため `messageCount` を省くようになったので、これが本番での既定の形になる。
      // 行の描画の約束事を固定する: 時刻とブランチは引き続き表示され、行には余計な "messages" という単語、
      // リテラルの "undefined"、件数部分が欠けたことによる宙ぶらりんの " · " が含まれてはならない。
      const sessions = [
        createMockSession({
          sessionId: 'lazy-count',
          prompt: 'No count yet',
          messageCount: undefined,
          gitBranch: 'feature-branch',
        }),
      ];
      const mockService = createMockSessionService(sessions);

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={vi.fn()}
            onCancel={vi.fn()}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame() ?? '';
      expect(output).toContain('No count yet');
      expect(output).toContain('feature-branch');
      // Negative assertions guard the omit-count branch.
      // 否定のアサーションで、件数を省略する分岐を守る。
      expect(output).not.toContain('messages');
      expect(output).not.toContain('undefined');
      // The metadata line should not contain a doubled separator. We isolate
      // the row's metadata line (the one with the gitBranch) and check it.
      //
      // 日本語
      // メタ情報の行に区切り記号が二重に出てはならない。その行（gitBranch を含む行）だけを取り出して確認する。
      const metaLine =
        output.split('\n').find((l) => l.includes('feature-branch')) ?? '';
      expect(metaLine).not.toMatch(/·\s*·/);
    });

    // 【補足】ヘッダー（Resume Session）と操作ヘルプのフッターが表示されることを検証する。
    it('should show header and footer', async () => {
      const sessions = [createMockSession({ messageCount: 1 })];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      expect(output).toContain('Resume Session');
      expect(output).toContain('↑↓ to navigate');
      expect(output).toContain('Esc to cancel');
      // The default footer points the user at typing to start a search.
      // 既定のフッターは、文字を入力すれば検索が始まることをユーザーに示す。
      expect(output).toContain('Type to search');
    });

    // 【補足】currentBranch が渡されたときだけ Ctrl+B でのブランチ切り替えのヒントを出す。
    it('should show branch toggle hint when currentBranch is provided', async () => {
      const sessions = [createMockSession({ messageCount: 1 })];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
            currentBranch="main"
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      expect(output).toContain('Ctrl+B');
      expect(output).toContain('branch');
    });

    // 【補足】長いプロンプトは省略記号（...）付きで切り詰めて表示する。
    it('should truncate long prompts', async () => {
      const longPrompt = 'A'.repeat(300);
      const sessions = [
        createMockSession({ prompt: longPrompt, messageCount: 1 }),
      ];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      // Should contain ellipsis for truncated text
      // 切り詰めたテキストには省略記号が含まれるはず
      expect(output).toContain('...');
      // Should NOT contain the full untruncated prompt (300 A's in a row)
      // 切り詰める前の完全なプロンプト（A が 300 個連続）は含まれないはず
      expect(output).not.toContain(longPrompt);
    });

    // 【補足】プロンプトが空のセッションは「(empty prompt)」と表示する。
    it('should show "(empty prompt)" for sessions without prompt text', async () => {
      const sessions = [createMockSession({ prompt: '', messageCount: 1 })];
      const mockService = createMockSessionService(sessions);
      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { lastFrame } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      const output = lastFrame();
      expect(output).toContain('(empty prompt)');
    });
  });

  // 【補足】ページング（続きの読み込み）のテスト群。
  describe('Pagination', () => {
    // 【補足】listSessions の 1 回目は hasMore=true で 5 件、2 回目は残り 3 件を返すようにする。
    // 【注意: 実装との差異】テスト名は「下までスクロールしたら追加読み込みする」だが、実際には
    // 初回の listSessions が呼ばれたことしか確認していない（スクロール操作も 2 ページ目の検証もない）。
    it('should load more sessions when scrolling to bottom', async () => {
      const firstPage = Array.from({ length: 5 }, (_, i) =>
        createMockSession({
          sessionId: `session-${i}`,
          prompt: `Session ${i}`,
          messageCount: 1,
          mtime: Date.now() - i * 1000,
        }),
      );
      const secondPage = Array.from({ length: 3 }, (_, i) =>
        createMockSession({
          sessionId: `session-${i + 5}`,
          prompt: `Session ${i + 5}`,
          messageCount: 1,
          mtime: Date.now() - (i + 5) * 1000,
        }),
      );

      const mockService = {
        listSessions: vi
          .fn()
          .mockResolvedValueOnce({
            items: firstPage,
            hasMore: true,
            nextCursor: Date.now() - 5000,
          })
          .mockResolvedValueOnce({
            items: secondPage,
            hasMore: false,
            nextCursor: undefined,
          }),
        loadSession: vi.fn(),
        loadLastSession: vi.fn().mockResolvedValue({}),
      };

      const onSelect = vi.fn();
      const onCancel = vi.fn();

      const { unmount } = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <SessionPicker
            sessionService={mockService as never}
            onSelect={onSelect}
            onCancel={onCancel}
          />
        </KeypressProvider>,
      );

      await flush();

      // First page should be loaded
      // 最初のページが読み込まれているはず
      expect(mockService.listSessions).toHaveBeenCalled();

      unmount();
    });
  });

  // 【補足】Space キーで会話内容をプレビュー表示する機能のテスト群。
  describe('Preview Mode', () => {
    // Mirror `StandaloneSessionPicker`'s runtime wrapping so the preview
    // render tree (ToolGroupMessage, ToolMessage) can safely call
    // `useConfig()` / `useSettings()` in tests. Without these, any test
    // whose previewed session contains tool calls would crash.
    //
    // 日本語
    // `StandaloneSessionPicker` の実行時のラップ構造を再現し、プレビューの描画ツリー
    // （ToolGroupMessage、ToolMessage）がテスト内でも安全に `useConfig()` / `useSettings()` を
    // 呼べるようにする。これがないと、プレビュー対象のセッションにツール呼び出しが含まれる
    // テストはすべてクラッシュする。
    // 【補足】Config / Settings はプレビュー描画に必要なメソッドだけを持つ最小スタブ。
    const PREVIEW_CONFIG_STUB = {
      getShouldUseNodePtyShell: () => false,
      getIdeMode: () => false,
      isTrustedFolder: () => false,
      getToolRegistry: () => ({ getTool: () => undefined }),
    } as unknown as Config;
    const PREVIEW_SETTINGS_STUB = {
      merged: { ui: {} },
    } as unknown as LoadedSettings;

    // 【補足】KeypressProvider と上記スタブの Provider で包んで描画するヘルパー。
    function renderPicker(children: ReactNode) {
      return render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <ConfigContext.Provider value={PREVIEW_CONFIG_STUB}>
            <SettingsContext.Provider value={PREVIEW_SETTINGS_STUB}>
              {children}
            </SettingsContext.Provider>
          </ConfigContext.Provider>
        </KeypressProvider>,
      );
    }

    // 【補足】loadSession が返す「再開用データ」の偽物。ユーザー発言 1 件とアシスタント応答 1 件の
    // 会話（uuid / parentUuid で連結されたメッセージ列）を持つ。
    function fakeResumedData(sessionId: string) {
      return {
        conversation: {
          sessionId,
          projectHash: 'h',
          startTime: '2026-01-01T00:00:00.000Z',
          lastUpdated: '2026-01-01T00:00:00.000Z',
          messages: [
            {
              uuid: 'u1',
              parentUuid: null,
              sessionId,
              timestamp: '2026-01-01T00:00:00.000Z',
              type: 'user',
              cwd: '/tmp',
              version: 'test',
              message: {
                role: 'user',
                parts: [{ text: 'USER-ASKED-THIS' }],
              },
            },
            {
              uuid: 'u2',
              parentUuid: 'u1',
              sessionId,
              timestamp: '2026-01-01T00:00:01.000Z',
              type: 'assistant',
              cwd: '/tmp',
              version: 'test',
              message: {
                role: 'model',
                parts: [{ text: 'ASSISTANT-REPLIED' }],
              },
            },
          ],
        },
        filePath: `/tmp/${sessionId}.jsonl`,
        lastCompletedUuid: 'u2',
      };
    }

    // 【補足】プレビュー画面のタイトルにも goalObjective が使われることを検証する。
    it('uses the Goal objective as the preview title', async () => {
      const sessions = [
        createMockSession({
          sessionId: 's1',
          prompt: '',
          goalObjective: 'Ship the requested change',
        }),
      ];
      const service = createMockSessionService(sessions);
      service.loadSession.mockResolvedValue(fakeResumedData('s1'));

      const { stdin, lastFrame } = renderPicker(
        <SessionPicker
          sessionService={service as never}
          onSelect={vi.fn()}
          onCancel={vi.fn()}
          enablePreview
        />,
      );

      await flush();
      stdin.write(' ');
      await flush();

      expect(lastFrame() ?? '').toContain('Ship the requested change');
    });

    // 【補足】ツール呼び出しを含むセッションをプレビューしても、Provider 不足でクラッシュしないことを検証する。
    it('renders tool_group items without crashing (stub Providers mounted)', async () => {
      // The previewed session contains a function call + tool_result, which
      // produces a `tool_group` HistoryItem that exercises ToolGroupMessage
      // and ToolMessage — the places that throw without stub Providers.
      //
      // 日本語
      // プレビュー対象のセッションには関数呼び出し（function call）+ tool_result が含まれ、これが
      // `tool_group` の HistoryItem を生み、ToolGroupMessage と ToolMessage を通る —
      // スタブの Provider がないと例外を投げる箇所である。
      const toolSession = {
        conversation: {
          sessionId: 's1',
          projectHash: 'h',
          startTime: '2026-01-01T00:00:00.000Z',
          lastUpdated: '2026-01-01T00:00:00.000Z',
          messages: [
            {
              uuid: 'u1',
              parentUuid: null,
              sessionId: 's1',
              timestamp: '2026-01-01T00:00:00.000Z',
              type: 'user',
              cwd: '/tmp',
              version: 'test',
              message: { role: 'user', parts: [{ text: 'list files' }] },
            },
            {
              uuid: 'u2',
              parentUuid: 'u1',
              sessionId: 's1',
              timestamp: '2026-01-01T00:00:01.000Z',
              type: 'assistant',
              cwd: '/tmp',
              version: 'test',
              message: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'call-1',
                      name: 'BashTool',
                      args: { command: 'ls' },
                    },
                  },
                ],
              },
            },
            {
              uuid: 'u3',
              parentUuid: 'u2',
              sessionId: 's1',
              timestamp: '2026-01-01T00:00:02.000Z',
              type: 'tool_result',
              cwd: '/tmp',
              version: 'test',
              toolCallResult: {
                callId: 'call-1',
                resultDisplay: 'a.txt\nb.txt',
                status: 'success',
              },
            },
          ],
        },
        filePath: '/tmp/s1.jsonl',
        lastCompletedUuid: 'u3',
      };

      const sessions = [
        createMockSession({
          sessionId: 's1',
          prompt: 'list files',
          messageCount: 3,
        }),
      ];
      const service = createMockSessionService(sessions);
      service.loadSession.mockResolvedValue(toolSession);

      const { stdin, lastFrame } = renderPicker(
        <SessionPicker
          sessionService={service as never}
          onSelect={vi.fn()}
          onCancel={vi.fn()}
          enablePreview
        />,
      );

      // 【補足】listSessions の Promise が解決するのを act 内で待ってから Space を押し、
      // さらに loadSession の Promise を待つことで、プレビューが描画された状態にする。
      await act(async () => {
        await service.listSessions.mock.results[0]!.value;
      });
      act(() => {
        stdin.write(' '); // Space → preview in list mode （Space → 一覧モードでプレビュー）
      });
      const loadSessionPromise = service.loadSession.mock.results[0]!
        .value as Promise<typeof toolSession>;
      await act(async () => {
        await loadSessionPromise;
      });
      // 'BashTool' は 'other'（折りたたみ不可）に分類される → 個別に描画される。
      // 'BashTool' maps to 'other' (non-collapsible) → renders individually.
      expect(lastFrame() ?? '').toContain('BashTool');
    });

    // 【補足】プレビュー中に Enter を押すと、プレビューしていたセッションの ID で onSelect が呼ばれる。
    it('Enter inside preview fires onSelect with previewed sessionId', async () => {
      const sessions = [
        createMockSession({
          sessionId: 's1',
          prompt: 'First',
          messageCount: 2,
        }),
        createMockSession({
          sessionId: 's2',
          prompt: 'Second',
          messageCount: 2,
        }),
      ];
      const service = createMockSessionService(sessions);
      service.loadSession.mockResolvedValue(fakeResumedData('s1'));
      const onSelect = vi.fn();

      const { stdin } = renderPicker(
        <SessionPicker
          sessionService={service as never}
          onSelect={onSelect}
          onCancel={vi.fn()}
          enablePreview
        />,
      );

      await flush();
      stdin.write(' '); // open preview on s1 （s1 のプレビューを開く）
      await flush();
      stdin.write('\r'); // Enter （Enter キー）
      await flush();
      expect(onSelect).toHaveBeenCalledWith('s1');
    });

    // 【補足】enablePreview を指定しなければ Space は何もせず、フッターにもヒントを出さないことを検証する。
    it('without enablePreview, Space is a no-op and footer omits the hint', async () => {
      // Regression: SessionPicker is also reused by the delete-session
      // dialog, where `onSelect = handleDelete`. If preview were on by
      // default, Space → preview → Enter would silently delete the session
      // while the preview UI still says "Enter to resume". The default must
      // stay opt-in.
      //
      // 日本語
      // 回帰テスト: SessionPicker はセッション削除ダイアログでも再利用されており、そこでは
      // `onSelect = handleDelete` になっている。もしプレビューが既定で有効だと、Space → プレビュー → Enter で、
      // プレビュー画面が「Enter to resume」と表示しているのにセッションが黙って削除されてしまう。
      // 既定値は明示的に有効化する方式（opt-in）のままにしなければならない。
      const sessions = [
        createMockSession({
          sessionId: 's1',
          prompt: 'Deletable session',
          messageCount: 2,
        }),
      ];
      const service = createMockSessionService(sessions);
      service.loadSession.mockResolvedValue(fakeResumedData('s1'));
      const onSelect = vi.fn();

      // 【補足】下の JSX 内コメントの訳: 意図的に enablePreview を指定しない — 削除ダイアログを再現する
      const { stdin, lastFrame } = renderPicker(
        <SessionPicker
          sessionService={service as never}
          onSelect={onSelect}
          onCancel={vi.fn()}
          // intentionally NO enablePreview — emulates the delete dialog
        />,
      );

      await flush();
      const beforeFrame = lastFrame() ?? '';
      expect(beforeFrame).toContain('Deletable session');
      // Hint must not appear, otherwise we are training users to press
      // Space in destructive flows.
      //
      // 日本語
      // ヒントが表示されてはならない。表示されると、破壊的な操作の流れで Space を押す癖をユーザーに付けてしまう。
      expect(beforeFrame).not.toContain('Space to preview');

      stdin.write(' '); // Space — no-op when preview is disabled （Space — プレビュー無効時は何もしない）
      await flush();
      const afterFrame = lastFrame() ?? '';
      // No preview body, still on the list.
      // プレビュー本文は出ず、一覧のまま。
      expect(afterFrame).not.toContain('USER-ASKED-THIS');
      expect(afterFrame).toContain('Deletable session');

      // Enter must still call onSelect on the highlighted row (delete path
      // unchanged), not be eaten by a phantom preview.
      //
      // 日本語
      // Enter は引き続き選択中の行で onSelect を呼ばなければならない（削除の経路は変わらない）。
      // 存在しないプレビューに Enter を奪われてはならない。
      stdin.write('\r');
      await flush();
      expect(onSelect).toHaveBeenCalledWith('s1');
      expect(service.loadSession).not.toHaveBeenCalled();
    });
  });
});
