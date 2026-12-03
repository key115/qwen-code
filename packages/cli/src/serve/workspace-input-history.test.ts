/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-input-history.ts（デーモンでワークスペースごとの入力履歴
// ＝プロンプト履歴 'prompt' とシェルコマンド履歴 'shell' をディスクに保存・読み出しする処理）の単体テスト。
// - 環境変数 QWEN_HOME を一時ディレクトリに向け、実ユーザーの ~/.qwen を汚さずに実ファイルで検証する。
// - 検証観点: 空白除去と重複排除（最新に寄せる）、ワークスペース間の分離、件数・文字数の上限、
//   同時追記の直列化、TUI（ターミナル UI）のシェル履歴ファイル形式との互換、壊れたファイルを
//   上書きしない安全性、失敗後の回復、プロンプト本文の抽出。
// - 本体の呼び出し元: serve/routes/workspace-input-history.ts、serve/routes/session.ts。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  appendWorkspaceInputHistory,
  extractPromptHistoryText,
  getWorkspaceInputHistoryFilePath,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS,
  readWorkspaceInputHistory,
} from './workspace-input-history.js';

describe('workspace-input-history', () => {
  const originalQwenHome = process.env['QWEN_HOME'];
  let scratch: string;
  let workspaceA: string;
  let workspaceB: string;

  // 【補足】一時ディレクトリにホーム（QWEN_HOME）と 2 つのワークスペースを作る。
  // afterEach で QWEN_HOME を元の値に戻し、一時ディレクトリを削除する。
  beforeEach(async () => {
    scratch = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-workspace-input-history-'),
    );
    const home = path.join(scratch, 'home');
    workspaceA = path.join(scratch, 'workspace-a');
    workspaceB = path.join(scratch, 'workspace-b');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(workspaceA, { recursive: true });
    await fs.mkdir(workspaceB, { recursive: true });
    process.env['QWEN_HOME'] = home;
  });

  afterEach(async () => {
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    await fs.rm(scratch, { recursive: true, force: true });
  });

  // 【補足】履歴ファイルが無ければ空配列を返し、revision（内容ハッシュ先頭 16 桁の 16 進）も付く。
  it('returns empty snapshot when no history file exists', async () => {
    const snapshot = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(snapshot.kind).toBe('prompt');
    expect(snapshot.entries).toEqual([]);
    expect(snapshot.revision).toMatch(/^[0-9a-f]{16}$/);
  });

  // 【補足】前後の空白を除いて追記し、同じ内容が再度追記されたら古い方を消して末尾（最新）へ移す。
  // 別ワークスペースの履歴とは混ざらない。
  it('appends, trims, deduplicates to newest, and isolates by workspace', async () => {
    await appendWorkspaceInputHistory(workspaceA, 'prompt', '  first  ');
    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'second');
    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'first');
    await appendWorkspaceInputHistory(workspaceB, 'prompt', 'other-workspace');

    const snapA = await readWorkspaceInputHistory(workspaceA, 'prompt');
    const snapB = await readWorkspaceInputHistory(workspaceB, 'prompt');
    expect(snapA.entries).toEqual(['second', 'first']);
    expect(snapB.entries).toEqual(['other-workspace']);
  });

  // 【補足】空白だけ・文字数上限超過の入力は無視して null を返し、ファイルも作らない。
  it('ignores blank and oversized entries without creating files', async () => {
    expect(
      await appendWorkspaceInputHistory(workspaceA, 'prompt', '   \n\t  '),
    ).toBeNull();
    expect(
      await appendWorkspaceInputHistory(
        workspaceA,
        'prompt',
        'x'.repeat(MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS + 1),
      ),
    ).toBeNull();

    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await expect(fs.access(filePath)).rejects.toThrow();
  });

  // 【補足】上限件数を超えた分は古い順に捨てる（上限 + 15 件追記すると先頭は prompt-16）。
  // 読み出し時の limit 引数で最新 N 件だけ取得できる（上限が 100 件のため 113〜115 が最新 3 件）。
  it('caps stored entries at MAX_WORKSPACE_INPUT_HISTORY_ENTRIES and honors limit', async () => {
    for (let i = 1; i <= MAX_WORKSPACE_INPUT_HISTORY_ENTRIES + 15; i++) {
      await appendWorkspaceInputHistory(workspaceA, 'prompt', `prompt-${i}`);
    }

    const full = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(full.entries).toHaveLength(MAX_WORKSPACE_INPUT_HISTORY_ENTRIES);
    expect(full.entries[0]).toBe('prompt-16');
    expect(full.entries[full.entries.length - 1]).toBe(
      `prompt-${MAX_WORKSPACE_INPUT_HISTORY_ENTRIES + 15}`,
    );

    const limited = await readWorkspaceInputHistory(workspaceA, 'prompt', 3);
    expect(limited.entries).toEqual(['prompt-113', 'prompt-114', 'prompt-115']);
  });

  // 【補足】20 件を同時に追記しても、パス単位の直列化により読み込み→書き込みの競合で
  // 失われるエントリが無いことを検証する。
  it('serializes concurrent appends without dropping entries', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        appendWorkspaceInputHistory(workspaceA, 'prompt', `concurrent-${i}`),
      ),
    );

    const snap = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(snap.entries).toHaveLength(20);
    expect(new Set(snap.entries).size).toBe(20);
  });

  // 【補足】シェル履歴はターミナル UI と同じファイル（Storage.getHistoryFilePath()）を共有し、
  // 古い順の JSON 配列形式で読み書きする（デーモンと TUI のどちらで実行した履歴も相互に見えるように）。
  it('shares Storage.getHistoryFilePath() in the TUI oldest-first format', async () => {
    const shellFile = new Storage(workspaceA).getHistoryFilePath();
    expect(getWorkspaceInputHistoryFilePath(workspaceA, 'shell')).toBe(
      shellFile,
    );

    // TUI useShellHistory loads oldest-first JSON and reverses it for Up key.
    // TUI の useShellHistory は古い順の JSON を読み込み、↑キー用に逆順にする。
    await fs.mkdir(path.dirname(shellFile), { recursive: true });
    await fs.writeFile(
      shellFile,
      JSON.stringify(['ls -la', 'git status']),
      'utf8',
    );

    const before = await readWorkspaceInputHistory(workspaceA, 'shell');
    expect(before.entries).toEqual(['ls -la', 'git status']);

    await appendWorkspaceInputHistory(workspaceA, 'shell', 'npm test');
    const after = await readWorkspaceInputHistory(workspaceA, 'shell');
    expect(after.entries).toEqual(['ls -la', 'git status', 'npm test']);

    // TUI reload sees npm test as the newest command on the first Up key.
    // TUI が読み直すと、最初の↑キーで npm test が最新のコマンドとして見える。
    const rawOnDisk = JSON.parse(await fs.readFile(shellFile, 'utf8'));
    expect(rawOnDisk).toEqual(['ls -la', 'git status', 'npm test']);
  });

  // 【補足】旧形式（1 行 1 コマンド、行末 `\` で継続行）のシェル履歴も読め、追記時には
  // JSON 配列形式に移行しつつ既存エントリを保持する。
  it('preserves legacy line-based shell history including continuations', async () => {
    const shellFile = getWorkspaceInputHistoryFilePath(workspaceA, 'shell');
    await fs.mkdir(path.dirname(shellFile), { recursive: true });
    await fs.writeFile(shellFile, 'echo start\nprintf "a\\\nb"\n', 'utf8');

    expect(
      (await readWorkspaceInputHistory(workspaceA, 'shell')).entries,
    ).toEqual(['echo start', 'printf "a b"']);
    await appendWorkspaceInputHistory(workspaceA, 'shell', 'npm test');
    expect(JSON.parse(await fs.readFile(shellFile, 'utf8'))).toEqual([
      'echo start',
      'printf "a b"',
      'npm test',
    ]);
  });

  // 【補足】壊れた JSON や想定外の要素を含む履歴ファイルは、読み出し・追記ともにエラーにし、
  // ファイル内容を上書きしない（ユーザーのデータを失わないため）。
  it('refuses to overwrite a malformed prompt history file', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, '{not valid json', 'utf8');

    await expect(
      readWorkspaceInputHistory(workspaceA, 'prompt'),
    ).rejects.toThrow();
    await expect(
      appendWorkspaceInputHistory(workspaceA, 'prompt', 'new entry'),
    ).rejects.toThrow();
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(
      '{not valid json',
    );

    const invalidShape = JSON.stringify(['valid prompt', { bad: true }]);
    await fs.writeFile(filePath, invalidShape, 'utf8');
    await expect(
      appendWorkspaceInputHistory(workspaceA, 'prompt', 'also rejected'),
    ).rejects.toThrow(/Invalid workspace input history file/);
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(invalidShape);
  });

  // 【補足】履歴ファイルのパスにディレクトリがあって追記に失敗しても、エラーは呼び出し元にだけ返り、
  // 未処理の Promise 拒否（unhandledRejection）を発生させない。原因を取り除けば次の追記は成功する
  // （直列化キューが失敗で詰まらない）ことも確認する。
  it('reports append failure only to the caller and later recovers', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(filePath, { recursive: true });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      await expect(
        appendWorkspaceInputHistory(workspaceA, 'prompt', 'first'),
      ).rejects.toThrow();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      await fs.rmdir(filePath);
      await appendWorkspaceInputHistory(workspaceA, 'prompt', 'recovered');
      expect(
        (await readWorkspaceInputHistory(workspaceA, 'prompt')).entries,
      ).toEqual(['recovered']);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  // 【補足】履歴に残すプロンプト本文の抽出: ユーザーが実際に入力した文字列（submittedPrompt。
  // @ファイル参照の展開前）を優先し、無ければテキストブロックを改行で連結する。テキストが無ければ undefined。
  it('extracts submittedPrompt first and falls back to text blocks', () => {
    expect(
      extractPromptHistoryText(
        [{ type: 'text', text: 'expanded file contents' }],
        '  check @src/app.ts  ',
      ),
    ).toBe('check @src/app.ts');

    expect(
      extractPromptHistoryText([
        { type: 'image', data: 'abc' },
        { type: 'text', text: 'line one' },
        { type: 'text', text: 'line two' },
      ]),
    ).toBe('line one\nline two');

    expect(extractPromptHistoryText([{ type: 'image', data: 'abc' }])).toBe(
      undefined,
    );
  });
});
