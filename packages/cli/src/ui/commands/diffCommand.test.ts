/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { computeDiffColumnWidths, diffCommand } from './diffCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { fetchGitDiff, type GitDiffResult } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: スラッシュコマンド `/diff`（diffCommand.ts）と、列幅計算ヘルパー
// computeDiffColumnWidths() の単体テスト。`/diff` は作業ツリーの Git 差分（変更ファイルごとの追加/削除行数）を表示する。
// - 対話モード: 差分ダイアログ（dialog: 'diff'）を開くだけ。実データの取得はダイアログ側のフックが行う。
// - 非対話 / ACP モード: fetchGitDiff() の結果をプレーンテキストに整形して message として返す。
// fetchGitDiff（コア側で git コマンドを実行する関数）は vi.mock で差し替え、各テストで任意の差分結果を返させる。
// `satisfies GitDiffResult` は「値がその型に適合するか」をコンパイル時に検査しつつ、値の推論型は保つ TypeScript の構文。
vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core')
  >('@qwen-code/qwen-code-core');
  return {
    ...actual,
    fetchGitDiff: vi.fn(),
  };
});

// 【補足】非対話モードのテスト用コンテキストを作るヘルパー。作業ディレクトリ（cwd）だけを返す最小限の config を持つ。
function makeContextWithCwd(cwd = '/tmp/repo'): CommandContext {
  // Non-interactive by default here because these tests assert on the
  // plain-text `MessageActionReturn`; interactive mode dispatches via
  // `context.ui.addItem` and is covered in a separate describe block.
  // 日本語
  // ここでは既定を非対話モードにしている。これらのテストはプレーンテキストの `MessageActionReturn`
  // （message を返すアクション結果）を検証するため。対話モードは `context.ui.addItem` で表示するので、別の describe ブロックで扱う。
  return createMockCommandContext({
    executionMode: 'non_interactive',
    services: {
      config: {
        getWorkingDir: () => cwd,
        getProjectRoot: () => cwd,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    },
  });
}

// 【補足】対話モードのコンテキストを作るヘルパー（後半の 'diffCommand interactive mode' で使う）。
function makeInteractiveContext(cwd = '/tmp/repo'): CommandContext {
  return createMockCommandContext({
    executionMode: 'interactive',
    services: {
      config: {
        getWorkingDir: () => cwd,
        getProjectRoot: () => cwd,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    },
  });
}

describe('diffCommand', () => {
  let mockContext: CommandContext;
  let mockFetchGitDiff: Mock;

  // 【補足】vi.mocked() は、モック化済みの関数に vitest のモック型を付けるだけのヘルパー（実行時の動作は変えない）。
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchGitDiff = vi.mocked(fetchGitDiff);
    mockContext = makeContextWithCwd();
  });

  // 【補足】シェル実行サンドボックスが有効な場合（getShellExecutionSandbox が設定を返す）は、ホスト側で直接 git を実行すると
  // サンドボックスの制約をすり抜けてしまうため、プレビューを拒否して「Shell ツール経由で git diff を実行して」と案内する。
  // 対話・非対話の両モードで fetchGitDiff が呼ばれないことを it.each でまとめて確認する。
  it.each(['interactive', 'non_interactive'] as const)(
    'rejects the host Git preview in sandboxed %s mode',
    async (executionMode) => {
      const context = makeContextWithCwd();
      context.executionMode = executionMode;
      context.services.config!.getShellExecutionSandbox = vi
        .fn()
        .mockReturnValue({ network: 'closed' });
      expect(await diffCommand.action!(context, '')).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Run git diff through the Shell tool'),
      });
      expect(mockFetchGitDiff).not.toHaveBeenCalled();
    },
  );

  // 【補足】Config が無いとき（createMockCommandContext() の既定は config なし）はエラーを返すことを確認する。
  it('errors when config is unavailable', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    const noConfigContext = createMockCommandContext();
    const result = await diffCommand.action(noConfigContext, '');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  it('errors when getWorkingDir and getProjectRoot both return empty', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    // Non-interactive mode runs the fetchGitDiff path that actually needs a
    // cwd. Interactive mode short-circuits to opening the dialog (the
    // dialog's own hooks tolerate a missing cwd by showing the empty state),
    // so the cwd guard only fires off the dialog path.
    // 日本語
    // 非対話モードは cwd を実際に必要とする fetchGitDiff の経路を通る。対話モードはダイアログを開く処理へ
    // 即座に分岐する（ダイアログ側のフックは cwd が無ければ空表示にして許容する）。そのため cwd のチェックは
    // ダイアログ以外の経路でだけ働く。
    const noCwdContext = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getWorkingDir: () => '',
          getProjectRoot: () => '',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
      },
    });
    const result = await diffCommand.action(noCwdContext, '');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  // 【補足】fetchGitDiff が例外を投げた場合、その原因（permission denied）を含むエラーメッセージを返すことを確認する。
  it('surfaces an error when fetchGitDiff throws', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockRejectedValueOnce(new Error('permission denied'));
    const result = await diffCommand.action(mockContext, '');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain(
      'permission denied',
    );
  });

  // 【補足】fetchGitDiff が null を返すのは「Git リポジトリでない」か「merge/rebase の途中」などの一時状態。
  // その場合は info メッセージで理由を伝えることを確認する。
  it('reports when not in a git repo or transient state', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue(null);
    const result = await diffCommand.action(mockContext, '');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
    expect((result as { content: string }).content).toMatch(
      /not a git repository|merge|rebase/i,
    );
  });

  // 【補足】変更 0 件なら「Clean working tree（作業ツリーはクリーン）」と表示することを確認する。
  it('reports clean working tree when stats show zero changes', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 0, linesAdded: 0, linesRemoved: 0 },
      perFileStats: new Map(),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    expect((result as { content: string }).content).toMatch(
      /Clean working tree/i,
    );
  });

  // 【補足】英語の単数形・複数形: 1 件なら "1 file"、"1 files" にならないことを確認する。
  it('uses singular "file" when exactly one file changed', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 3, linesRemoved: 1 },
      perFileStats: new Map([
        ['src/a.ts', { added: 3, removed: 1, isBinary: false }],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    expect(content).toMatch(/\b1 file\b/);
    expect(content).not.toMatch(/\b1 files\b/);
  });

  // 【補足】ヘッダー（変更ファイル数・合計 +追加 / -削除）と、ファイルごとの行が出力されることを確認する。
  // perFileStats は Map<ファイルパス, { added, removed, isBinary, ... }>。
  it('renders header and per-file rows with +added / -removed', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 2, linesAdded: 7, linesRemoved: 3 },
      perFileStats: new Map([
        ['src/a.ts', { added: 5, removed: 2, isBinary: false }],
        ['src/b.ts', { added: 2, removed: 1, isBinary: false }],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    expect(content).toContain('2 files changed');
    expect(content).toContain('+7');
    expect(content).toContain('-3');
    expect(content).toContain('src/a.ts');
    expect(content).toContain('src/b.ts');
  });

  // 【補足】リネームされたファイル（oldPath あり）は「旧パス → 新パス」の形で表示されることを確認する。
  it('shows renamed files as `old → new`', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 2, linesRemoved: 1 },
      perFileStats: new Map([
        [
          'src/new-name.ts',
          {
            added: 2,
            removed: 1,
            isBinary: false,
            oldPath: 'src/old-name.ts',
          },
        ],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    const row = content.split('\n').find((l) => l.includes('new-name.ts'))!;
    expect(row).toContain('src/old-name.ts → src/new-name.ts');
  });

  // 【補足】Git 未追跡（untracked）の新規テキストファイルは行数と「(new)」マーカー付きで表示され、
  // 追跡済みファイルの行と列位置（ファイル名の開始位置）が揃うことを確認する。
  it('shows untracked text files with their line count and a (new) marker', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 2, linesAdded: 12, linesRemoved: 2 },
      perFileStats: new Map([
        ['src/a.ts', { added: 10, removed: 2, isBinary: false }],
        [
          'notes.md',
          { added: 2, removed: 0, isBinary: false, isUntracked: true },
        ],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    const lines = content.split('\n');
    const aLine = lines.find((l) => l.endsWith('src/a.ts'))!;
    const newLine = lines.find((l) => l.includes('notes.md'))!;
    expect(newLine).toContain('+ 2');
    expect(newLine).toContain('(new)');
    // Stat columns stay aligned across tracked and new rows.
    // 日本語: 統計列は、追跡済みの行と新規の行で位置が揃ったままになる。
    expect(aLine.indexOf('src/a.ts')).toBe(newLine.indexOf('notes.md'));
  });

  // 【補足】巨大な未追跡ファイルは行数を途中までしか数えない（truncated: true）。その場合「(new, partial)」と表示する。
  it('marks truncated untracked text files with (new, partial)', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 10000, linesRemoved: 0 },
      perFileStats: new Map([
        [
          'big.log',
          {
            added: 10000,
            removed: 0,
            isBinary: false,
            isUntracked: true,
            truncated: true,
          },
        ],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    const row = content.split('\n').find((l) => l.includes('big.log'))!;
    expect(row).toContain('(new, partial)');
    expect(row).not.toContain(' (new)');
  });

  // 【補足】削除された追跡済みファイルは「(deleted)」と削除行数を表示することを確認する。
  it('marks deleted tracked files with (deleted)', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 0, linesRemoved: 5 },
      perFileStats: new Map([
        [
          'gone.txt',
          { added: 0, removed: 5, isBinary: false, isDeleted: true },
        ],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    const row = content.split('\n').find((l) => l.includes('gone.txt'))!;
    expect(row).toContain('(deleted)');
    expect(row).toContain('-5');
  });

  // 【補足】削除されたバイナリファイルは行数が無いので、数値の代わりに `~` を置き「(binary, deleted)」と表示する。
  it('marks deleted binary tracked files with (binary, deleted)', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 0, linesRemoved: 0 },
      perFileStats: new Map([
        ['gone.bin', { added: 0, removed: 0, isBinary: true, isDeleted: true }],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    const row = content.split('\n').find((l) => l.includes('gone.bin'))!;
    expect(row).toContain('(binary, deleted)');
    expect(row.trimStart().startsWith('~')).toBe(true);
  });

  // 【補足】未追跡のバイナリファイルは「(binary, new)」と表示し、+N の行数は出さず `~` を置くことを確認する。
  it('marks binary untracked files with (binary, new) and no line count', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 0, linesRemoved: 0 },
      perFileStats: new Map([
        [
          'blob.bin',
          { added: 0, removed: 0, isBinary: true, isUntracked: true },
        ],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    const binaryLine = content.split('\n').find((l) => l.includes('blob.bin'))!;
    expect(binaryLine).toContain('(binary, new)');
    expect(binaryLine).not.toMatch(/\+\d/);
    expect(binaryLine.trimStart().startsWith('~')).toBe(true);
  });

  // 【補足】4 桁の行数（9999）があっても、全行で数値列の幅を揃えてファイル名の位置が一致することを確認する。
  it('pads counts consistently for 4-digit values', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 2, linesAdded: 9999, linesRemoved: 1 },
      perFileStats: new Map([
        ['big.ts', { added: 9999, removed: 0, isBinary: false }],
        ['tiny.ts', { added: 0, removed: 1, isBinary: false }],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    // Both rows must use the same prefix width so they align.
    // 日本語: 揃えるため、両方の行で同じ幅のプレフィックス（数値列）を使わなければならない。
    const bigLine = content.split('\n').find((l) => l.endsWith('big.ts'))!;
    const tinyLine = content.split('\n').find((l) => l.endsWith('tiny.ts'))!;
    expect(bigLine.indexOf('big.ts')).toBe(tinyLine.indexOf('tiny.ts'));
    expect(content).toContain('+9999');
  });

  // 【補足】ファイルごとの表示件数には上限がある。filesCount（60）に対して詳細が 1 件しか無い場合、
  // 「残り 59 件（59 more）」の注記が出ることを確認する。
  it('notes how many files were hidden beyond the per-file cap', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 60, linesAdded: 100, linesRemoved: 20 },
      perFileStats: new Map([
        ['src/a.ts', { added: 1, removed: 0, isBinary: false }],
      ]),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    expect(content).toContain('60 files changed');
    expect(content).toMatch(/59 more/);
  });

  // 【補足】変更ファイルが大量だと fetchGitDiff は `git diff --shortstat` による高速経路で合計だけを返し、
  // perFileStats は空になる。その場合はヘッダーだけを表示し、「先頭 N 件を表示」の注記は出さないことを確認する。
  it('shows header only when the shortstat fast path yields no per-file data', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1000, linesAdded: 50_000, linesRemoved: 8_000 },
      perFileStats: new Map(),
    } satisfies GitDiffResult);
    const result = await diffCommand.action(mockContext, '');
    const content = (result as { content: string }).content;
    expect(content).toContain('1000 files changed');
    expect(content).not.toMatch(/more \(showing first/);
  });
});

// 【補足】対話モード固有の動作を検証するグループ。
describe('diffCommand interactive mode', () => {
  let mockFetchGitDiff: Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchGitDiff = vi.mocked(fetchGitDiff);
  });

  it('opens the diff dialog without touching git or the history', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    const ctx = makeInteractiveContext();

    const result = await diffCommand.action(ctx, '');
    expect(result).toEqual({ type: 'dialog', dialog: 'diff' });
    // Dialog ownership: the data fetch happens inside the dialog's hooks,
    // not in the command. Asserting we *don't* call git here keeps the
    // contract from regressing to the old "summary in scroll history"
    // behavior, which paid for a git fetch before the user could even
    // see the picker.
    // 日本語
    // ダイアログが責務を持つ: データ取得はコマンドではなくダイアログのフック内で行う。ここで git を「呼ばない」ことを
    // 検証しておくと、旧来の「スクロール履歴に要約を出す」動作（ユーザーが選択画面を見る前に git の取得コストを払っていた）
    // への後戻りを防げる。
    expect(mockFetchGitDiff).not.toHaveBeenCalled();
    expect(ctx.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】対話モードでも Config が無ければダイアログを開かずにエラーを返すことを確認する。
  it('errors when config is unavailable even in interactive mode', async () => {
    if (!diffCommand.action) throw new Error('Command has no action');
    const ctx = createMockCommandContext({ executionMode: 'interactive' });
    const result = await diffCommand.action(ctx, '');
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });
});

describe('computeDiffColumnWidths', () => {
  // Direct contract test — both the Ink component and the plain-text
  // renderer call this helper, so its output binds their column alignment.
  // If anyone changes the formula, both paths must shift together.
  //
  // 日本語
  // 直接の契約テスト。Ink コンポーネント（ターミナル UI）とプレーンテキストのレンダラーの両方がこのヘルパーを
  // 呼ぶため、その出力が両者の列揃えを決める。計算式を変えるなら両方の経路が一緒に変わらなければならない。
  // 【補足】戻り値: addWidth = 追加行数の最大桁数、remWidth = 削除行数の最大桁数、
  // statColumnWidth = `+` + addWidth + 空白 + `-` + remWidth の合計幅。
  it('reports min widths of 1 for an empty row list', () => {
    // 【補足】行が無いときも最小幅 1 桁で計算されることを確認する。
    expect(computeDiffColumnWidths([])).toEqual({
      addWidth: 1,
      remWidth: 1,
      statColumnWidth: 5, // `+_ -_` with single-digit padding （日本語: 1 桁パディングでの `+_ -_` の幅）
    });
  });

  // 【補足】バイナリでない行のうち最大の値（追加 9999 = 4 桁、削除 100 = 3 桁）に列幅が合わせられることを確認する。
  it('sizes columns to the widest non-binary row', () => {
    const widths = computeDiffColumnWidths([
      {
        filename: 'a',
        added: 9999,
        removed: 5,
        isBinary: false,
        isUntracked: false,
        isDeleted: false,
        truncated: false,
      },
      {
        filename: 'b',
        added: 2,
        removed: 100,
        isBinary: false,
        isUntracked: false,
        isDeleted: false,
        truncated: false,
      },
    ]);
    // 1 (`+`) + 4 (digits) + 1 (` `) + 1 (`-`) + 3 (digits) = 10
    // 日本語: 1（`+` の分）+ 4（桁数）+ 1（空白）+ 1（`-` の分）+ 3（桁数）= 10 となる
    expect(widths).toEqual({ addWidth: 4, remWidth: 3, statColumnWidth: 10 });
  });

  it('ignores binary rows when computing widths', () => {
    // A binary row must not push the numeric column wider, otherwise the
    // `~` placeholder ends up padded to a column that no real number ever
    // occupies.
    // 日本語
    // バイナリ行が数値列を広げてはならない。さもないと `~` のプレースホルダーが、実際の数値が
    // 一度も入らない幅の列に合わせてパディングされてしまう。
    const widths = computeDiffColumnWidths([
      {
        filename: 'a',
        added: 1,
        removed: 1,
        isBinary: false,
        isUntracked: false,
        isDeleted: false,
        truncated: false,
      },
      {
        filename: 'b.bin',
        isBinary: true,
        isUntracked: false,
        isDeleted: false,
        truncated: false,
      },
    ]);
    expect(widths).toEqual({ addWidth: 1, remWidth: 1, statColumnWidth: 5 });
  });

  it('counts untracked text rows in width calculation', () => {
    // Untracked rows render as `+N -0  filename (new)`; their `added`
    // value must be allowed to widen the column.
    // 日本語
    // 未追跡の行は `+N -0  ファイル名 (new)` と描画されるので、その `added` の値で列が広がることを許す必要がある。
    const widths = computeDiffColumnWidths([
      {
        filename: 'fresh.log',
        added: 12345,
        removed: 0,
        isBinary: false,
        isUntracked: true,
        isDeleted: false,
        truncated: false,
      },
    ]);
    expect(widths.addWidth).toBe(5);
    expect(widths.statColumnWidth).toBe(1 + 5 + 1 + 1 + 1);
  });
});

// 【補足】コマンドの登録情報（対応する実行モード）を検証するグループ。
describe('diffCommand registration', () => {
  it('declares all execution modes so it works in non-interactive and ACP', () => {
    expect(diffCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });
});

describe('renderDiffModelText filename sanitization', () => {
  // Regression for the non-interactive ANSI-injection vector: the
  // interactive path runs the full HistoryItem through
  // `escapeAnsiCtrlCodes(item)` in `HistoryItemDisplay`, but text output
  // (non-interactive / ACP) was streaming `r.filename` straight into
  // stdout / logs / transports without that hop. A hostile filename like
  // `evil\x1b[31m.txt` could therefore inject color resets, cursor moves,
  // or full screen clears into CI logs. The renderer now pipes filenames
  // through `escapeAnsiCtrlCodes` at the text boundary.
  // 日本語
  // 非対話モードでの ANSI インジェクション（制御コード注入）経路に対する回帰テスト。対話経路では
  // `HistoryItemDisplay` が HistoryItem 全体を `escapeAnsiCtrlCodes(item)` に通すが、テキスト出力
  // （非対話 / ACP）は `r.filename` をその処理を経ずに stdout / ログ / トランスポートへ流していた。
  // そのため `evil\x1b[31m.txt` のような悪意あるファイル名で、CI ログに色リセット・カーソル移動・
  // 画面全消去などを注入できてしまった。現在はレンダラーがテキスト出力の境界でファイル名を
  // `escapeAnsiCtrlCodes` に通している。
  // 【補足】Git はファイル名にほぼ任意のバイトを許すため、ファイル名は「信頼できない入力」として扱う必要がある。
  let mockFetchGitDiff: Mock;
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchGitDiff = vi.mocked(fetchGitDiff);
  });

  // 【補足】指定した perFileStats で非対話モードの /diff を実行し、出力テキストを返すテスト用ヘルパー。
  async function renderText(perFileStats: Map<string, unknown>) {
    if (!diffCommand.action) throw new Error('Command has no action');
    mockFetchGitDiff.mockResolvedValue({
      stats: { filesCount: 1, linesAdded: 1, linesRemoved: 0 },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      perFileStats: perFileStats as any,
    } satisfies GitDiffResult);
    const result = await diffCommand.action(makeContextWithCwd(), '');
    return (result as { content: string }).content;
  }

  // 【補足】ESC（\x1b）で始まる色指定シーケンスが、エスケープ済み文字列（\u001b）として出力されることを確認する。
  it('escapes raw ANSI escape sequences embedded in tracked filenames', async () => {
    const evil = 'safe\x1b[31mEVIL\x1b[0m.txt';
    const content = await renderText(
      new Map([[evil, { added: 1, removed: 0, isBinary: false }]]),
    );
    // The raw ESC byte must not survive into the text output — it would
    // otherwise be interpreted as an SGR by any downstream terminal.
    // 日本語: 生の ESC バイトがテキスト出力に残ってはならない。残ると下流の端末で SGR（文字装飾指定）として解釈されてしまう。
    expect(content).not.toContain('\x1b[');
    // The literal escaped form is what `escapeAnsiCtrlCodes` produces.
    // 日本語: `escapeAnsiCtrlCodes` が生成するのは、このリテラルにエスケープされた形。
    expect(content).toContain('\\u001b[31m');
  });

  // 【補足】バイナリ / 未追跡 / 削除の各サフィックス付き行の分岐でも、ファイル名がエスケープされることを確認する。
  it('escapes ANSI sequences in untracked / binary / deleted suffix rows', async () => {
    const evilBinary = 'img\x1b[2J.png';
    const evilUntracked = 'note\x1b[H.md';
    const evilDeleted = 'gone\x1b[0K.txt';
    const content = await renderText(
      new Map<string, unknown>([
        [evilBinary, { added: 0, removed: 0, isBinary: true }],
        [
          evilUntracked,
          { added: 1, removed: 0, isBinary: false, isUntracked: true },
        ],
        [
          evilDeleted,
          { added: 0, removed: 1, isBinary: false, isDeleted: true },
        ],
      ]),
    );
    expect(content).not.toContain('\x1b[');
    // All three suffix branches still render their markers.
    // 日本語: 3 種類のサフィックス分岐はいずれもマーカーを描画したまま。
    expect(content).toContain('(binary)');
    expect(content).toContain('(new)');
    expect(content).toContain('(deleted)');
  });

  // 【補足】ANSI エスケープシーケンスの形をしない単独の制御文字（改行・CR・BS・BEL・DEL）もエスケープされることを確認する。
  it('escapes standalone control bytes that ansi-regex does not match', async () => {
    // Filenames git permits but that aren't part of an ANSI escape sequence:
    // raw newline, carriage return, backspace, BEL, and DEL. Each one would
    // otherwise reorder, overwrite, or beep its way through the rendered
    // diff in the non-interactive / ACP path.
    // 日本語
    // Git が許すが ANSI エスケープシーケンスには該当しないファイル名: 生の改行、復帰（CR）、バックスペース、
    // BEL、DEL。どれも放置すると、非対話 / ACP 経路で描画される差分の並びを乱したり、上書きしたり、ビープ音を鳴らしたりする。
    const newline = 'bad\nINJECTED.txt';
    const cr = 'bad\roverwrite.txt';
    const bs = 'noisy\x08\x08\x08gone.txt';
    const bel = 'beep\x07.txt';
    const del = 'tail\x7f.txt';
    const content = await renderText(
      new Map<string, unknown>([
        [newline, { added: 1, removed: 0, isBinary: false }],
        [cr, { added: 1, removed: 0, isBinary: false }],
        [bs, { added: 1, removed: 0, isBinary: false }],
        [bel, { added: 1, removed: 0, isBinary: false }],
        [del, { added: 1, removed: 0, isBinary: false }],
      ]),
    );
    // None of the raw control bytes should survive into the rendered text.
    // 日本語: 生の制御バイトは、描画後のテキストに 1 つも残ってはならない。
    expect(content).not.toContain('\n\nINJECTED.txt');
    expect(content).not.toMatch(/\roverwrite\.txt/);
    expect(content).not.toContain('\x08');
    expect(content).not.toContain('\x07');
    expect(content).not.toContain('\x7f');
    // The escaped forms (JSON-style) are what we render instead.
    // 日本語: 代わりに描画されるのは（JSON 風に）エスケープされた形。
    expect(content).toContain('bad\\nINJECTED.txt');
    expect(content).toContain('bad\\roverwrite.txt');
  });
});
