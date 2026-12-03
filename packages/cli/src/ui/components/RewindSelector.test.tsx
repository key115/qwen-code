/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from '@testing-library/react';
import { render } from 'ink-testing-library';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FileHistoryService } from '@qwen-code/qwen-code-core';
import type { HistoryItem } from '../types.js';
import type { KeypressHandler, Key } from '../contexts/KeypressContext.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { RewindSelector } from './RewindSelector.js';

// 【補足】このファイルの役割: RewindSelector（/rewind などで開く「巻き戻し」画面。過去のユーザー発言（ターン）を
// 選び、その時点まで会話やファイル変更を戻す。AppContainer.tsx の openRewindSelector から表示される）のテスト。
// 画面は 2 段階で動く:
// 1. ピックリスト: 巻き戻し先のターンを上下キーで選ぶ（初期選択は最新ターン）。
// 2. 復元オプション: ファイルのチェックポイント機能（fileCheckpointingEnabled）が有効なら、
//    「コードと会話を復元 / 会話のみ / コードのみ / やめる」を差分統計（+挿入 -削除 in N files）付きで表示する。
//    無効なら「この後の会話をすべて削除します」という y/n の確認（legacy confirm）になる。
//
// 【補足】モックの意図:
// - useKeypress: 自動モック（vi.mock にファクトリなし＝全エクスポートを空の vi.fn() に置換）。
//   beforeEach で、isActive な（＝現在有効な）ハンドラだけを activeKeypressHandler に保存するよう実装を差し込む。
// - useTerminalSize: 端末サイズを 100x30 に固定してレイアウトを安定させる。
vi.mock('../hooks/useKeypress.js');
vi.mock('../hooks/useTerminalSize.js');

// 【補足】現在キー入力を受け付けているハンドラ。画面の段階が変わると別ハンドラに置き換わる。
let activeKeypressHandler: KeypressHandler | null = null;

// 【補足】Key オブジェクトの既定値を埋めて、必要な項目だけ上書きするファクトリ。
// Partial<Key> は Key の全プロパティを省略可能にした型（テストデータを短く書くためによく使う）。
const createKey = (overrides: Partial<Key>): Key => ({
  name: '',
  sequence: '',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  ...overrides,
});

// 【補足】疑似的にキーを 1 回押す。act() で包むことで、ハンドラ内の状態更新（setState）による
// 再描画が完了してから次の検証に進める。
const pressKey = (overrides: Partial<Key>) => {
  if (!activeKeypressHandler) {
    throw new Error('No active keypress handler');
  }
  const handler = activeKeypressHandler;
  act(() => {
    handler(createKey(overrides));
  });
};

// Two microtask yields are intentional: Ink 7 + React 19 split a render
// pass across two ticks (one to flush state updates into the reconciler,
// a second for the resulting effects to settle). A single Promise.resolve
// drains only the first tick and produces flaky assertions on slow CI.
//
// 日本語
// マイクロタスクを 2 回待つのは意図的。Ink 7 + React 19 では 1 回の描画処理が 2 ティックに分かれる
// （1 回目で状態更新をリコンサイラ（reconciler）に反映し、2 回目でその結果のエフェクトが落ち着く）。
// Promise.resolve を 1 回だけ待つと最初のティックしか消化されず、遅い CI でテストが不安定（flaky）になる。
// 【補足】getDiffStats() のような非同期処理の結果を画面に反映させてから検証するときに使う。
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

// 【補足】ユーザー発言の履歴項目（HistoryItem）を作るヘルパー。
// promptId はそのターンのプロンプト ID（ファイル履歴の差分取得のキー）、
// rewindId は promptId を持たない旧形式の記録を識別するための ID。どちらも無いターンは巻き戻し対象外になる。
const userTurn = (
  id: number,
  text: string,
  promptId?: string,
  rewindId?: string,
): HistoryItem => ({
  id,
  type: 'user',
  text,
  promptId,
  rewindId,
});

describe('RewindSelector', () => {
  let fileHistoryService: FileHistoryService;

  // 【補足】FileHistoryService（core の、ターンごとのファイル変更履歴を管理するサービス）は本物を生成し、
  // 必要なテストだけ vi.spyOn で getDiffStats を差し替える（成功・失敗・未呼び出しを制御するため）。
  beforeEach(() => {
    activeKeypressHandler = null;
    fileHistoryService = new FileHistoryService('test-session', false, '/tmp');
    vi.mocked(useTerminalSize).mockReturnValue({ columns: 100, rows: 30 });
    vi.mocked(useKeypress).mockImplementation((handler, { isActive }) => {
      if (isActive) {
        activeKeypressHandler = handler;
      }
    });
  });

  // 【補足】ピックリストを Ctrl+P（上）/ Ctrl+N（下）で移動できることを検証。初期選択は最新の #2。
  it('navigates the pick list with Ctrl+P/N readline aliases', () => {
    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', 'prompt-1'),
          userTurn(2, 'second prompt', 'prompt-2'),
        ]}
        onRewind={vi.fn()}
        onCancel={vi.fn()}
        fileCheckpointingEnabled={false}
        fileHistoryService={fileHistoryService}
      />,
    );

    expect(lastFrame()).toContain('› #2 second prompt');

    pressKey({ name: 'p', sequence: '\u0010', ctrl: true });
    expect(lastFrame()).toContain('› #1 first prompt');

    pressKey({ name: 'n', sequence: '\u000E', ctrl: true });
    expect(lastFrame()).toContain('› #2 second prompt');
  });

  it('navigates the pick list with arrow keys and cancels with Escape', () => {
    const onCancel = vi.fn();

    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', 'prompt-1'),
          userTurn(2, 'second prompt', 'prompt-2'),
        ]}
        onRewind={vi.fn()}
        onCancel={onCancel}
        fileCheckpointingEnabled={false}
        fileHistoryService={fileHistoryService}
      />,
    );

    expect(lastFrame()).toContain('› #2 second prompt');

    pressKey({ name: 'up' });
    expect(lastFrame()).toContain('› #1 first prompt');

    pressKey({ name: 'down' });
    expect(lastFrame()).toContain('› #2 second prompt');

    pressKey({ name: 'escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  // 【補足】チェックポイント有効時に Enter でターンを選ぶと、そのターンの promptId で差分統計を取得し、
  // 4 つの復元オプションと「(+3 -1 in 2 files)」の統計を表示することを検証。
  it('renders restore options with diff stats for the selected turn', async () => {
    vi.spyOn(fileHistoryService, 'getDiffStats').mockResolvedValue({
      filesChanged: ['src/foo.ts', 'src/bar.ts'],
      insertions: 3,
      deletions: 1,
    });

    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', 'prompt-1'),
          userTurn(2, 'second prompt', 'prompt-2'),
        ]}
        onRewind={vi.fn()}
        onCancel={vi.fn()}
        fileCheckpointingEnabled={true}
        fileHistoryService={fileHistoryService}
      />,
    );

    pressKey({ name: 'return' });
    await flush();

    expect(fileHistoryService.getDiffStats).toHaveBeenCalledWith('prompt-2');
    expect(lastFrame()).toContain('Restore code and conversation');
    expect(lastFrame()).toContain('(+3 -1 in 2 files)');
    expect(lastFrame()).toContain('Restore conversation only');
    expect(lastFrame()).toContain('Restore code only');
    expect(lastFrame()).toContain('Never mind');
  });

  // 【補足】復元オプション画面での Esc は画面全体のキャンセルではなく、ピックリストに 1 段戻ることを検証。
  it('returns from restore options to the pick list on Escape', async () => {
    vi.spyOn(fileHistoryService, 'getDiffStats').mockResolvedValue({
      filesChanged: ['src/foo.ts'],
      insertions: 2,
      deletions: 0,
    });

    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', 'prompt-1'),
          userTurn(2, 'second prompt', 'prompt-2'),
        ]}
        onRewind={vi.fn()}
        onCancel={vi.fn()}
        fileCheckpointingEnabled={true}
        fileHistoryService={fileHistoryService}
      />,
    );

    pressKey({ name: 'return' });
    await flush();
    expect(lastFrame()).toContain('Restore conversation only');

    pressKey({ name: 'escape' });

    expect(lastFrame()).toContain('› #2 second prompt');
    expect(lastFrame()).not.toContain('Restore conversation only');
  });

  // 【補足】差分統計の取得が失敗（Promise が reject）した場合は、ファイル復元を伴う選択肢を隠し、
  // 「会話のみ復元 / やめる」と「このターンはファイル復元できません」の説明だけを出すことを検証。
  // 失敗しても画面が壊れず、安全な選択肢に縮退（フォールバック）するのが目的。
  it('falls back to conversation-only options when diff stats fail', async () => {
    vi.spyOn(fileHistoryService, 'getDiffStats').mockRejectedValue(
      new Error('diff unavailable'),
    );

    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', 'prompt-1'),
          userTurn(2, 'second prompt', 'prompt-2'),
        ]}
        onRewind={vi.fn()}
        onCancel={vi.fn()}
        fileCheckpointingEnabled={true}
        fileHistoryService={fileHistoryService}
      />,
    );

    pressKey({ name: 'return' });
    await flush();

    expect(fileHistoryService.getDiffStats).toHaveBeenCalledWith('prompt-2');
    expect(lastFrame()).toContain('Restore conversation only');
    expect(lastFrame()).toContain('Never mind');
    expect(lastFrame()).toContain('File restore is unavailable for this turn');
    expect(lastFrame()).not.toContain('Restore code and conversation');
    expect(lastFrame()).not.toContain('Restore code only');
  });

  // 【補足】promptId を持たない旧形式（rewindId のみ）のターンでは、ファイル履歴と紐付けられないため
  // getDiffStats を呼ばず、会話のみ復元の選択肢に縮退することを検証。
  it('does not request diff stats when the selected turn has no prompt id', async () => {
    vi.spyOn(fileHistoryService, 'getDiffStats').mockResolvedValue({
      filesChanged: ['src/foo.ts'],
      insertions: 2,
      deletions: 0,
    });

    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', undefined, 'legacy-record:first'),
          userTurn(2, 'second prompt', undefined, 'legacy-record:second'),
        ]}
        onRewind={vi.fn()}
        onCancel={vi.fn()}
        fileCheckpointingEnabled={true}
        fileHistoryService={fileHistoryService}
      />,
    );

    pressKey({ name: 'return' });
    await flush();

    expect(fileHistoryService.getDiffStats).not.toHaveBeenCalled();
    expect(lastFrame()).toContain('Restore conversation only');
    expect(lastFrame()).toContain('Never mind');
    expect(lastFrame()).toContain('File restore is unavailable for this turn');
    expect(lastFrame()).not.toContain('Restore code and conversation');
    expect(lastFrame()).not.toContain('Restore code only');
  });

  // 【補足】チェックポイント無効時は Enter で y/n 確認（legacy confirm）を表示し、
  // 'y' で onRewind(選択ターン, 'conversation') が呼ばれる（会話のみ巻き戻す）ことを検証。
  it('confirms a conversation-only rewind when checkpointing is disabled', () => {
    const onRewind = vi.fn();

    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', 'prompt-1'),
          userTurn(2, 'second prompt', 'prompt-2'),
        ]}
        onRewind={onRewind}
        onCancel={vi.fn()}
        fileCheckpointingEnabled={false}
        fileHistoryService={fileHistoryService}
      />,
    );

    pressKey({ name: 'return' });

    expect(lastFrame()).toContain(
      'This will remove all conversation after this turn.',
    );

    pressKey({ sequence: 'y' });

    expect(onRewind).toHaveBeenCalledWith(
      expect.objectContaining({ id: 2 }),
      'conversation',
    );
  });

  // 【補足】y/n 確認で 'n' または Esc を押すと、巻き戻さずにピックリストへ戻ることを検証（パラメータ化テスト）。
  it.each([
    ['n', { sequence: 'n' }],
    ['Escape', { name: 'escape' }],
  ] as const)(
    'returns to the pick list when legacy confirm receives %s',
    (_label, key) => {
      const onRewind = vi.fn();

      const { lastFrame } = render(
        <RewindSelector
          history={[
            userTurn(1, 'first prompt', 'prompt-1'),
            userTurn(2, 'second prompt', 'prompt-2'),
          ]}
          onRewind={onRewind}
          onCancel={vi.fn()}
          fileCheckpointingEnabled={false}
          fileHistoryService={fileHistoryService}
        />,
      );

      pressKey({ name: 'return' });
      expect(lastFrame()).toContain(
        'This will remove all conversation after this turn.',
      );

      pressKey(key);

      expect(onRewind).not.toHaveBeenCalled();
      expect(lastFrame()).toContain('› #2 second prompt');
      expect(lastFrame()).not.toContain(
        'This will remove all conversation after this turn.',
      );
    },
  );

  // 【補足】巻き戻し処理の実行中（onRewind が返した Promise が未解決の間）は「Restoring...」を表示し、
  // Esc などのキー操作を無視することを検証する。処理途中でキャンセルされると、会話とファイルが
  // 中途半端な状態になりかねないため。
  // 手順: Enter でターン選択 → Enter で先頭オプション（コードと会話 = 'both'）を実行 → Esc が無視されることを確認
  // → 最後に resolveRewind!() で Promise を解決して後始末する（未解決のまま残さないため）。
  it('blocks restore-option keypresses while rewind is pending', async () => {
    vi.spyOn(fileHistoryService, 'getDiffStats').mockResolvedValue({
      filesChanged: ['src/foo.ts'],
      insertions: 2,
      deletions: 0,
    });
    const onCancel = vi.fn();
    let resolveRewind: (() => void) | undefined;
    const onRewind = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRewind = resolve;
        }),
    );

    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'first prompt', 'prompt-1'),
          userTurn(2, 'second prompt', 'prompt-2'),
        ]}
        onRewind={onRewind}
        onCancel={onCancel}
        fileCheckpointingEnabled={true}
        fileHistoryService={fileHistoryService}
      />,
    );

    pressKey({ name: 'return' });
    await flush();

    pressKey({ name: 'return' });
    await flush();

    expect(onRewind).toHaveBeenCalledWith(
      expect.objectContaining({ id: 2 }),
      'both',
    );
    expect(lastFrame()).toContain('Restoring...');

    pressKey({ name: 'escape' });

    expect(onCancel).not.toHaveBeenCalled();
    expect(lastFrame()).toContain('Restoring...');

    resolveRewind!();
    await flush();
  });

  // 【補足】promptId も rewindId も持たないターンは巻き戻し先として特定できないので一覧から除外し、
  // 残ったターンの番号が #1 から振り直されることを検証。
  it('omits turns that carry no rewind identity', () => {
    const { lastFrame } = render(
      <RewindSelector
        history={[
          userTurn(1, 'unassociated turn'),
          userTurn(2, 'identified turn', 'prompt-2'),
        ]}
        onRewind={vi.fn()}
        onCancel={vi.fn()}
        fileCheckpointingEnabled={false}
        fileHistoryService={fileHistoryService}
      />,
    );

    expect(lastFrame()).not.toContain('unassociated turn');
    expect(lastFrame()).toContain('› #1 identified turn');
  });
});
