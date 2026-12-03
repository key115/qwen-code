/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: truncation.ts（ツール出力の切り詰めと全文の退避保存）の単体テスト。
// LLM に返すツール出力が大きすぎるとコンテキストウィンドウを圧迫するので、truncation.ts は
//   - truncateAndSaveToFile(): 文字数/行数の上限を超えた出力を、先頭/末尾のプレビューに縮め、全文を一時ファイルに保存
//   - truncateToolOutput(): Config から上限を読んで上記を呼び、テレメトリ（計測ログ）を記録する高レベル関数
//   - truncateLlmContent(): 文字列または Part[]（テキスト + 画像など）を受け取り、テキスト部分だけ切り詰める
//   - persistAndTruncateToolResult(): 結果全体を tool-results ディレクトリに保存し `<persisted-output>` スタブを返す
//   - isAlreadyTruncated() / isPersistedOutputStub(): 二重処理を防ぐための「切り詰め済み」判定
// を提供する。呼び出し元は packages/core/src/core/coreToolScheduler.ts や shell.ts・mcp-tool.ts・web-fetch.ts など。
// ファイル I/O（node:fs/promises、atomicWriteFile）とテレメトリはモックし、実際のディスクには書かない。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Part } from '@google/genai';
import {
  truncateAndSaveToFile,
  truncateToolOutput,
  truncateLlmContent,
  isAlreadyTruncated,
  isPersistedOutputStub,
  TOOL_OUTPUT_TRUNCATED_PREFIX,
  PREVIEW_SIZE_CHARS,
  persistAndTruncateToolResult,
  MAX_SESSION_BYTES,
} from './truncation.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import {
  logToolOutputTruncated,
  logToolResultSize,
  logToolResultPersisted,
} from '../telemetry/loggers.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
// 【補足】vi.mock はモジュール全体を自動モック（全関数が vi.fn）に置き換える。Vitest がファイル先頭へ巻き上げる（hoist）ので
// import より後に書いても import 時点で既にモックが適用される。

vi.mock('node:fs/promises');
vi.mock('../utils/atomicFileWrite.js');
vi.mock('../telemetry/loggers.js', () => ({
  logToolOutputTruncated: vi.fn(),
  logToolResultSize: vi.fn(),
  logToolResultPersisted: vi.fn(),
}));

// 【補足】vi.mocked() は型だけをモック型に変換するヘルパー（実行時は同じ関数）。mockResolvedValue 等を型安全に呼べる。
// TRUNCATED_HEADER / PREVIEW_MARKER は切り詰め後のテキストに含まれる定型文で、アサーションで使う。
// tmpConfig は truncateToolOutput 等に渡す最小の Config スタブ（上限 25,000 文字・1,000 行）。
const mockWriteFile = vi.mocked(fs.writeFile);
const mockMkdir = vi.mocked(fs.mkdir);
const TRUNCATED_HEADER = 'Tool output was too large and has been truncated';
const PREVIEW_MARKER = 'Truncated part of the output:\n';
const tmpConfig = {
  getTruncateToolOutputThreshold: () => 25_000,
  getTruncateToolOutputLines: () => 1000,
  storage: { getProjectTempDir: () => '/tmp' },
} as unknown as Config;

// 【補足】各テスト前にモックの呼び出し履歴を消し、mkdir/writeFile は既定で成功するように戻す。
beforeEach(() => {
  vi.clearAllMocks();
  mockMkdir.mockResolvedValue(undefined);
  mockWriteFile.mockResolvedValue(undefined);
});

// 【補足】truncateAndSaveToFile(content, fileName, dir, threshold, truncateLines, keep, previewChars, ...) のテスト。
// この describe では上限を 40,000 文字・1,000 行に固定して検証する。
describe('truncateAndSaveToFile', () => {
  const THRESHOLD = 40_000;
  const TRUNCATE_LINES = 1000;
  const OUT_FILE = path.join('/tmp', 'test-file.output');

  /** Truncates at THRESHOLD / TRUNCATE_LINES. （THRESHOLD / TRUNCATE_LINES の上限で切り詰めるヘルパー。） */
  const save = (
    content: string,
    fileName = 'test-file',
    projectTempDir = '/tmp',
    keep?: 'head' | 'tail' | 'both',
  ) =>
    truncateAndSaveToFile(
      content,
      fileName,
      projectTempDir,
      THRESHOLD,
      TRUNCATE_LINES,
      keep,
    );
  // 【補足】プレビュー見出し（PREVIEW_MARKER）より後ろ、つまり実際に残った出力部分だけを取り出す。
  const truncatedPartOf = (wrapped: string) => wrapped.split(PREVIEW_MARKER)[1];
  /** The 'both' preview of `lines` at TRUNCATE_LINES: a fifth head, the rest tail. （`lines` を TRUNCATE_LINES で 'both' 方式にしたときのプレビュー: 先頭が 5 分の 1、残りが末尾。） */
  const bothEndsOf = (lines: string[]) => {
    const head = Math.floor(TRUNCATE_LINES / 5);
    return (
      lines.slice(0, head).join('\n') +
      '\n\n---\n... [CONTENT TRUNCATED] ...\n---\n\n' +
      lines.slice(-(TRUNCATE_LINES - head)).join('\n')
    );
  };

  // 【補足】「保存するかどうかの判定しきい値（5,000）」と「プレビューに残す量（previewChars=500）」が独立していることを確認する。
  it('uses a preview budget independent from the persistence trigger', async () => {
    const result = await truncateAndSaveToFile(
      'a'.repeat(10_000),
      'separate-preview',
      '/tmp',
      5000,
      Number.POSITIVE_INFINITY,
      'both',
      500,
    );

    expect(result.outputFile).toBe(
      path.join('/tmp', 'separate-preview.output'),
    );
    expect(result.content.length).toBeLessThan(2000);
  });

  // 【補足】文字数・行数とも上限以下なら内容をそのまま返し、ファイル書き込みもしない。
  it('should return content unchanged if below both threshold and line limit', async () => {
    const content = 'Short content';

    expect(await save(content)).toEqual({ content });
    expect(mockWriteFile).not.toHaveBeenCalled();
    expect(mockMkdir).not.toHaveBeenCalled();
  });

  // 【補足】文字数が上限以下でも、行数が上限（1,000 行）を超えれば切り詰めて全文を保存する。
  it('should truncate when line limit exceeded even if under character threshold', async () => {
    // 2000 short lines, well under the 40,000 char threshold
    // 短い行が 2000 行で、40,000 文字のしきい値を大きく下回る。
    const lines = Array(2000).fill('short');
    const content = lines.join('\n'); // ~12,000 chars, under THRESHOLD （約 12,000 文字で THRESHOLD 未満）

    expect(content.length).toBeLessThan(THRESHOLD);

    const result = await save(content);

    expect(result.outputFile).toBe(OUT_FILE);
    expect(mockMkdir).toHaveBeenCalledWith('/tmp', { recursive: true });
    expect(result.content).toContain(TRUNCATED_HEADER);
    expect(result.content).toContain(bothEndsOf(lines));
  });

  it('should reduce effective lines when line content would exceed character threshold', async () => {
    // 2000 lines of 100 chars = 200,000 chars; even cut to TRUNCATE_LINES
    // (1000) that is 100,000, still over THRESHOLD (40,000), so the
    // effective line count must shrink to fit the threshold.
    // 100 文字の行が 2000 行 = 200,000 文字。TRUNCATE_LINES（1000 行）に切っても 100,000 文字で、
    // まだ THRESHOLD（40,000）を超えるので、実際に残す行数をしきい値に収まるよう減らさなければならない。
    const result = await save(Array(2000).fill('x'.repeat(100)).join('\n'));

    expect(result.outputFile).toBeDefined();
    expect(result.content).toContain('... [CONTENT TRUNCATED] ...');

    // The truncated part (after the instructions header) should be roughly
    // within the character threshold.
    // （説明ヘッダーより後の）切り詰められた部分は、おおむね文字数のしきい値以内に収まるはず。
    const truncatedPart = truncatedPartOf(result.content);
    expect(truncatedPart.length).toBeLessThan(THRESHOLD * 1.5);

    // With 100 chars/line and 40,000 threshold, effective lines ≈ 400:
    // fewer than the default TRUNCATE_LINES.
    // 1 行 100 文字・しきい値 40,000 なら実効行数は約 400 行: 既定の TRUNCATE_LINES より少ない。
    expect(truncatedPart.split('\n').length).toBeLessThan(TRUNCATE_LINES);
  });

  it('should truncate content by lines when line limit is the binding constraint', async () => {
    // 2000 lines of 5 chars = ~12,000 chars, well under THRESHOLD (40,000),
    // so the line limit (1000) is the binding constraint, not the char threshold.
    // 5 文字の行が 2000 行 = 約 12,000 文字で THRESHOLD（40,000）を大きく下回るので、効いている制約は
    // 文字数のしきい値ではなく行数の上限（1000）である。
    const lines = Array(2000).fill('hello');
    const content = lines.join('\n');

    expect(content.length).toBeLessThan(THRESHOLD);

    const result = await save(content);

    expect(result.outputFile).toBe(OUT_FILE);
    expect(mockMkdir).toHaveBeenCalledWith('/tmp', { recursive: true });
    // 【補足】全文は mode 0o600（所有者のみ読み書き可）で保存される。ツール出力には秘密情報が含まれうるため。
    expect(mockWriteFile).toHaveBeenCalledWith(OUT_FILE, content, {
      mode: 0o600,
    });

    // Effective lines = min(1000, 40000/5) = 1000 (line limit is binding)
    // 実効行数 = min(1000, 40000/5) = 1000（行数の上限が効いている）。
    expect(result.content).toContain(TRUNCATED_HEADER);
    expect(result.content).toContain('Truncated part of the output:');
    expect(result.content).toContain(bothEndsOf(lines));
  });

  it('should truncate content with few but very long lines', async () => {
    const content = 'a'.repeat(200_000); // A single very long line （とても長い 1 行）

    const result = await save(content);

    expect(result.outputFile).toBe(OUT_FILE);
    // Full original content is saved to file (no wrapping)
    // 元の全文がそのままファイルに保存される（包みの文言は付かない）。
    expect(mockWriteFile).toHaveBeenCalledWith(OUT_FILE, content, {
      mode: 0o600,
    });

    expect(result.content).toContain(TRUNCATED_HEADER);
    expect(result.content).toContain('... [CONTENT TRUNCATED] ...');

    // The truncated content should stay near the character threshold
    // 切り詰めた内容は文字数のしきい値付近に収まるはず。
    expect(truncatedPartOf(result.content).length).toBeLessThan(
      THRESHOLD * 1.5,
    );
  });

  it('should stay near char threshold even when line lengths vary widely', async () => {
    // Mix of short and very long lines — the old average-based approach
    // would undercount because long lines in the tail blow past the budget.
    // 短い行ととても長い行の混在 — 古い「平均行長」ベースの方式では、末尾の長い行が予算を大きく超えてしまい、
    // 見積もりが過少になっていた。
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) {
      lines.push(i % 10 === 0 ? 'x'.repeat(5000) : 'short');
    }

    const result = await save(lines.join('\n'));

    expect(result.content).toContain('... [CONTENT TRUNCATED] ...');
    // Should stay within ~1.5x the threshold even with variable line lengths
    // 行の長さがばらついていても、しきい値の約 1.5 倍以内に収まるはず。
    expect(truncatedPartOf(result.content).length).toBeLessThan(
      THRESHOLD * 1.5,
    );
  });

  // 【補足】ファイル書き込みが失敗しても例外を投げず、ファイルパス無しで「全文を保存できなかった」旨の注記付きプレビューを返す。
  it('should handle file write errors gracefully', async () => {
    mockWriteFile.mockRejectedValue(new Error('File write failed'));

    const result = await save('a'.repeat(2_000_000));

    expect(result.outputFile).toBeUndefined();
    expect(result.content).toContain(
      '[Note: Could not save full output to file]',
    );
    expect(mockWriteFile).toHaveBeenCalled();
  });

  // 【補足】保存先は「指定ディレクトリ/ファイル名.output」になることを確認する。
  it('should save to correct file path with file name', async () => {
    const content = 'a'.repeat(200_000);

    const result = await save(content, 'unique-file-123', '/custom/temp/dir');

    const expectedPath = path.join(
      '/custom/temp/dir',
      'unique-file-123.output',
    );
    expect(result.outputFile).toBe(expectedPath);
    expect(mockWriteFile).toHaveBeenCalledWith(expectedPath, content, {
      mode: 0o600,
    });
  });

  // 【補足】出力が正しい JSON なら、先頭/末尾の行プレビューの代わりに「構造化サンプル」（各階層の一部のキーと要素だけ、
  // 配列の要素数などを添えたもの）を示す。全文ファイル・総文字数・SHA-256 ダイジェストなど、全文を取り戻すための情報も残す。
  it('summarizes valid JSON without losing the full payload or recovery metadata', async () => {
    const content = JSON.stringify({
      rows: Array.from({ length: 5000 }, (_, index) => ({
        index,
        label: 'sample value',
      })),
    });
    // The structured sample only applies inside its own preview size class.
    // 構造化サンプルは、プレビュー予算がサンプル自身のサイズ帯（PREVIEW_SIZE_CHARS 以下）のときだけ使われる。
    const result = await truncateAndSaveToFile(
      content,
      'test-file',
      '/tmp',
      THRESHOLD,
      TRUNCATE_LINES,
      'both',
      PREVIEW_SIZE_CHARS,
    );
    expect(result.content).toContain('Structured sample');
    expect(result.content).toContain(
      'The output below is a structured JSON sample; omitted values remain in the full output file.',
    );
    expect(result.content).not.toContain('beginning and end');
    expect(result.content).not.toContain('... [CONTENT TRUNCATED] ...');
    expect(result.content).toContain('"rows": 5000');
    expect(result.content).toContain(
      `Total characters: ${content.length}; total lines: 1`,
    );
    expect(result.content).toContain('Full output sha256:');
    expect(mockWriteFile).toHaveBeenCalledWith(
      expect.any(String),
      content,
      expect.any(Object),
    );
  });

  it('reports a JSON-sample envelope as already truncated', async () => {
    // The sample replaces both the head/tail preview and the description that
    // carried the marker, so the scheduler's persistence gate — which keys off
    // isAlreadyTruncated — has only the leading sentinel to go on. Without it
    // the gate persists an already-bounded result a second time.
    // サンプルは先頭/末尾のプレビューと、マーカーを含んでいた説明文の両方を置き換えるので、isAlreadyTruncated を
    // 手がかりにするスケジューラーの保存ゲートは、先頭の目印（sentinel）だけを頼りにすることになる。それが無いと、
    // ゲートは既に上限付きの結果をもう一度保存してしまう。
    const content = JSON.stringify({
      rows: Array.from({ length: 5000 }, (_, index) => ({ index })),
    });

    const result = await truncateAndSaveToFile(
      content,
      'json-envelope',
      '/tmp',
      THRESHOLD,
      TRUNCATE_LINES,
      'both',
      PREVIEW_SIZE_CHARS,
    );

    expect(result.content).not.toContain('... [CONTENT TRUNCATED] ...');
    expect(isAlreadyTruncated(result.content)).toBe(true);
  });

  it('keeps a caller-requested JSON preview budget instead of a 2k sample', async () => {
    // A valid-JSON body used to collapse to the ~2k structured sample whatever
    // previewChars asked for, so web_fetch lost ~98k of the content it handed
    // to the side query and shell lost the 4k preview it budgets for.
    // 正しい JSON の本文は、previewChars が何を求めていても約 2k の構造化サンプルに縮められていた。そのため
    // web_fetch はサイドクエリ（要約用の別 LLM 呼び出し）に渡す内容のうち約 98k を失い、shell は予算を割いた 4k のプレビューを失っていた。
    const content = JSON.stringify(
      {
        rows: Array.from({ length: 200 }, (_, index) => ({
          index,
          label: 'x'.repeat(1000),
        })),
      },
      null,
      2,
    );

    const result = await truncateAndSaveToFile(
      content,
      'json-budget',
      '/tmp',
      THRESHOLD,
      TRUNCATE_LINES,
      'both',
      38_000,
    );

    expect(result.content).not.toContain('Structured sample');
    expect(result.content).toContain('beginning and end');
    expect(truncatedPartOf(result.content).length).toBeGreaterThan(35_000);
    expect(truncatedPartOf(result.content).length).toBeLessThan(39_500);
  });

  it('marks values a JSON round-trip cannot show faithfully', async () => {
    // The preview is a JSON.parse -> JSON.stringify round trip: it renders a
    // 20-digit id as a different integer, a non-finite number as null, and
    // drops keys past the eighth. Nothing in the envelope used to say so, so
    // a shown value read as the payload's value.
    // Hand-written so the wire genuinely carries the full-precision values:
    // JSON.stringify would have already turned 1e400 into null before the
    // preview ever saw it.
    // プレビューは JSON.parse -> JSON.stringify の往復で作られる: 20 桁の ID は別の整数として表示され、非有限数
    // （1e400 など）は null になり、9 個目以降のキーは落とされる。以前はエンベロープ（包みの文言）のどこにもそれが
    // 書かれていなかったので、表示された値がペイロード本来の値だと読まれてしまった。
    // 手書きにしているのは、送られるデータに本当に全精度の値を載せるため: JSON.stringify を使うと、
    // プレビューが見る前に 1e400 が null に変わってしまう。
    const content =
      '{"ids":[12345678901234567890],"total":1e400,' +
      Array.from({ length: 18 }, (_, index) => `"k${index}":${index}`).join(
        ',',
      ) +
      // Only a payload past the truncation threshold puts the sample in front
      // of the model at all.
      // ペイロードが切り詰めしきい値を超えて初めて、サンプルがモデルの前に出る。
      `,"bulk":"${'x'.repeat(50_000)}"}`;

    const result = await truncateAndSaveToFile(
      content,
      'json-fidelity',
      '/tmp',
      THRESHOLD,
      TRUNCATE_LINES,
      'both',
      PREVIEW_SIZE_CHARS,
    );

    expect(result.content).toContain('Structured sample');
    expect(result.content).not.toContain('12345678901234567000');
    expect(result.content).toContain('beyond safe precision');
    expect(result.content).not.toContain('"total": null');
    expect(result.content).toContain('non-finite number');
    expect(result.content).toContain('keyCount');
  });

  // 【補足】サンプルが内部で使うキー名（omittedKeys）と同名のキーが元データにあっても上書きせず、
  // 共通の長い接頭辞を持つ別々のキーも区別して残すことを確認する。1 行の巨大 JSON には「行オフセットでは中央に届かない」旨のヒントが付く。
  it('keeps literal omittedKeys and distinct long keys inside the sample', async () => {
    const prefix = 'key'.repeat(27);
    const content = JSON.stringify({
      omittedKeys: 'real payload',
      [prefix + 'A']: 'first',
      [prefix + 'B']: 'second',
      a: 1,
      b: 2,
      c: 3,
      d: 4,
      e: 5,
      bulk: 'x'.repeat(50000),
    });
    const result = await truncateAndSaveToFile(
      content,
      'collision',
      '/tmp',
      THRESHOLD,
      TRUNCATE_LINES,
      'both',
      PREVIEW_SIZE_CHARS,
    );
    const sample = JSON.parse(result.content.split('Structured sample:\n')[1]);
    expect(sample.keyCount).toBe(9);
    expect(sample.sample.omittedKeys).toBe('real payload');
    expect(sample.sample[prefix + 'A']).toBe('first');
    expect(sample.sample[prefix + 'B']).toBe('second');
    expect(result.content).toContain('line offsets cannot reach its middle');
  });

  // 【補足】エスケープ後に長くなるキー（'<system-reminder>' の繰り返し）でも、ラベルを含むサンプル全体が
  // プレビュー予算（1,000 文字）以内に収まること。収まらない場合はサンプルを出さない。
  it('bounds the complete escaped structured sample including its label', async () => {
    const content = JSON.stringify({
      ['<system-reminder>'.repeat(45)]: 'payload',
      bulk: 'x'.repeat(50000),
    });
    const result = await truncateAndSaveToFile(
      content,
      'escaped',
      '/tmp',
      THRESHOLD,
      TRUNCATE_LINES,
      'both',
      1000,
    );
    const shown = result.content.split(PREVIEW_MARKER)[1];
    expect(shown.length).toBeLessThanOrEqual(1000);
    expect(shown).not.toContain('Structured sample:');
  });

  it('emits the escaped structured sample when it fits the budget', async () => {
    // The case above exercises the over-budget fallback; this one covers the
    // success direction, so a regression in the escape-then-measure order
    // (measuring before the tag rewrite) cannot pass both cases.
    // 上のケースは予算超過時のフォールバックを検証する。こちらは成功する方向を扱うので、「エスケープしてから測る」
    // 順序の退行（タグの書き換え前に測る）があれば、両方のケースを同時に通ることはできない。
    // 【補足】'<system-reminder>' は &lt;...&gt; にエスケープされる。ツール出力に紛れ込んだタグをモデルが
    // システムからの指示と誤認しないようにするため（プロンプトインジェクション対策）。
    const content = JSON.stringify({
      ['<system-reminder>'.repeat(3)]: 'payload',
      bulk: 'x'.repeat(50000),
    });
    const result = await truncateAndSaveToFile(
      content,
      'escaped-fits',
      '/tmp',
      THRESHOLD,
      TRUNCATE_LINES,
      'both',
      1000,
    );
    const shown = result.content.split(PREVIEW_MARKER)[1];
    expect(shown).toContain('Structured sample:');
    expect(shown).toContain('&lt;system-reminder&gt;');
    expect(shown.length).toBeLessThanOrEqual(1000);
  });

  // 【補足】切り詰めメッセージには、全文の保存先と、read_file のオフセット/行数指定で続きを読む方法が書かれることを確認する。
  // これによりモデルは必要に応じて全文を自分で読みに行ける。
  it('should include helpful instructions in truncated message', async () => {
    const result = await save('a'.repeat(2_000_000));

    expect(result.content).toContain(TRUNCATED_HEADER);
    expect(result.content).toContain('The full output has been saved to:');
    expect(result.content).toContain(
      'Page in with read_file using the absolute file_path above, offset (zero-based line) and limit (line count)',
    );
    expect(result.content).toContain(
      'The truncated output below shows the beginning and end of the content',
    );
  });

  // 【補足】ファイル名に '../' を含めても basename だけが使われ、指定ディレクトリの外に書き込まれない（パストラバーサル対策）。
  it('should sanitize fileName to prevent path traversal', async () => {
    const content = 'a'.repeat(200_000);

    await save(content, '../../../../../etc/passwd', '/tmp/safe_dir');

    const expectedPath = path.join('/tmp/safe_dir', 'passwd.output');
    expect(mockWriteFile).toHaveBeenCalledWith(expectedPath, content, {
      mode: 0o600,
    });
  });

  // 【補足】keep オプション（残す方向）: 'head' は先頭だけ、'tail' は末尾だけ、'both'（既定）は両端を残す。
  // 例えばシェルのログは末尾にエラーが出やすいので tail を使う、といった使い分けがある【推測】。
  describe('keep direction', () => {
    // 2000 lines, line-limit (1000) is the binding constraint so truncation
    // fires. Unique markers at both ends let us assert which side is kept.
    // 2000 行で、行数上限（1000）が効く制約なので切り詰めが発生する。両端の固有のマーカーで、どちら側が残ったかを確認できる。
    const content = [
      'FIRST_UNIQUE_LINE',
      ...Array(1998).fill('filler'),
      'LAST_UNIQUE_LINE',
    ].join('\n');

    it.each([
      [
        "keep='head' retains only the beginning",
        'head' as const,
        ['FIRST_UNIQUE_LINE'],
        ['LAST_UNIQUE_LINE'],
      ],
      [
        "keep='tail' retains only the end",
        'tail' as const,
        ['LAST_UNIQUE_LINE'],
        ['FIRST_UNIQUE_LINE'],
      ],
      [
        "keep='both' (default) retains both ends",
        undefined,
        ['FIRST_UNIQUE_LINE', 'LAST_UNIQUE_LINE'],
        [],
      ],
    ])('%s', async (_title, keep, kept, dropped) => {
      const result = await save(content, 'f', '/tmp', keep);
      for (const marker of kept) expect(result.content).toContain(marker);
      for (const marker of dropped) {
        expect(result.content).not.toContain(marker);
      }
    });

    it("keep='tail' does not leak a whole line when the per-line tail budget rounds to zero", async () => {
      // Regression: slice(-0) === slice(0) returned the ENTIRE line when the
      // remaining tail budget for the triggering line was <= ellipsis length.
      // The 58-char C line consumes the tiny budget down to 2, so the 60k B
      // line hits sliceLen=0 and (pre-fix) leaked whole into the preview.
      // 回帰テスト: 引き金になった行に対する残りの末尾予算が省略記号の長さ以下のとき、slice(-0) === slice(0) により
      // 行「全体」が返っていた。58 文字の C 行が小さな予算を 2 まで消費するので、60k の B 行は sliceLen=0 になり、
      // （修正前は）丸ごとプレビューに漏れていた。
      const result = await truncateAndSaveToFile(
        'H'.repeat(50_000) + '\n' + 'B'.repeat(60_000) + '\n' + 'C'.repeat(58),
        'f',
        '/tmp',
        100,
        TRUNCATE_LINES,
        'tail',
      );
      expect(result.outputFile).toBeDefined();
      // The bound must hold: the 60k line must NOT appear whole in the preview.
      // 上限は守られなければならない: 60k の行が丸ごとプレビューに現れてはならない。
      expect(result.content.length).toBeLessThan(2_000);
    });
  });

  // 【補足】切り詰めると逆に長くなる場合（説明文の包みのほうが元より長い）は、切り詰めずに元の内容を返すフォールバックのテスト。
  describe('token-aware fallback', () => {
    it('returns original content when truncation would not save space', async () => {
      // Content barely over a tiny threshold: the wrapper (instructions +
      // file pointer) is longer than the original, so truncating wastes
      // effort and loses recoverability for no benefit.
      // 小さなしきい値をわずかに超えるだけの内容: 包み（説明 + ファイルの場所）のほうが元より長いので、
      // 切り詰めは手間の無駄であり、何の得も無く（全文を見られる）回復性を失う。
      const content = 'x'.repeat(60);
      const result = await truncateAndSaveToFile(
        content,
        'f',
        '/tmp',
        50,
        1000,
      );

      expect(result).toEqual({ content });
      expect(result.outputFile).toBeUndefined();
      expect(mockWriteFile).not.toHaveBeenCalled();
    });

    it('still truncates when the wrapped output is genuinely smaller', async () => {
      // Large content: wrapper is far smaller than the original, so the
      // fallback must NOT trigger.
      // 大きな内容: 包みは元よりはるかに小さいので、フォールバックは発動してはならない。
      const content = 'a'.repeat(2_000_000);
      const result = await save(content, 'f');

      expect(result.outputFile).toBeDefined();
      expect(result.content.length).toBeLessThan(content.length);
      expect(mockWriteFile).toHaveBeenCalled();
    });
  });
});

// 【補足】persistAndTruncateToolResult(callId, toolName, content, config): 結果全体をディスクに保存し、
// モデルには保存先とプレビューだけのスタブを返す処理のテスト。
describe('persistAndTruncateToolResult', () => {
  // 【補足】セッションのディスク予算を使い切っている場合は保存せず、「全文を保存した」とも書かず、
  // 構造化サンプルも出さない（嘘の案内をしない）ことを確認する。
  it('does not claim full JSON is saved when the disk budget is exhausted', async () => {
    const content = JSON.stringify({
      rows: Array.from({ length: 1000 }, (_, index) => ({ index })),
    });
    const result = await persistAndTruncateToolResult('json', 'mcp', content, {
      getToolResultBytesWritten: () => Number.MAX_SAFE_INTEGER,
    } as unknown as Config);
    expect(result.outputFile).toBeUndefined();
    expect(result.content).toContain('session disk budget exhausted');
    expect(result.content).not.toContain('Full output saved to:');
    expect(result.content).not.toContain('Structured sample:');
  });

  // 【補足】コンテナなどの実行環境が共有出力ディレクトリ（/shared-output）を持つ場合、通常保存でもフォールバック保存でも
  // そこに保存し、ホスト側の非公開パス（/host-...）をモデルに漏らさないことを確認する。コンテナ内からはホストのパスを読めないため。
  it.each([false, true])(
    'keeps container output in its shared store (fallback=%s)',
    async (fallback) => {
      if (fallback) mockWriteFile.mockRejectedValueOnce(new Error('primary'));
      const config = {
        getExecutionEnvironment: () => ({ outputDirectory: '/shared-output' }),
        getToolResultBytesWritten: () => 0,
        trackToolResultBytes: vi.fn(),
        getTruncateToolOutputThreshold: () => 100,
        getTruncateToolOutputLines: () => 100,
        storage: {
          getToolResultsDir: () => '/host-private',
          getProjectTempDir: () => '/host-fallback',
        },
      } as unknown as Config;
      const result = await persistAndTruncateToolResult(
        'container-output',
        'glob',
        'x'.repeat(10_000),
        config,
      );
      expect(path.dirname(result.outputFile!)).toBe(
        path.normalize('/shared-output'),
      );
      expect(result.content).not.toContain('/host-');
    },
  );

  // 【補足】通常の保存（atomicWriteFile）が失敗したら一時ディレクトリへのフォールバック保存のファイルを返し、
  // セッション予算への計上（trackToolResultBytes）は 1 回だけ行われることを確認する。
  it('returns and accounts for the fallback file after the primary write fails', async () => {
    const trackToolResultBytes = vi.fn();
    vi.mocked(atomicWriteFile).mockRejectedValueOnce(new Error('primary'));
    const config = {
      getToolResultBytesWritten: () => 0,
      trackToolResultBytes,
      getTruncateToolOutputThreshold: () => 100,
      getTruncateToolOutputLines: () => 100,
      storage: {
        getToolResultsDir: () => '/primary',
        getProjectTempDir: () => '/fallback',
      },
    } as unknown as Config;
    const content = 'x'.repeat(10_000);

    const result = await persistAndTruncateToolResult(
      'call-1',
      'shell',
      content,
      config,
    );

    expect(path.dirname(result.outputFile!)).toBe(path.normalize('/fallback'));
    expect(path.basename(result.outputFile!)).toMatch(
      /^shell_[a-f0-9]+\.output$/,
    );
    expect(result.bytesWritten).toBe(Buffer.byteLength(content));
    expect(trackToolResultBytes).toHaveBeenCalledTimes(1);
    expect(trackToolResultBytes).toHaveBeenCalledWith(
      Buffer.byteLength(content),
    );
  });
});

// 【補足】truncateToolOutput(config, toolName, content, limits?, promptId?, callId?) のテスト。
describe('truncateToolOutput', () => {
  it('skips storage for a char-only no-op (no temp dir resolution needed)', async () => {
    // Fast path: a char-only budget (lines:Infinity) with content within the
    // char threshold must return without resolving the temp dir, so a
    // storage-less config (e.g. some MCP tests) doesn't blow up.
    // 高速経路: 文字数のみの予算（lines:Infinity）で内容が文字数のしきい値以内なら、一時ディレクトリを解決せずに
    // 返らなければならない。そうすれば storage を持たない config（例: 一部の MCP テスト）でも落ちない。
    const getProjectTempDir = vi.fn(() => '/tmp');
    const cfg = {
      getTruncateToolOutputThreshold: () => 25_000,
      getTruncateToolOutputLines: () => 1000,
      storage: { getProjectTempDir },
    } as unknown as Config;
    const result = await truncateToolOutput(cfg, 'mcp', 'small output', {
      threshold: 500_000,
      lines: Number.POSITIVE_INFINITY,
    });
    expect(result.content).toBe('small output');
    expect(result.outputFile).toBeUndefined();
    expect(getProjectTempDir).not.toHaveBeenCalled();
  });

  it('uses limits.threshold to override the config threshold', async () => {
    // The config threshold (25k) would NOT truncate this ~1k content, but the
    // per-call limits override forces a small threshold that does.
    // config のしきい値（25k）ではこの約 1k の内容は切り詰められないが、呼び出しごとの limits による上書きで
    // 小さなしきい値を強制すると切り詰められる。
    const content = 'x'.repeat(500) + '\n' + 'y'.repeat(500);
    const result = await truncateToolOutput(tmpConfig, 'shell', content, {
      threshold: 100,
      lines: 1000,
    });
    expect(result.outputFile).toBeDefined();
  });

  // 【補足】テレメトリのイベントに promptId（どのユーザー入力に対する処理か）と callId（どのツール呼び出しか）が
  // 正しく載ることを確認する。mock.calls[0][1] は「1 回目の呼び出しの第 2 引数」。
  it('passes promptId into the telemetry event', async () => {
    const content = 'a'.repeat(200_000);
    await truncateToolOutput(
      tmpConfig,
      'shell',
      content,
      undefined,
      'prompt-123',
    );
    expect(logToolOutputTruncated).toHaveBeenCalled();
    const event = vi.mocked(logToolOutputTruncated).mock.calls[0][1];
    expect(event.prompt_id).toBe('prompt-123');
  });

  it('carries the call id on a per-layer size event', async () => {
    await truncateToolOutput(
      tmpConfig,
      'shell',
      'a'.repeat(200_000),
      { threshold: 100 },
      'prompt-123',
      'call-456',
    );
    const event = vi.mocked(logToolResultSize).mock.calls[0][1];
    expect(event.call_id).toBe('call-456');
  });
});

// 【補足】truncateLlmContent(): 文字列または Part[] を受け取る、スケジューラー向けの入口のテスト。
// image() は画像（inlineData: base64 データ）の Part を作るヘルパー。
describe('truncateLlmContent', () => {
  const run = (content: string | Part[], toolName = 'shell') =>
    truncateLlmContent(tmpConfig, toolName, content);
  const image = (): Part => ({
    inlineData: { mimeType: 'image/png', data: 'BASE64DATA' },
  });
  const hasImage = (parts: Part[]) =>
    parts.some((p) => p.inlineData?.data === 'BASE64DATA');

  it('truncates a large string and returns an outputFile', async () => {
    const result = await run('a'.repeat(200_000));
    expect(typeof result.content).toBe('string');
    expect(result.outputFile).toBeDefined();
    expect(result.content as string).toContain(TRUNCATED_HEADER);
  });

  // 【補足】空白だけの出力は「(ツール名 completed with no output)」に置き換える。空の結果だとモデルが混乱しやすいため。
  it('replaces empty output with a no-output marker', async () => {
    const result = await run('   ');
    expect(result.content).toBe('(shell completed with no output)');
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  // 【補足】冪等性（idempotent: 何度適用しても同じ結果）: 既に切り詰め済みの内容は二重に切り詰めない。
  it('is idempotent when content is already truncated', async () => {
    const already = `${TRUNCATED_HEADER}\nThe full output...`;
    const result = await run(already);
    expect(result.content).toBe(already);
    expect(result.outputFile).toBeUndefined();
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('truncates text parts but preserves media parts in Part[]', async () => {
    const result = await run([{ text: 'a'.repeat(200_000) }, image()]);

    expect(Array.isArray(result.content)).toBe(true);
    const parts = result.content as Part[];
    // Media part is preserved verbatim.
    // メディアの Part はそのまま保持される。
    expect(hasImage(parts)).toBe(true);
    // Text part is truncated.
    // テキストの Part は切り詰められる。
    const textPart = parts.find((p) => p.text !== undefined);
    expect(textPart?.text).toContain(TRUNCATED_HEADER);
    expect(result.outputFile).toBeDefined();
  });

  // 【補足】予算内の Part[] は構造（テキスト + 画像の順序）を含めて一切変更しない。
  it('leaves small Part[] text untouched', async () => {
    const content: Part[] = [{ text: 'small output' }, image()];
    const result = await run(content);
    expect(result.outputFile).toBeUndefined();
    expect(result.content).toEqual(content);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('bounds Part[] text even when the disk write fails', async () => {
    // On a disk-write failure the Part[] path must still return a bounded
    // preview (matching the string path) rather than leaking the original
    // oversized content back into history.
    // ディスク書き込みが失敗しても、Part[] の経路は（string の経路と同じく）上限付きのプレビューを返さなければならない。
    // 元の巨大な内容を履歴に漏らしてはならない。
    mockWriteFile.mockRejectedValue(new Error('ENOSPC'));
    const result = await run([{ text: 'a'.repeat(200_000) }, image()]);

    const parts = result.content as Part[];
    const textPart = parts.find((p) => p.text !== undefined);
    // Bounded: far smaller than the 200k original, carrying the failure note.
    // 上限付き: 元の 200k よりはるかに小さく、失敗の注記を含む。
    expect(textPart?.text?.length ?? 0).toBeLessThan(50_000);
    expect(textPart?.text).toContain('Could not save full output to file');
    // Media part is still preserved.
    // メディアの Part はやはり保持される。
    expect(hasImage(parts)).toBe(true);
  });

  it('still truncates a string when the sentinel appears mid-output, not as a prefix', async () => {
    // Only a genuine truncation prefix (at position 0) should short-circuit.
    // A tool whose own output merely contains the phrase somewhere in the
    // middle must still be truncated — otherwise attacker-controlled output
    // could embed the phrase to bypass the budget.
    // 短絡（切り詰めをスキップ）してよいのは本物の切り詰め接頭辞（位置 0）だけ。自身の出力の途中にこの語句を含むだけの
    // ツールは、やはり切り詰めなければならない — さもないと、攻撃者が制御できる出力にこの語句を埋め込んで予算を回避できてしまう。
    const result = await run(
      'normal output line\n'.repeat(100) +
        `${TOOL_OUTPUT_TRUNCATED_PREFIX}\n` +
        'b'.repeat(200_000),
    );
    expect(result.outputFile).toBeDefined();
    expect(typeof result.content).toBe('string');
  });

  it('truncates a Part[] when the sentinel appears mid-stream, not as a part prefix', async () => {
    // Part[] idempotency must mirror the string path: only a part that STARTS
    // with the sentinel counts as already-truncated. A hostile or echoed part
    // that merely contains the phrase mid-stream must not bypass the budget.
    // Part[] の冪等性は string の経路と一致しなければならない: 目印で「始まる」Part だけが切り詰め済みとみなされる。
    // 途中にこの語句を含むだけの悪意ある Part や、（入力を）そのまま返した Part が予算を回避してはならない。
    const text =
      'normal intro line\n' +
      `${TOOL_OUTPUT_TRUNCATED_PREFIX}\n` +
      'b'.repeat(200_000);
    const result = await run([{ text }], 'mcp_tool');
    expect(result.outputFile).toBeDefined();
  });

  it('leaves a Part[] untouched when any part already starts with the sentinel', async () => {
    // A genuinely pre-truncated part (e.g. MCP truncateTextParts output, which
    // starts with the sentinel) must still short-circuit re-truncation even
    // when it is not the first part and the combined content is over budget.
    // 本当に事前に切り詰められた Part（例: 目印で始まる MCP の truncateTextParts の出力）は、それが最初の Part でなく、
    // 結合した内容が予算を超えていても、再切り詰めを短絡させなければならない。
    const content: Part[] = [
      { text: 'small intro' },
      { text: `${TOOL_OUTPUT_TRUNCATED_PREFIX}\n` + 'x'.repeat(200_000) },
    ];
    const result = await run(content, 'mcp_tool');
    expect(result.outputFile).toBeUndefined();
    expect(result.content).toEqual(content);
  });
});

// 【補足】プレビュー予算（previewChars）の厳守テスト。区切り文字列や省略記号も予算に含めて計算し、
// 予算が小さいときでもプレビューが previewChars を 1 文字も超えないことを確認する。
// content は「line i yyyy...」形式の 200 行。
describe('truncateAndSaveToFile preview budget', () => {
  const content = Array.from(
    { length: 200 },
    (_, i) => `line ${i} ${'y'.repeat(40)}`,
  ).join('\n');

  /** The preview (text after the marker) at threshold 100 / 20 lines. （しきい値 100 / 20 行のときのプレビュー（マーカーより後のテキスト）。） */
  const previewFor = async (
    fileName: string,
    keep: 'both' | 'head' | 'tail',
    previewChars: number,
  ) => {
    const wrapped = (
      await truncateAndSaveToFile(
        content,
        fileName,
        '/tmp',
        100,
        20,
        keep,
        previewChars,
      )
    ).content;
    return wrapped.slice(
      wrapped.indexOf(PREVIEW_MARKER) + PREVIEW_MARKER.length,
    );
  };

  // The separator is 39 characters and the ellipsis 3, and both were emitted
  // without being charged to the budget, so a small previewChars came back
  // over it: 0 produced 39 characters, 10 produced 42, 40 produced 47.
  // 区切りは 39 文字、省略記号は 3 文字で、どちらも予算に計上されずに出力されていたため、小さな previewChars では
  // 予算を超えて返っていた: 0 なら 39 文字、10 なら 42 文字、40 なら 47 文字になっていた。
  it.each([
    ['both' as const, 0],
    ['both' as const, 10],
    ['both' as const, 40],
    ['both' as const, 47],
    ['head' as const, 40],
    ['tail' as const, 40],
  ])(
    'keeps the %s preview within previewChars=%d',
    async (keep, previewChars) => {
      expect(
        (await previewFor('budget', keep, previewChars)).length,
      ).toBeLessThanOrEqual(previewChars);
    },
  );

  // 【補足】0〜120 のすべての previewChars と 3 方向の組み合わせを総当たりで確認する（境界値の取りこぼし防止）。
  it('stays within budget for every previewChars from 0 to 120', async () => {
    for (const keep of ['both', 'head', 'tail'] as const) {
      for (let previewChars = 0; previewChars <= 120; previewChars++) {
        expect(
          (await previewFor('sweep', keep, previewChars)).length,
        ).toBeLessThanOrEqual(previewChars);
      }
    }
  });

  // Guards against over-correcting: where the budget has room, the separator
  // and real content must both survive. The two `toContain` assertions are the
  // guard proper and hold before and after; the length assertion alongside
  // them does not, since `keep: 'head'` overran even at 200.
  // 直しすぎの防止: 予算に余裕がある場合は、区切りと実際の内容の両方が残らなければならない。2 つの `toContain`
  // アサーションがこの防止策の本体で、修正の前後どちらでも成り立つ。並んでいる長さのアサーションはそうではない
  // （`keep: 'head'` は 200 でも超過していたため）。
  it.each([
    ['both' as const, 200],
    ['head' as const, 200],
    ['tail' as const, 200],
  ])(
    'still marks the cut for %s at previewChars=%d',
    async (keep, previewChars) => {
      const preview = await previewFor('roomy', keep, previewChars);

      expect(preview.length).toBeLessThanOrEqual(previewChars);
      expect(preview).toContain('[CONTENT TRUNCATED]');
      expect(preview).toContain('line ');
    },
  );
});

// 【補足】出力を生成するツール側（producer）が全文を退避（spill）するときのセッションディスク予算（MAX_SESSION_BYTES）の管理。
describe('producer spill budget', () => {
  // 【補足】次の 3 点を確認する:
  //   1. 予算は文字数ではなく UTF-8 のバイト数で数える（'你' は 3 バイトなので 20,000 文字 = 60,000 バイト）
  //   2. 残り 80,000 バイトで 2 件を並行（Promise.all）に保存しても、予約が同期的に行われるので保存されるのは 1 件だけ
  //   3. 書き込みに失敗したら予約したバイト数を巻き戻す（used が 0 に戻る）
  it('reserves UTF-8 bytes across parallel spills and rolls back failed writes', async () => {
    let used = MAX_SESSION_BYTES - 80000;
    const cfg = {
      ...tmpConfig,
      getTruncateToolOutputThreshold: () => 10000,
      getToolResultBytesWritten: () => used,
      trackToolResultBytes: (bytes: number) => {
        used += bytes;
      },
    } as Config;
    const content = '你'.repeat(20000);
    const results = await Promise.all([
      truncateToolOutput(cfg, 'web_fetch', content),
      truncateToolOutput(cfg, 'web_fetch', content),
    ]);
    expect(results.filter((result) => result.outputFile)).toHaveLength(1);
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
    expect(used).toBe(MAX_SESSION_BYTES - 20000);
    used = 0;
    mockWriteFile.mockRejectedValueOnce(new Error('disk write failed'));
    const failed = await truncateToolOutput(cfg, 'web_fetch', content);
    expect(failed.outputFile).toBeUndefined();
    expect(used).toBe(0);
    const event = vi.mocked(logToolResultSize).mock.calls.at(-1)?.[1];
    expect(event?.layer).toBe('per_tool');
    expect(event?.injected_content_length).toBeLessThan(
      event!.raw_content_length!,
    );
    expect(vi.mocked(logToolResultPersisted)).not.toHaveBeenCalled();
  });

  // 【補足】ディスク予算切れで保存をスキップした場合も、先頭に切り詰めの目印を付け（他のガードが startsWith で認識できる）、
  // 2 回目の切り詰め処理ではそのまま通る（冪等）ことを確認する。
  it('keeps a disk-budget skip sentinel-led and idempotent', async () => {
    const cfg = {
      ...tmpConfig,
      getTruncateToolOutputThreshold: () => 2000,
      getToolResultBytesWritten: () => MAX_SESSION_BYTES,
      trackToolResultBytes: vi.fn(),
    } as unknown as Config;
    const content = 'x'.repeat(60_000);

    const skipped = await truncateToolOutput(cfg, 'shell', content, {
      previewChars: 20_000,
    });

    // The bound must be recognizable by the guards that test `startsWith`,
    // and it must not claim a file it never wrote.
    // 上限付きであることは `startsWith` で判定するガードに認識できなければならず、書いていないファイルを書いたと主張してもいけない。
    expect(skipped.outputFile).toBeUndefined();
    expect(skipped.content.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)).toBe(true);
    expect(skipped.content).toContain('disk budget exhausted');
    expect(skipped.content).not.toContain('The full output has been saved to');
    expect(vi.mocked(logToolResultPersisted)).not.toHaveBeenCalled();

    // A second pass must leave the already-bounded body untouched instead of
    // re-enveloping it under the next budget.
    // 2 回目のパスは、既に上限付きの本文を次の予算で包み直すのではなく、手を付けずに残さなければならない。
    const second = await truncateLlmContent(cfg, 'shell', skipped.content);
    expect(second.content).toBe(skipped.content);
  });
});

// 【補足】「保存した」というテレメトリイベント（logToolResultPersisted）は、予算切れでスキップした場合には出さず、
// 実際に保存できた場合だけ promptId とバイト数付きで出すことを確認する。
it('does not emit persisted events for skips and correlates an actual saved file', async () => {
  const cfg = {
    ...tmpConfig,
    getToolResultBytesWritten: () => MAX_SESSION_BYTES,
    trackToolResultBytes: vi.fn(),
    storage: {
      getToolResultsDir: () => '/tmp',
      getProjectTempDir: () => '/tmp',
    },
  } as unknown as Config;
  await persistAndTruncateToolResult(
    'skip',
    'shell',
    'x'.repeat(60000),
    cfg,
    'p',
  );
  expect(logToolResultPersisted).not.toHaveBeenCalled();
  const writable = { ...cfg, getToolResultBytesWritten: () => 0 } as Config;
  vi.mocked(atomicWriteFile).mockResolvedValueOnce(undefined);
  await persistAndTruncateToolResult(
    'save',
    'shell',
    'x'.repeat(60000),
    writable,
    'p',
  );
  expect(logToolResultPersisted).toHaveBeenCalledWith(
    writable,
    expect.objectContaining({ prompt_id: 'p', bytes_written: 60000 }),
  );
});

// 【補足】isPersistedOutputStub(): 内容が「全文をファイルに保存済みで、そのパスを示すスタブ」かを判定する。
// packages/core/src/services/microcompaction/microcompact.ts が、古いツール結果を消すかどうかの判断に使う
// （全文の保存先が分かるスタブなら、モデルは後で読み直せる）。保存に失敗したエンベロープはパスを持たないので false。
describe('isPersistedOutputStub', () => {
  it('recognizes both spill shapes and rejects envelopes without a path', () => {
    const stub = `<persisted-output>
Output too large (12 KB). Full output saved to: /tmp/tool-results/a.txt
</persisted-output>`;
    const saved = `${TOOL_OUTPUT_TRUNCATED_PREFIX}.
The full output has been saved to: /tmp/tool-results/b.output
Total characters: 300000; total lines: 5000.`;
    const unsaved = `${TOOL_OUTPUT_TRUNCATED_PREFIX}.
[Note: Full output could not be saved: session disk budget exhausted]
Total characters: 300000; total lines: 5000.`;
    const writeFailed = `${TOOL_OUTPUT_TRUNCATED_PREFIX}.
[Note: Could not save full output to file]
Total characters: 300000; total lines: 5000.`;
    // The phrase inside the preview is not the header; a body that merely
    // quotes it stays clearable.
    // プレビュー内にある語句はヘッダーではない。それを引用しているだけの本文は（スタブとはみなさず）消去可能なままにする。
    const quoted = `${TOOL_OUTPUT_TRUNCATED_PREFIX}.
The truncated output below shows the beginning and end of the content.
The full output has been saved to: not a header, just text`;

    expect(isPersistedOutputStub(stub)).toBe(true);
    expect(isPersistedOutputStub(saved)).toBe(true);
    expect(isPersistedOutputStub(unsaved)).toBe(false);
    expect(isPersistedOutputStub(writeFailed)).toBe(false);
    expect(isPersistedOutputStub(quoted)).toBe(false);
    expect(isPersistedOutputStub('ordinary tool output')).toBe(false);
  });

  // 【補足】ツール応答の最終処理（finalizer）が出す「Persisted tool-output artifact(s):」形式と、
  // web_fetch が出す「Full extracted text saved to:」形式のヘッダーも認識する。ヘッダー位置以外での同じ文言は認識しない。
  it('recognizes the finalizer and web_fetch saved-path headers', () => {
    const singular =
      'Tool output truncated. Persisted tool-output artifact: /tmp/tool-results/one.txt\n\npreview';
    const plural =
      'Tool output truncated. Persisted tool-output artifacts:\n- /tmp/tool-results/one.txt\n- /tmp/tool-results/two.txt\n\npreview';
    const webFetch =
      'URL: https://example.com\nStatus: 200 OK | Content-Type: text/plain | Size: 100,000 bytes\nFull extracted text saved to: /tmp/tool-results/web-fetch.txt\n\nsummary';
    const quotedAfterHeader =
      'URL: https://example.com\nStatus: 200 OK | Content-Type: text/plain | Size: 100 bytes\n\nFull extracted text saved to: quoted, not a producer note';

    expect(isPersistedOutputStub(singular)).toBe(true);
    expect(isPersistedOutputStub(plural)).toBe(true);
    expect(isPersistedOutputStub(webFetch)).toBe(true);
    expect(isPersistedOutputStub('Tool output truncated.\n\npreview')).toBe(
      false,
    );
    expect(isPersistedOutputStub(quotedAfterHeader)).toBe(false);
  });

  // The predicate is positional: the saved-path header must be line 2 of the
  // envelope. Hand-built bodies above cannot catch a producer that stops
  // emitting it there, so assert against what the producers actually write.
  // この判定は位置に依存する: 保存先パスのヘッダーはエンベロープの 2 行目でなければならない。上の手作りの本文では、
  // 生成側がそこにヘッダーを出さなくなったことを検出できないので、生成側が実際に書く内容に対して確認する。
  it('classifies the output the real producers emit', async () => {
    const saved = await truncateAndSaveToFile(
      'the saved spill\n'.repeat(20000),
      'shell',
      '/tmp/tool-results',
      2000,
      20,
    );
    expect(saved.outputFile).toBeDefined();
    expect(isPersistedOutputStub(saved.content)).toBe(true);

    const unsaved = await persistAndTruncateToolResult(
      'json',
      'mcp',
      JSON.stringify({
        rows: Array.from({ length: 1000 }, (_, index) => ({ index })),
      }),
      {
        getToolResultBytesWritten: () => MAX_SESSION_BYTES,
        trackToolResultBytes: vi.fn(),
      } as unknown as Config,
    );
    expect(unsaved.content).toContain('session disk budget exhausted');
    expect(isPersistedOutputStub(unsaved.content)).toBe(false);
  });

  // The `<persisted-output>` tag branch of `buildStub` is only reached via a
  // *successful* persist with an absolute tool-results dir; the note-form
  // stubs above (budget exhausted, invalid callId) never carry the tag. Pin
  // the shape the real producer emits so a moved or rewrapped tag turns red.
  // `buildStub` の `<persisted-output>` タグの分岐に到達するのは、絶対パスの tool-results ディレクトリへの保存が
  // 「成功」した場合だけである。上のメモ形式のスタブ（予算切れ、不正な callId）はこのタグを持たない。
  // 本物の生成側が出す形を固定し、タグが移動したり包み直されたりしたらテストが失敗するようにする。
  it('classifies a real persisted-output stub from the producer', async () => {
    const saved = await persistAndTruncateToolResult(
      'call-1',
      'shell',
      'x'.repeat(60_000),
      {
        getToolResultBytesWritten: () => 0,
        trackToolResultBytes: vi.fn(),
        storage: {
          getToolResultsDir: () => path.resolve('/tmp/tool-results'),
          getProjectTempDir: () => path.resolve('/tmp'),
        },
      } as unknown as Config,
    );
    expect(saved.content.startsWith('<persisted-output>')).toBe(true);
    expect(isPersistedOutputStub(saved.content)).toBe(true);
  });
});
