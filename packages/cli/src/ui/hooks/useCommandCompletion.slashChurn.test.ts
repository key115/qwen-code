/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

// Regression tests for #9494: while a response streams, AppContainer state
// (session stats, pending item) changes identity, which rebuilds
// `commandContext`. That churn must NOT rebuild the slash suggestion list —
// rebuilding replaces the suggestions array, and the reset effect in
// useCommandCompletion then snaps the user's menu selection back to the
// first item.
//
// 日本語
// Issue #9494 の回帰テスト。応答のストリーミング中は AppContainer の状態（セッション統計、
// 保留中の履歴アイテムなど）のオブジェクト参照（identity）が変わり続け、そのたびに
// `commandContext` が作り直される。この「揺れ（churn）」によってスラッシュコマンドの
// 候補リストまで作り直されてはならない。作り直すと suggestions 配列が別物に置き換わり、
// useCommandCompletion 内のリセット用 effect が、ユーザーがメニューで選んでいた位置を
// 先頭の項目に戻してしまうため。
//
// 【補足】このファイルの役割: 上記の不具合が再発しないことを、useCommandCompletion
// （./useCommandCompletion.ts）と本物の useTextBuffer を組み合わせて検証する。
// 「中身は同じでも参照だけ変わったオブジェクト」を依存配列に入れると、React の useEffect /
// useMemo は変化ありとみなして再実行する（Java の equals ではなく == で比較するイメージ）。

import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useCommandCompletion } from './useCommandCompletion.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import { CommandKind } from '../commands/types.js';
import { useTextBuffer } from '../components/shared/text-buffer.js';

// 【補足】@ ファイル補完はこのテストの対象外なので、何もしないモックに差し替える。
vi.mock('./useAtCompletion', () => ({
  useAtCompletion: vi.fn(),
}));

function createTestCommand(command: Partial<SlashCommand>): SlashCommand {
  return {
    kind: CommandKind.BUILT_IN,
    name: 'test',
    description: 'test command',
    ...command,
  } as SlashCommand;
}

const defaultCommands: readonly SlashCommand[] = [
  createTestCommand({ name: 'memory', description: 'Manage memory' }),
  createTestCommand({ name: 'model', description: 'Switch the model' }),
  createTestCommand({ name: 'stats', description: 'Show session stats' }),
];

// 【補足】中身の目印（marker）だけ違う CommandContext を毎回新しいオブジェクトとして作る。
// 呼ぶたびに参照が変わるので、ストリーミング中の commandContext の作り直しを再現できる。
function makeContext(marker: string): CommandContext {
  return { services: { marker } } as unknown as CommandContext;
}

interface HarnessProps {
  ctx: CommandContext;
  commands?: readonly SlashCommand[];
}

// 【補足】テスト用の自作フック。入力欄に "/" が入った TextBuffer を作り、
// useCommandCompletion に渡して、補完結果とバッファの両方を返す。
// renderHook の props（ctx / commands）を rerender で差し替えて挙動を観察する。
function useHarness({ ctx, commands }: HarnessProps) {
  const buffer = useTextBuffer({
    initialText: '/',
    initialCursorOffset: 1,
    viewport: { width: 80, height: 20 },
    isValidPath: () => false,
    onChange: () => {},
  });
  const completion = useCommandCompletion(
    buffer,
    '/',
    commands ?? defaultCommands,
    ctx,
    false,
  );
  return { completion, buffer };
}

// Wait long enough for the async fuzzy-search pipeline (AsyncFzf) triggered
// by a dep change to settle.
// （依存値の変化で起動される非同期のあいまい検索処理（AsyncFzf）が落ち着くまで十分に待つ）
async function flushCompletionPipeline() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

type HarnessResult = ReturnType<typeof useHarness>;

describe('slash completion during commandContext churn (#9494)', () => {
  // 【補足】commandContext の参照だけが変わっても、suggestions 配列が同一参照のまま（toBe）であること。
  it('keeps the suggestions array stable when only commandContext identity changes', async () => {
    const { result, rerender } = renderHook<HarnessResult, HarnessProps>(
      useHarness,
      {
        initialProps: { ctx: makeContext('A') },
      },
    );

    await waitFor(() => {
      expect(result.current.completion.suggestions.length).toBeGreaterThan(1);
    });

    const before = result.current.completion.suggestions;

    // Simulate streaming churn: the query is untouched, but the context
    // object is rebuilt (session stats / pending item changed upstream).
    //
    // 日本語
    // ストリーミング中の揺れを再現する。入力（クエリ）はそのままで、コンテキストの
    // オブジェクトだけが作り直される（上流でセッション統計や保留アイテムが変わった想定）。
    rerender({ ctx: makeContext('B') });
    await flushCompletionPipeline();

    expect(result.current.completion.suggestions).toBe(before);
  });

  // 【補足】不具合の症状そのものの検証: ↓ で 2 番目を選んだ後に context が作り直されても、
  // 選択位置（activeSuggestionIndex）が 1 のまま保たれること。
  it('preserves the user menu selection across commandContext rebuilds', async () => {
    const { result, rerender } = renderHook<HarnessResult, HarnessProps>(
      useHarness,
      {
        initialProps: { ctx: makeContext('A') },
      },
    );

    await waitFor(() => {
      expect(result.current.completion.suggestions.length).toBeGreaterThan(1);
    });

    act(() => {
      result.current.completion.navigateDown();
    });
    expect(result.current.completion.activeSuggestionIndex).toBe(1);

    rerender({ ctx: makeContext('B') });
    await flushCompletionPipeline();

    expect(result.current.completion.activeSuggestionIndex).toBe(1);
  });

  // 【補足】以下 3 件は「直しすぎ」の防止。入力が本当に変わったとき、コマンド一覧が変わったとき、
  // 引数補完が最新の context を使うべきとき、には従来どおり再計算されることを確認する。
  it('still resets the selection when the query actually changes', async () => {
    const { result } = renderHook<HarnessResult, HarnessProps>(useHarness, {
      initialProps: { ctx: makeContext('A') },
    });

    await waitFor(() => {
      expect(result.current.completion.suggestions.length).toBeGreaterThan(1);
    });

    act(() => {
      result.current.completion.navigateDown();
    });
    expect(result.current.completion.activeSuggestionIndex).toBe(1);

    act(() => {
      result.current.buffer.setText('/s');
    });
    // "/s" only matches the 'stats' command — wait for the rebuilt list.
    // （"/s" に一致するのは 'stats' コマンドだけなので、作り直された一覧を待つ）
    await waitFor(() => {
      expect(result.current.completion.suggestions.length).toBe(1);
    });

    expect(result.current.completion.activeSuggestionIndex).toBe(0);
  });

  it('still rebuilds suggestions when the command list changes', async () => {
    const { result, rerender } = renderHook<HarnessResult, HarnessProps>(
      useHarness,
      {
        initialProps: { ctx: makeContext('A') },
      },
    );

    await waitFor(() => {
      expect(result.current.completion.suggestions.length).toBeGreaterThan(1);
    });
    const before = result.current.completion.suggestions;

    rerender({
      ctx: makeContext('A'),
      commands: [
        createTestCommand({ name: 'memory', description: 'Manage memory' }),
      ],
    });
    await waitFor(() => {
      expect(result.current.completion.suggestions).not.toBe(before);
    });
    expect(result.current.completion.suggestions.length).toBe(1);
  });

  it('argument completion still receives the latest commandContext', async () => {
    const completionSpy = vi
      .fn<(context: CommandContext, argString: string) => Promise<string[]>>()
      .mockResolvedValue(['arg-a', 'arg-b']);
    // 【補足】completionSpy の n 回目の呼び出しで渡された context の marker を取り出すヘルパー。
    // mock.calls[n][0] は n 回目の呼び出しの第 1 引数。`!` は「null/undefined ではない」と
    // コンパイラに伝える非 null アサーション。
    const markerOf = (callIndex: number): string =>
      (
        completionSpy.mock.calls[callIndex]![0] as unknown as {
          services: { marker: string };
        }
      ).services.marker;
    const commands = [
      createTestCommand({
        name: 'deploy',
        description: 'Deploy things',
        completion: completionSpy,
      }),
    ];

    const { result, rerender } = renderHook<HarnessResult, HarnessProps>(
      useHarness,
      {
        initialProps: { ctx: makeContext('A'), commands },
      },
    );

    // Switch to an argument-completion query ("/deploy ").
    // （引数補完のクエリ "/deploy " に切り替える。コマンド名の後ろの空白で引数補完モードになる）
    act(() => {
      result.current.buffer.setText('/deploy ');
    });

    await waitFor(() => {
      expect(completionSpy).toHaveBeenCalled();
    });
    expect(markerOf(0)).toBe('A');

    completionSpy.mockClear();
    // New context identity AND a changed argument query: the async
    // completion must observe the new context, not a stale one.
    //
    // 日本語
    // context の参照が新しくなり、かつ引数のクエリも変わった場合: 非同期の補完処理は
    // 古い context ではなく新しい context を受け取らなければならない。
    rerender({ ctx: makeContext('B'), commands });
    act(() => {
      result.current.buffer.setText('/deploy x');
    });
    await waitFor(() => {
      expect(completionSpy).toHaveBeenCalled();
    });
    expect(markerOf(0)).toBe('B');
  });
});
