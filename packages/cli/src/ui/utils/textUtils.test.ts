/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type {
  ToolCallConfirmationDetails,
  ToolEditConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import {
  TEXT_CACHE_MAX_ENTRIES,
  __getTextUtilsCacheSizes,
  clearStringWidthCache,
  clipToWidth,
  escapeAnsiCtrlCodes,
  getCachedStringWidth,
  sanitizeFilenameForDisplay,
  sanitizeMultilineForDisplay,
  sanitizeSensitiveText,
  sanitizeTerminalLine,
  sliceTextByVisualHeight,
  toCodePoints,
  truncateToWidth,
} from './textUtils.js';

// 【補足】このファイルの役割: ./textUtils.ts のテキスト処理ユーティリティ群のテスト。
// - sliceTextByVisualHeight: 折り返しを考慮した「見た目の行数」で長いテキストを切り詰める（ツール出力表示など）。
// - escapeAnsiCtrlCodes / sanitize*: ツール確認ダイアログやファイル名に混入した ANSI エスケープや制御文字を
//   無害な可視表現に置き換える。悪意あるコマンドやファイル名が端末表示を偽装する攻撃（端末インジェクション）対策。
// - sanitizeSensitiveText: API キーやパスワードを ***REDACTED*** に置き換える（ログ・テレメトリ向け）。
// - truncateToWidth / clipToWidth: 表示幅（全角=2 セル）で文字列を切り詰める。
// - getCachedStringWidth / toCodePoints: 幅計算・コードポイント分割のキャッシュ。上限付きでメモリ肥大を防ぐ。

describe('textUtils', () => {
  // 【補足】引数は (text, maxHeight, width, options)。options.overflowDirection が 'top' なら
  // 上側を隠して末尾を残し（ストリーミング出力の最新部分を見せる用途）、'bottom' なら先頭を残す。
  // 戻り値の hiddenLinesCount は隠した「見た目の行数」で、UI の「... N 行省略」表示に使われる。
  describe('sliceTextByVisualHeight', () => {
    it('returns the original text when maxHeight is undefined', () => {
      const sliced = sliceTextByVisualHeight('a\nb\nc', undefined, 10);
      expect(sliced).toEqual({ text: 'a\nb\nc', hiddenLinesCount: 0 });
    });

    // 【補足】幅 4 で 16 文字は 4 行に折り返される。maxHeight=3 から reservedRows=1 を引いた 2 行だけ残し、
    // 末尾の 'ijkl','mnop' を表示、上の 2 行を隠す。
    it('keeps the tail when overflowing from the top (default)', () => {
      const sliced = sliceTextByVisualHeight('abcdefghijklmnop', 3, 4, {
        minHeight: 2,
        reservedRows: 1,
        overflowDirection: 'top',
      });

      expect(sliced).toEqual({
        text: 'ijkl\nmnop',
        hiddenLinesCount: 2,
      });
    });

    it('keeps the head when overflowing from the bottom', () => {
      const sliced = sliceTextByVisualHeight('a\nb\nc\nd', 3, 80, {
        overflowDirection: 'bottom',
      });

      expect(sliced).toEqual({
        text: 'a\nb\nc',
        hiddenLinesCount: 1,
      });
    });

    // 【補足】論理行数は 3 でも、幅 4 では 'bbbbbbbb' が 2 行に折り返る（ソフトラップ）ので見た目は 4 行になり、切り詰めが発生する。
    it('counts soft wraps in narrow widths as visual rows', () => {
      const sliced = sliceTextByVisualHeight('aaaa\nbbbbbbbb\ncc', 3, 4, {
        overflowDirection: 'bottom',
      });

      expect(sliced.hiddenLinesCount).toBeGreaterThan(0);
      expect(sliced.text.split('\n').length).toBeLessThanOrEqual(3);
    });

    it('subtracts reservedRows before deciding whether to truncate', () => {
      // With reservedRows=1 and maxHeight=3 the visible content budget is 2.
      // A 3-line input must therefore truncate to 2 rows (not return
      // unchanged just because it fits inside the unreserved 3-row budget).
      // reservedRows=1・maxHeight=3 なら、内容に使える行数は 2。
      // したがって 3 行の入力は 2 行に切り詰められなければならない
      // （予約分を引く前の 3 行枠に収まるからといって、そのまま返してはいけない）。
      const sliced = sliceTextByVisualHeight('a\nb\nc', 3, 80, {
        reservedRows: 1,
        overflowDirection: 'bottom',
      });

      expect(sliced).toEqual({ text: 'a\nb', hiddenLinesCount: 1 });
    });
  });

  // 【補足】escapeAnsiCtrlCodes は文字列だけでなくオブジェクト（ツール確認詳細など）を再帰的に走査し、
  // 文字列中の ESC（\u001b）を可視の '\\u001b' に置き換える。ユーザーに承認を求めるコマンドが
  // 色付けやカーソル移動で偽装され、実際と違う内容を承認してしまう事故を防ぐ。
  describe('escapeAnsiCtrlCodes', () => {
    describe('escapeAnsiCtrlCodes string case study', () => {
      it('should replace ANSI escape codes with a visible representation', () => {
        const text = '\u001b[31mHello\u001b[0m';
        const expected = '\\u001b[31mHello\\u001b[0m';
        expect(escapeAnsiCtrlCodes(text)).toBe(expected);

        const text2 = "sh -e 'good && bad# \u001b[9D\u001b[K && good";
        const expected2 = "sh -e 'good && bad# \\u001b[9D\\u001b[K && good";
        expect(escapeAnsiCtrlCodes(text2)).toBe(expected2);
      });

      it('should not change a string with no ANSI codes', () => {
        const text = 'Hello, world!';
        expect(escapeAnsiCtrlCodes(text)).toBe(text);
      });

      it('should handle an empty string', () => {
        expect(escapeAnsiCtrlCodes('')).toBe('');
      });

      // 【補足】画像データ（base64 等のバイナリ相当）は書き換えると壊れるので対象外にし、キャプション文字列だけ処理することを確認。
      it('preserves inline image data while sanitizing surrounding text', () => {
        const imageData = 'payload\u001bwith-control-code';
        const sanitized = escapeAnsiCtrlCodes({
          text: '\u001b[31mcaption\u001b[0m',
          images: [{ data: imageData, mimeType: 'image/png' }],
        });

        expect(sanitized.text).toBe('\\u001b[31mcaption\\u001b[0m');
        expect(sanitized.images[0].data).toBe(imageData);
      });

      // 【補足】ツール実行前の確認ダイアログ詳細（exec/edit/mcp/info の各型）の全文字列フィールドが処理されることを確認。
      // ToolCallConfirmationDetails は type で判別するユニオン型（discriminated union）なので、
      // `if (sanitized.type === 'exec')` で型を絞り込んでから型固有のフィールドを検証している。
      describe('toolConfirmationDetails case study', () => {
        it('should sanitize command and rootCommand for exec type', () => {
          const details: ToolCallConfirmationDetails = {
            title: '\u001b[34mfake-title\u001b[0m',
            type: 'exec',
            command: '\u001b[31mmls -l\u001b[0m',
            rootCommand: '\u001b[32msudo apt-get update\u001b[0m',
            onConfirm: async () => {},
          };

          const sanitized = escapeAnsiCtrlCodes(details);

          if (sanitized.type === 'exec') {
            expect(sanitized.title).toBe('\\u001b[34mfake-title\\u001b[0m');
            expect(sanitized.command).toBe('\\u001b[31mmls -l\\u001b[0m');
            expect(sanitized.rootCommand).toBe(
              '\\u001b[32msudo apt-get update\\u001b[0m',
            );
          }
        });

        it('should sanitize properties for edit type', () => {
          const details: ToolCallConfirmationDetails = {
            type: 'edit',
            title: '\u001b[34mEdit File\u001b[0m',
            fileName: '\u001b[31mfile.txt\u001b[0m',
            filePath: '/path/to/\u001b[32mfile.txt\u001b[0m',
            fileDiff:
              'diff --git a/file.txt b/file.txt\n--- a/\u001b[33mfile.txt\u001b[0m\n+++ b/file.txt',
            onConfirm: async () => {},
          } as unknown as ToolEditConfirmationDetails;

          const sanitized = escapeAnsiCtrlCodes(details);

          if (sanitized.type === 'edit') {
            expect(sanitized.title).toBe('\\u001b[34mEdit File\\u001b[0m');
            expect(sanitized.fileName).toBe('\\u001b[31mfile.txt\\u001b[0m');
            expect(sanitized.filePath).toBe(
              '/path/to/\\u001b[32mfile.txt\\u001b[0m',
            );
            expect(sanitized.fileDiff).toBe(
              'diff --git a/file.txt b/file.txt\n--- a/\\u001b[33mfile.txt\\u001b[0m\n+++ b/file.txt',
            );
          }
        });

        it('should sanitize properties for mcp type', () => {
          const details: ToolCallConfirmationDetails = {
            type: 'mcp',
            title: '\u001b[34mCloud Run\u001b[0m',
            serverName: '\u001b[31mmy-server\u001b[0m',
            toolName: '\u001b[32mdeploy\u001b[0m',
            toolDisplayName: '\u001b[33mDeploy Service\u001b[0m',
            onConfirm: async () => {},
          };

          const sanitized = escapeAnsiCtrlCodes(details);

          if (sanitized.type === 'mcp') {
            expect(sanitized.title).toBe('\\u001b[34mCloud Run\\u001b[0m');
            expect(sanitized.serverName).toBe('\\u001b[31mmy-server\\u001b[0m');
            expect(sanitized.toolName).toBe('\\u001b[32mdeploy\\u001b[0m');
            expect(sanitized.toolDisplayName).toBe(
              '\\u001b[33mDeploy Service\\u001b[0m',
            );
          }
        });

        it('should sanitize properties for info type', () => {
          const details: ToolCallConfirmationDetails = {
            type: 'info',
            title: '\u001b[34mWeb Search\u001b[0m',
            prompt: '\u001b[31mSearch for cats\u001b[0m',
            urls: ['https://\u001b[32mgoogle.com\u001b[0m'],
            onConfirm: async () => {},
          };

          const sanitized = escapeAnsiCtrlCodes(details);

          if (sanitized.type === 'info') {
            expect(sanitized.title).toBe('\\u001b[34mWeb Search\\u001b[0m');
            expect(sanitized.prompt).toBe(
              '\\u001b[31mSearch for cats\\u001b[0m',
            );
            expect(sanitized.urls?.[0]).toBe(
              'https://\\u001b[32mgoogle.com\\u001b[0m',
            );
          }
        });
      });

      // 【補足】変更不要なら同じ参照（toBe）を返す＝不要なコピーを作らない。React の再描画抑制にも効く。
      it('should not change the object if no sanitization is needed', () => {
        const details: ToolCallConfirmationDetails = {
          type: 'info',
          title: 'Web Search',
          prompt: 'Search for cats',
          urls: ['https://google.com'],
          onConfirm: async () => {},
        };

        const sanitized = escapeAnsiCtrlCodes(details);
        expect(sanitized).toBe(details);
      });

      // 【補足】入れ子のオブジェクト・配列も再帰的に処理し、数値・null・関数はそのまま残すことを確認。
      it('should handle nested objects and arrays', () => {
        const details = {
          a: '\u001b[31mred\u001b[0m',
          b: {
            c: '\u001b[32mgreen\u001b[0m',
            d: ['\u001b[33myellow\u001b[0m', { e: '\u001b[34mblue\u001b[0m' }],
          },
          f: 123,
          g: null,
          h: () => '\u001b[35mpurple\u001b[0m',
        };

        const sanitized = escapeAnsiCtrlCodes(details);

        expect(sanitized.a).toBe('\\u001b[31mred\\u001b[0m');
        if (typeof sanitized.b === 'object' && sanitized.b !== null) {
          const b = sanitized.b as { c: string; d: Array<string | object> };
          expect(b.c).toBe('\\u001b[32mgreen\\u001b[0m');
          expect(b.d[0]).toBe('\\u001b[33myellow\\u001b[0m');
          if (typeof b.d[1] === 'object' && b.d[1] !== null) {
            const e = b.d[1] as { e: string };
            expect(e.e).toBe('\\u001b[34mblue\\u001b[0m');
          }
        }
        expect(sanitized.f).toBe(123);
        expect(sanitized.g).toBe(null);
        expect(sanitized.h()).toBe('\u001b[35mpurple\u001b[0m');
      });
    });
  });

  // 【補足】ファイル名表示用のサニタイズ。改行などの制御文字も \\n や \\uXXXX の可視表記にし、1 行に収める。
  describe('sanitizeFilenameForDisplay', () => {
    it('passes clean filenames through unchanged', () => {
      expect(sanitizeFilenameForDisplay('src/foo.ts')).toBe('src/foo.ts');
      expect(sanitizeFilenameForDisplay('packages/cli/src/index.ts')).toBe(
        'packages/cli/src/index.ts',
      );
      expect(sanitizeFilenameForDisplay('文件.txt')).toBe('文件.txt');
      expect(sanitizeFilenameForDisplay('')).toBe('');
    });

    it('escapes C0 control bytes that bypass escapeAnsiCtrlCodes', () => {
      // Bare \n / \r / NUL / BEL / BS slip past the ANSI regex but would
      // still inject layout breaks or terminal effects in `<Text>`.
      // 単独の \n / \r / NUL / BEL / BS は ANSI 用の正規表現をすり抜けるが、
      // Ink の `<Text>` 内ではレイアウト崩れや端末の副作用（ベル音など）を引き起こしてしまう。
      expect(sanitizeFilenameForDisplay('a\nb')).toBe('a\\nb');
      expect(sanitizeFilenameForDisplay('a\rb')).toBe('a\\rb');
      expect(sanitizeFilenameForDisplay('a\tb')).toBe('a\\tb');
      expect(sanitizeFilenameForDisplay('a\bb')).toBe('a\\bb');
      expect(sanitizeFilenameForDisplay('a\fb')).toBe('a\\fb');
      expect(sanitizeFilenameForDisplay('a\x00b')).toBe('a\\u0000b');
      expect(sanitizeFilenameForDisplay('a\x07b')).toBe('a\\u0007b');
    });

    it('escapes DEL (0x7F) and C1 control bytes (0x80–0x9F)', () => {
      expect(sanitizeFilenameForDisplay('a\x7fb')).toBe('a\\u007fb');
      expect(sanitizeFilenameForDisplay('a\x80b')).toBe('a\\u0080b');
      expect(sanitizeFilenameForDisplay('a\x9fb')).toBe('a\\u009fb');
    });

    it('escapes Unicode bidi embedding/isolate controls', () => {
      // RLO/LRE (U+202A–202E) and LRI/PDI (U+2066–2069) can visually reorder
      // a filename to spoof its extension (e.g. "report‮fdp.exe" reads as
      // "reportexe.pdf").
      // RLO/LRE（U+202A–202E）や LRI/PDI（U+2066–2069）は、ファイル名の表示順を入れ替えて
      // 拡張子を偽装できる（例: "report‮fdp.exe" が "reportexe.pdf" と読める）。
      expect(sanitizeFilenameForDisplay('a\u202eb')).toBe('a\\u202eb');
      expect(sanitizeFilenameForDisplay('a\u202ab')).toBe('a\\u202ab');
      expect(sanitizeFilenameForDisplay('a\u2066b')).toBe('a\\u2066b');
      expect(sanitizeFilenameForDisplay('a\u2069b')).toBe('a\\u2069b');
    });

    it('strips multi-byte ANSI CSI sequences', () => {
      // SGR color/reset and cursor movement should not survive to the
      // terminal — `escapeAnsiCtrlCodes` neutralizes the ESC byte, then
      // the control-char pass cleans up any leftover bare C0/C1 bytes.
      // SGR（色・リセット）やカーソル移動を端末まで到達させてはならない。
      // `escapeAnsiCtrlCodes` が ESC バイトを無害化し、続く制御文字の処理で残った C0/C1 バイトを掃除する。
      const ansi = '\x1b[31mred\x1b[0m';
      const out = sanitizeFilenameForDisplay(ansi);
      expect(out.includes('\x1b')).toBe(false);
      expect(out).toContain('red');
    });

    it('handles a path crafted with mixed C0 controls + ANSI', () => {
      const crafted = `evil\x1b[2K\npath\x00.txt`;
      const out = sanitizeFilenameForDisplay(crafted);
      // No raw C0 / DEL bytes remain in the output.
      // 出力に生の C0 / DEL バイトが 1 つも残っていないこと。
      for (let i = 0; i < out.length; i++) {
        const code = out.charCodeAt(i);
        expect(code < 0x20 || code === 0x7f).toBe(false);
      }
      expect(out).toContain('evil');
      expect(out).toContain('path');
      expect(out).toContain('.txt');
    });
  });

  // 【補足】複数行版。改行 \n とタブ \t は行構造を保つため残し、それ以外の制御文字（\r, BEL, C1 など）だけエスケープする。
  describe('sanitizeMultilineForDisplay', () => {
    it('preserves line structure while escaping other control bytes', () => {
      expect(sanitizeMultilineForDisplay('line one\n\tline two')).toBe(
        'line one\n\tline two',
      );
      expect(sanitizeMultilineForDisplay('a\rb\x07c\x9bd')).toBe(
        'a\\rb\\u0007c\\u009bd',
      );
    });

    it('neutralizes ANSI sequences like the filename variant', () => {
      const out = sanitizeMultilineForDisplay('x\x1b[2Jy\nz');
      expect(out.includes('\x1b')).toBe(false);
      expect(out).toContain('\n');
    });
  });

  // 【補足】秘密情報のマスク。OpenAI 形式キー（sk-...）、api_key=、Bearer トークン、password=、AWS キーを
  // ***REDACTED*** に置換し、第 2 引数の最大長を超えたら末尾 '...' 込みでその長さに切り詰める。
  // マスクより先に切り詰めると秘密が部分的に残り得るため、両方の組み合わせも確認している。
  describe('sanitizeSensitiveText', () => {
    it('should return text unchanged if no sensitive patterns', () => {
      const text = 'Hello, this is a normal prompt';
      expect(sanitizeSensitiveText(text)).toBe(text);
    });

    it('should redact OpenAI-style API keys', () => {
      const text = 'Use API key sk-1234567890abcdefghijklmnopqrstuv for access';
      expect(sanitizeSensitiveText(text)).toBe(
        'Use API key sk-***REDACTED*** for access',
      );
    });

    it('should redact api_key assignments', () => {
      const text = 'api_key=supersecretkey123456789012';
      expect(sanitizeSensitiveText(text)).toBe('api_key=***REDACTED***');
    });

    it('should redact Bearer tokens', () => {
      const text = 'Authorization: Bearer abc123token456xyz';
      expect(sanitizeSensitiveText(text)).toBe(
        'Authorization: Bearer ***REDACTED***',
      );
    });

    it('should redact password assignments', () => {
      const text = 'password=mysecretpassword123';
      expect(sanitizeSensitiveText(text)).toBe('password=***REDACTED***');
    });

    it('should redact AWS access keys', () => {
      const text = 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE';
      expect(sanitizeSensitiveText(text)).toBe(
        'AWS_ACCESS_KEY_ID=***REDACTED***',
      );
    });

    it('should truncate long text', () => {
      const text = 'a'.repeat(300);
      const result = sanitizeSensitiveText(text, 200);
      expect(result.length).toBe(200);
      expect(result.endsWith('...')).toBe(true);
    });

    it('should handle custom max length', () => {
      const text =
        'This is a test prompt with sk-1234567890abcdefghijklmnopqrstuv';
      const result = sanitizeSensitiveText(text, 20);
      expect(result.length).toBe(20);
      expect(result).toBe('This is a test pr...');
    });

    it('should handle empty string', () => {
      expect(sanitizeSensitiveText('')).toBe('');
    });

    it('should redact multiple sensitive patterns', () => {
      const text =
        'api_key=secretkey12345678901234 and password=mypass123 and sk-test123456789012345678901';
      const result = sanitizeSensitiveText(text);
      expect(result).toContain('***REDACTED***');
      expect(result).not.toContain('secretkey12345678901234');
      expect(result).not.toContain('mypass123');
      expect(result).not.toContain('sk-test123456789012345678901');
    });
  });

  // 【補足】表示幅（セル数）で切り詰め、はみ出す場合は末尾に省略記号 '…'（1 セル）を付ける。
  describe('truncateToWidth', () => {
    it('returns the full text when it fits the budget', () => {
      expect(truncateToWidth('Color', 12)).toBe('Color');
    });

    it('clips with an ellipsis when over budget', () => {
      expect(truncateToWidth('Target config', 6)).toBe('Targe…');
    });

    it('returns a lone ellipsis at a one-cell budget', () => {
      expect(truncateToWidth('Target config', 1)).toBe('…');
    });

    it('returns empty (no stray ellipsis) at a zero or negative budget', () => {
      expect(truncateToWidth('Target config', 0)).toBe('');
      expect(truncateToWidth('Target config', -3)).toBe('');
    });

    it('bounds CJK text by display width, not character count', () => {
      // 5 CJK characters (10 cells) plus the ellipsis fit an 11-cell budget.
      // CJK 5 文字（10 セル）＋省略記号で 11 セルの枠に収まる。
      expect(truncateToWidth('目标配置参数设置', 11)).toBe('目标配置参…');
    });
  });

  // 【補足】truncateToWidth と違い省略記号を付けず、単純に表示幅で切り取る。
  describe('clipToWidth', () => {
    it('returns the full text when it fits the budget', () => {
      expect(clipToWidth('Color', 12)).toBe('Color');
      expect(clipToWidth('Color', 5)).toBe('Color');
    });

    it('clips to plain columns with no ellipsis when over budget', () => {
      expect(clipToWidth('Target config', 6)).toBe('Target');
    });

    it('returns empty at a zero or negative budget', () => {
      expect(clipToWidth('Target config', 0)).toBe('');
      expect(clipToWidth('Target config', -3)).toBe('');
    });

    it('bounds CJK text by display width, not character count', () => {
      expect(clipToWidth('目标配置参数设置', 10)).toBe('目标配置参');
      // A double-width cell that would straddle the budget is dropped whole.
      // 枠の境界をまたぐ全角文字（2 セル）は半分だけ残さず丸ごと落とす。
      expect(clipToWidth('目标配置参数设置', 9)).toBe('目标配置');
      expect(clipToWidth('ab目', 3)).toBe('ab');
    });
  });

  // 【補足】1 物理行として端末に描く文字列の無害化。改行類は空白に、bidi 制御文字と ANSI・制御文字は削除する。
  describe('sanitizeTerminalLine', () => {
    it('flattens the TAB/CR/LF the input buffer keeps into single spaces', () => {
      // A surviving newline paints a second physical row the caller's width
      // budget never charged.
      // 改行が残ると 2 行目の物理行が描かれてしまい、呼び出し側が計算した幅の予算に含まれない。
      // （例: '> /evil fake row' のような偽の入力行を表示できてしまう。）
      expect(sanitizeTerminalLine(' first\n> /evil fake row')).toBe(
        ' first > /evil fake row',
      );
      expect(sanitizeTerminalLine('a\tb\rc\n\nd')).toBe('a b c d');
    });

    it('strips the bidi override and isolate characters', () => {
      expect(sanitizeTerminalLine('Ev\u202eil\u202c')).toBe('Evil');
      expect(sanitizeTerminalLine('\u2066gnirts\u2069')).toBe('gnirts');
    });

    it('still strips ANSI sequences and the remaining control bytes', () => {
      expect(sanitizeTerminalLine('\u001b[31mred\u001b[0m\x07')).toBe('red');
    });
  });

  // 【補足】幅計算などのキャッシュ（Map）が無制限に育ってメモリリークしないことの検証。
  // ASCII だけの入力は高速経路でキャッシュしない、エントリ数は TEXT_CACHE_MAX_ENTRIES(500) で頭打ち、
  // 追い出された後も同じ結果を再計算できる、長さ 1000 を超える文字列は幅キャッシュに入れない、を確認する。
  // __getTextUtilsCacheSizes はテスト専用に公開された内部状態の取得関数。
  describe('text cache bounds', () => {
    it('does not grow the caches for ASCII fast-path input', () => {
      const before = __getTextUtilsCacheSizes();
      getCachedStringWidth('plain-ascii-input');
      toCodePoints('plain-ascii-input');
      expect(__getTextUtilsCacheSizes()).toEqual(before);
    });

    it('bounds the code points cache and keeps results correct', () => {
      const probe = (i: number) => `cache-bound-probe-${i}-é`;
      for (let i = 0; i < TEXT_CACHE_MAX_ENTRIES + 50; i++) {
        toCodePoints(probe(i));
      }

      expect(TEXT_CACHE_MAX_ENTRIES).toBe(500);
      expect(__getTextUtilsCacheSizes().codePoints).toBe(
        TEXT_CACHE_MAX_ENTRIES,
      );

      const fresh = 'fresh-é-probe';
      expect(toCodePoints(fresh)).toEqual(Array.from(fresh));
      // An evicted key must recompute to the same result.
      // キャッシュから追い出されたキーも、再計算して同じ結果にならなければならない。
      expect(toCodePoints(probe(0))).toEqual(Array.from(probe(0)));
    });

    it('bounds the string width cache and keeps widths correct', () => {
      const probe = (i: number) => `width-bound-probe-${i}-é`;
      for (let i = 0; i < TEXT_CACHE_MAX_ENTRIES + 50; i++) {
        getCachedStringWidth(probe(i));
      }

      expect(__getTextUtilsCacheSizes().stringWidth).toBe(
        TEXT_CACHE_MAX_ENTRIES,
      );

      expect(getCachedStringWidth('héllo')).toBe(5);
      expect(getCachedStringWidth('目标')).toBe(4);
    });

    it('does not cache long string width keys', () => {
      clearStringWidthCache();
      const longCjk = '目'.repeat(1001);

      expect(getCachedStringWidth(longCjk)).toBe(2002);
      expect(__getTextUtilsCacheSizes().stringWidth).toBe(0);
    });

    it('caches string width keys at the length limit', () => {
      clearStringWidthCache();
      const limitCjk = '目'.repeat(1000);

      expect(getCachedStringWidth(limitCjk)).toBe(2000);
      expect(__getTextUtilsCacheSizes().stringWidth).toBe(1);
    });
  });
});
