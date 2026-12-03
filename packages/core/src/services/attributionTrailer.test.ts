/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { buildGitNotesCommand } from './attributionTrailer.js';
import type { CommitAttributionNote } from './commitAttribution.js';

// 【補足】このファイルの役割: attributionTrailer.ts の buildGitNotesCommand() の単体テスト。
// AI が `git commit` した後、「どのファイルを AI がどれだけ書いたか」という帰属（attribution）情報を
// JSON にして git notes（refs/notes/ai-attribution）へ書き込むコマンドを組み立てる関数である。
// 本番では packages/core/src/tools/shell.ts がコミット検出後にこの戻り値を execFile で実行する。
// ここでは (1) 引数の並びと対象 SHA、(2) JSON がシェルを通さず 1 引数で渡ること、
// (3) サイズ上限超過時に null を返すこと、(4) クォート文字を含むパスでも壊れないこと、を検証する。
// 実際に git は起動せず、戻り値（コマンド名と引数配列）だけを確認する純粋なテスト。

// 【補足】テスト用の帰属ノート。2 ファイルのうち片方は AI 75%、もう片方は人間 100% という想定で、
// 型 CommitAttributionNote（commitAttribution.ts）の全フィールドを埋めている。
const sampleNote: CommitAttributionNote = {
  version: 1,
  generator: 'Qwen-Coder',
  files: {
    'src/main.ts': { aiChars: 150, humanChars: 50, percent: 75 },
    'src/utils.ts': { aiChars: 0, humanChars: 200, percent: 0 },
  },
  summary: {
    aiPercent: 38,
    aiChars: 150,
    humanChars: 250,
    totalFilesTouched: 2,
    surfaces: ['cli'],
  },
  surfaceBreakdown: { cli: { aiChars: 150, percent: 38 } },
  excludedGenerated: ['package-lock.json'],
  excludedGeneratedCount: 1,
  promptCount: 3,
};

describe('attributionTrailer', () => {
  describe('buildGitNotesCommand', () => {
    // 【補足】呼び出し側がコミット直後に取得した 40 桁のコミット SHA を想定したダミー値。
    const TARGET_SHA = 'abc1234567890abcdef1234567890abcdef12345';

    // 【補足】`git notes --ref=... add -f -m <JSON> <SHA>` という引数の並びになっていることを確認する。
    // -f は同じコミットに既存のノートがあっても上書きするためのフラグ。
    it('should build a valid git notes invocation', () => {
      const cmd = buildGitNotesCommand(sampleNote, TARGET_SHA);
      expect(cmd).not.toBeNull();
      expect(cmd!.command).toBe('git');
      expect(cmd!.args.slice(0, 6)).toEqual([
        'notes',
        '--ref=refs/notes/ai-attribution',
        'add',
        '-f',
        '-m',
        // index 5 is the JSON note payload, asserted below
        // index 5 は JSON ノートの本体で、内容は次のテストで検証する
        cmd!.args[5],
      ]);
      // Note must target the captured SHA, not the symbolic `HEAD` —
      // otherwise a post-commit hook or chained command can move HEAD
      // between capture and exec, and `-f` lands the note on the
      // wrong commit.
      // ノートはシンボリックな `HEAD` ではなく、取得済みの SHA を対象にしなければならない —
      // そうしないと post-commit フックや連結されたコマンドが、SHA 取得から実行までの間に HEAD を進めてしまい、
      // `-f` によってノートが誤ったコミットに書き込まれる。
      // 【補足】いわゆる TOCTOU（確認時と使用時のずれ）問題の回避。
      expect(cmd!.args.at(-1)).toBe(TARGET_SHA);
    });

    it('should pass the JSON note as a single argv entry (no shell quoting)', () => {
      // The `-f` flag is at args[3]; the note JSON sits at args[5] between
      // `-m` and the target commit. Returning argv (rather than a
      // shell-quoted command string) keeps the payload off the shell
      // parser entirely so quotes, command substitution, and
      // platform-specific escaping cannot break it on cmd.exe / PowerShell.
      // `-f` フラグは args[3]、ノートの JSON は `-m` と対象コミットの間の args[5] にある。
      // シェル用にクォートしたコマンド文字列ではなく argv（引数配列）を返すことで、ペイロードは
      // シェルのパーサーを一切通らない。そのためクォート、コマンド置換（$(...) など）、
      // プラットフォーム固有のエスケープによって cmd.exe / PowerShell 上で壊されることがない。
      // 【補足】args[5] をそのまま JSON.parse できる＝余計なクォートやエスケープが付いていないことの確認。
      const cmd = buildGitNotesCommand(sampleNote, TARGET_SHA)!;
      const noteArg = cmd.args[5]!;
      const parsed = JSON.parse(noteArg);
      expect(parsed.version).toBe(1);
      expect(parsed.summary.aiPercent).toBe(38);
      expect(parsed.files['src/main.ts'].percent).toBe(75);
    });

    // 【補足】ノートが MAX_NOTE_BYTES（30KB）を超えたら null を返し、git を呼ばないことを確認する。
    // Windows ではコマンドライン長が約 32K 文字に制限されるため、巨大な引数で起動失敗するのを事前に避ける。
    // 長いパスを 2000 件入れて意図的に上限を超えさせている。
    it('should return null when note exceeds size limit', () => {
      const hugeNote: CommitAttributionNote = {
        ...sampleNote,
        files: {},
        excludedGenerated: [],
        excludedGeneratedCount: 0,
      };
      for (let i = 0; i < 2000; i++) {
        hugeNote.files[
          `src/very/long/path/to/some/deeply/nested/file_${i}.ts`
        ] = { aiChars: 999999, humanChars: 999999, percent: 50 };
      }
      expect(buildGitNotesCommand(hugeNote, TARGET_SHA)).toBeNull();
    });

    it('should leave single quotes literal in the argv payload', () => {
      // The previous string-based command needed bash-style quote escaping.
      // With argv, the apostrophe stays literal — the executor passes it
      // through to git unmolested.
      // 以前の文字列ベースのコマンドでは bash 流のクォートのエスケープが必要だった。
      // argv 形式ならアポストロフィ（'）はそのまま残り、実行側はそれを手を加えずに git へ渡す。
      // 【補足】ファイル名に ' を含んでも JSON が壊れず、元のキー名で取り出せることを検証する回帰テスト。
      const noteWithQuotes: CommitAttributionNote = {
        ...sampleNote,
        files: {
          "it's-a-file.ts": { aiChars: 10, humanChars: 5, percent: 67 },
        },
      };
      const cmd = buildGitNotesCommand(noteWithQuotes, TARGET_SHA);
      expect(cmd).not.toBeNull();
      const parsed = JSON.parse(cmd!.args[5]!);
      expect(parsed.files["it's-a-file.ts"].percent).toBe(67);
    });
  });
});
