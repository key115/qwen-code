/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: <DiffDialog />（DiffDialog.tsx）のテスト。
// DiffDialog は作業ツリーと HEAD の差分（git diff）や、ターンごとの変更を一覧表示する対話ダイアログ。
// ここでは広い端末でのレイアウト（右枠線が切れないこと、リネームを「旧 → 新」で表示すること）を検証する。
// 差分データの取得フック（useDiffData / useTurnDiffs）はモックし、Git やファイルシステムに触れない。
import { render as inkRender } from 'ink';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { StructuredPatchHunk as Hunk } from 'diff';
import type { GitDiffResult } from '@qwen-code/qwen-code-core';
import { DiffDialog } from './DiffDialog.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { ShellFocusContext } from '../contexts/ShellFocusContext.js';

// Tests that need a populated file list set `diffState.result` (reset in
// afterEach); the default null result keeps the dialog hermetic — a clean
// working tree matching the "Working tree is clean." state, so no
// git/filesystem access is needed.
// 日本語
// ファイル一覧が必要なテストは `diffState.result` を設定する（afterEach でリセット）。既定の null は
// 「Working tree is clean.」の状態に相当するクリーンな作業ツリーとなり、ダイアログを外部から隔離（hermetic）
// できるので、git やファイルシステムへのアクセスは不要になる。
const { diffState } = vi.hoisted(() => ({
  diffState: {
    result: null as GitDiffResult | null,
    hunks: new Map<string, Hunk[]>(),
  },
}));
vi.mock('../hooks/useDiffData.js', () => ({
  useDiffData: () => ({
    result: diffState.result,
    hunks: diffState.hunks,
    loading: false,
  }),
}));
vi.mock('../hooks/useTurnDiffs.js', () => ({
  useTurnDiffs: () => ({ turns: [], loading: false }),
}));

// 【補足】ANSI の色指定シーケンスを取り除き、表示上の文字数で幅を測れるようにするヘルパー。
const stripAnsi = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/\u001b\[[0-9;]*m/g, '');

// ink-testing-library hard-codes a 100-column buffer, too narrow to reproduce
// wide-terminal layout bugs. Render through ink directly with a custom wide
// stdout so the dialog lays out at the requested width.
// 日本語
// ink-testing-library はバッファ幅が 100 列に固定されており、広い端末でのレイアウトのバグを再現するには
// 狭すぎる。そこで独自の広い stdout を用意して ink で直接描画し、指定した幅でダイアログを配置させる。
// 【補足】stdout / stderr / stdin は EventEmitter に必要なプロパティだけを付けた偽物（Ink が使う最低限の API）。
const renderWide = (columns: number) => {
  let lastFrame = '';
  const stdout = Object.assign(new EventEmitter(), {
    columns,
    rows: 50,
    write: (frame: string) => {
      lastFrame = frame;
    },
  });
  const stderr = Object.assign(new EventEmitter(), {
    columns,
    rows: 50,
    write: () => {},
  });
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => {},
    setEncoding: () => {},
    resume: () => {},
    pause: () => {},
    ref: () => {},
    unref: () => {},
    read: () => null,
  });
  const instance = inkRender(
    <ShellFocusContext.Provider value={true}>
      <KeypressProvider kittyProtocolEnabled={false}>
        <DiffDialog
          history={[]}
          cwd="/tmp"
          fileHistoryService={undefined}
          fileCheckpointingEnabled={false}
          onClose={vi.fn()}
        />
      </KeypressProvider>
    </ShellFocusContext.Provider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      // debug:true writes the full frame synchronously (true widths) instead of
      // throttled cursor-diff output, so line widths can be measured.
      // 日本語
      // debug:true にすると、間引かれたカーソル差分出力ではなくフレーム全体を同期的に書き出す
      // （実際の幅のまま）ので、各行の幅を測定できる。
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  return { lastFrame: () => lastFrame, unmount: instance.unmount };
};

afterEach(() => {
  diffState.result = null;
  diffState.hunks = new Map();
});

// Render the dialog at a fixed terminal width, restoring the original
// `process.stdout.columns` descriptor afterward (the dialog reads it via
// useTerminalSize, and a leaked override would affect later test files).
// 日本語
// 端末幅を固定してダイアログを描画し、終了後に元の `process.stdout.columns` の定義を復元する
// （ダイアログは useTerminalSize 経由でこれを読むので、上書きが残ると後続のテストファイルに影響する）。
async function withDialogAtWidth(
  columns: number,
  fn: (lastFrame: () => string) => Promise<void>,
): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'columns', {
    value: columns,
    configurable: true,
  });
  let unmount: (() => void) | undefined;
  try {
    const r = renderWide(columns);
    unmount = r.unmount;
    await fn(r.lastFrame);
  } finally {
    unmount?.();
    if (original) {
      Object.defineProperty(process.stdout, 'columns', original);
    } else {
      // Non-TTY (CI/piped stdout): `columns` is inherited from the prototype,
      // so there was no own-property to restore. Delete the override we added
      // so it doesn't leak into later test files via useTerminalSize.
      // 日本語
      // 非 TTY（CI やパイプ出力）では `columns` はプロトタイプから継承されており、復元すべき自前プロパティが
      // なかった。そこで追加した上書きを削除し、useTerminalSize 経由で後続のテストファイルに漏れないようにする。
      delete (process.stdout as unknown as Record<string, unknown>)['columns'];
    }
  }
}

describe('DiffDialog', () => {
  it('caps its width on a wide terminal so the right border is not clipped', async () => {
    // Regression: dialogWidth was Math.min(columns - 4, 110), but the app's
    // main content area is capped at 100 cols (AppContainer). On a wide
    // terminal the dialog overflowed its container and its right border was
    // clipped off-screen.
    // 日本語
    // 回帰テスト: dialogWidth は Math.min(columns - 4, 110) だったが、アプリのメイン表示領域は
    // 100 列が上限（AppContainer）。広い端末ではダイアログがコンテナからはみ出し、右枠線が画面外に切れていた。
    // 【補足】そのため最も長い行が 102 列以下（100 列 + 余白）であることを確認する。
    await withDialogAtWidth(200, async (lastFrame) => {
      await waitFor(() => {
        expect(stripAnsi(lastFrame())).toContain('Working tree vs HEAD');
      });
      const frame = stripAnsi(lastFrame());
      const widest = Math.max(...frame.split('\n').map((line) => line.length));
      expect(widest).toBeLessThanOrEqual(102);
    });
  });

  it('shows old → new for a renamed file on a wide terminal', async () => {
    // The interactive viewer renders `old → new` for a rename only when there's
    // room for both sides (maxPathChars ≥ 19); a wide terminal qualifies, so
    // both sanitized paths and the arrow appear in the file row.
    // 日本語
    // 対話ビューアーは、両側を表示する余裕があるとき（maxPathChars ≥ 19）にだけリネームを `old → new` と表示する。
    // 広い端末はその条件を満たすので、サニタイズ済みの両方のパスと矢印がファイル行に現れる。
    diffState.result = {
      stats: { filesCount: 1, linesAdded: 1, linesRemoved: 1 },
      perFileStats: new Map([
        [
          'src/new-name.ts',
          {
            added: 1,
            removed: 1,
            isBinary: false,
            oldPath: 'src/old-name.ts',
          },
        ],
      ]),
    };
    await withDialogAtWidth(200, async (lastFrame) => {
      await waitFor(() => {
        expect(stripAnsi(lastFrame())).toContain('→');
      });
      const frame = stripAnsi(lastFrame());
      expect(frame).toContain('src/old-name.ts');
      expect(frame).toContain('src/new-name.ts');
    });
  });
});
