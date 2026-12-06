/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildKittyPlaceholder,
  detectTerminalImageProtocol,
  encodeITerm2InlineImage,
  encodeKittyImage,
  encodeKittyVirtualImage,
  readPngSize,
  renderMermaidImageAsync,
  renderMermaidImageSync,
} from './mermaidImageRenderer.js';

// 【補足】このファイルの役割: mermaidImageRenderer.ts の単体テスト。
// このモジュールは Mermaid 図を外部コマンドで画像化して端末に表示する（呼び出し元は MermaidDiagram.tsx）。
// 処理の流れ:
//   1. mmdc（Mermaid CLI）で Mermaid ソースを PNG に変換する
//   2. 端末が画像プロトコル（Kitty / iTerm2）に対応していればエスケープシーケンスで画像を表示
//   3. 非対応なら chafa（画像を ANSI 文字アートに変換するツール）で文字表示にフォールバック
//   4. どれも使えなければ kind: 'unavailable'（理由付き）を返し、呼び出し側は文字の図にフォールバック
// 結果は判別共用体（discriminated union）で、kind が 'terminal-image' / 'ansi' / 'unavailable' のいずれか。
// テストでは本物の mmdc/chafa の代わりに、一時ディレクトリに偽の実行ファイルを作り env.PATH で差し替える。
// 外部プロセス起動を伴うため、セキュリティ（認証情報を渡さない、cwd のローカルバイナリを勝手に使わない）、
// 出力サイズ上限、中断（AbortSignal）、キャッシュのメモリ上限なども検証している。

// 【補足】1x1 ピクセルの最小 PNG（base64 から復元）。偽 mmdc の出力やサイズ解析の入力に使う。
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

// 【補足】tempDirs: テストで作った一時ディレクトリ。afterEach でまとめて削除する。
// originalStdoutIsTTY: process.stdout.isTTY の元のプロパティ記述子。テスト中に上書きするので後で復元する
// （画像プロトコルは TTY でないと使わない仕様のため、TTY かどうかを制御する必要がある）。
const tempDirs: string[] = [];
const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(
  process.stdout,
  'isTTY',
);

function setStdoutIsTTY(value: boolean): void {
  Object.defineProperty(process.stdout, 'isTTY', {
    configurable: true,
    value,
  });
}

// 【補足】偽の mmdc を binDir に作る。既定では引数 `-o <出力先>` に 1x1 PNG を書き出すだけの Node スクリプト。
// bodyLines を渡すと挙動を差し替えられる（環境変数の漏えい検査、巨大出力、ハングなど）。
// POSIX では shebang 付きの拡張子なしスクリプト、Windows では node を呼ぶ .cmd を作る。
function createFakeMmdc(binDir: string, bodyLines?: string[]): void {
  // The POSIX fake is an extensionless CommonJS script; scope it explicitly
  // so a "type": "module" package.json above os.tmpdir() cannot flip it.
  // POSIX 用の偽物は拡張子なしの CommonJS スクリプトなので、明示的に commonjs を指定する。
  // こうしないと os.tmpdir() より上の階層にある "type": "module" の package.json により
  // ESM と解釈されてしまい、require が使えなくなる。
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}');
  const fakeMmdcScript = path.join(binDir, 'fake-mmdc.cjs');
  const defaultBodyLines = [
    'const fs = require("node:fs");',
    'const out = process.argv[process.argv.indexOf("-o") + 1];',
    `fs.writeFileSync(out, Buffer.from("${PNG_1X1.toString(
      'base64',
    )}", "base64"));`,
  ];
  fs.writeFileSync(
    fakeMmdcScript,
    (bodyLines ?? defaultBodyLines).join('\n'),
    'utf8',
  );

  const fakeMmdc =
    process.platform === 'win32'
      ? path.join(binDir, 'mmdc.cmd')
      : path.join(binDir, 'mmdc');
  const command =
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${fakeMmdcScript}" %*\r\n`
      : ['#!/usr/bin/env node', ...(bodyLines ?? defaultBodyLines)].join('\n');
  fs.writeFileSync(fakeMmdc, command, 'utf8');
  fs.chmodSync(fakeMmdc, 0o755);
}

// 【補足】偽の chafa を binDir に作る。既定では 2 行の文字列を標準出力に書くだけ。
function createFakeChafa(binDir: string, bodyLines?: string[]): void {
  // The POSIX fake is an extensionless CommonJS script; scope it explicitly
  // so a "type": "module" package.json above os.tmpdir() cannot flip it.
  // （上の createFakeMmdc と同じ理由で、明示的に commonjs として扱わせる。）
  fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}');
  const fakeChafaScript = path.join(binDir, 'fake-chafa.cjs');
  const defaultBodyLines = [
    'process.stdout.write("ansi line 1\\nansi line 2\\n");',
  ];
  fs.writeFileSync(
    fakeChafaScript,
    (bodyLines ?? defaultBodyLines).join('\n'),
    'utf8',
  );

  const fakeChafa =
    process.platform === 'win32'
      ? path.join(binDir, 'chafa.cmd')
      : path.join(binDir, 'chafa');
  const command =
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${fakeChafaScript}" %*\r\n`
      : ['#!/usr/bin/env node', ...(bodyLines ?? defaultBodyLines)].join('\n');
  fs.writeFileSync(fakeChafa, command, 'utf8');
  fs.chmodSync(fakeChafa, 0o755);
}

// 【補足】既定では TTY 扱いにし、テスト後は isTTY を復元して一時ディレクトリを削除する。
// tempDirs.splice(0) は配列を空にしつつ全要素を取り出すイディオム。
beforeEach(() => {
  setStdoutIsTTY(true);
});

afterEach(() => {
  if (originalStdoutIsTTY) {
    Object.defineProperty(process.stdout, 'isTTY', originalStdoutIsTTY);
  } else {
    delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('mermaid image renderer', () => {
  // 【補足】外部コマンドを起動する画像描画は既定で無効。QWEN_CODE_MERMAID_IMAGE_RENDERING=1 で
  // 明示的に有効化しない限り、プロトコル指定があっても 'unavailable' になること。
  it('keeps external image rendering disabled unless explicitly enabled', () => {
    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[End]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: process.env['PATH'] ?? '',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'disabled by default',
    );
  });

  // 【補足】セキュリティ上のテスト。作業ディレクトリ（開いているリポジトリ）の node_modules/.bin/mmdc を
  // 自動で実行しないこと。悪意あるリポジトリが偽 mmdc を置いて任意コードを実行させるのを防ぐ。
  it('does not auto-discover repo-local renderers from the current working directory', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-local-mmdc-'));
    tempDirs.push(tempDir);
    const binDir = path.join(tempDir, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    const localMmdc = path.join(binDir, 'mmdc');
    fs.writeFileSync(localMmdc, '#!/bin/sh\nexit 1\n', 'utf8');
    fs.chmodSync(localMmdc, 0o755);

    const originalCwd = process.cwd();
    process.chdir(tempDir);
    try {
      const result = renderMermaidImageSync({
        source: 'flowchart TD\n  A[Start] --> B[End]',
        contentWidth: 80,
        availableTerminalHeight: 20,
        env: {
          PATH: binDir,
          QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
          QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
        },
      });

      expect(result.kind).toBe('unavailable');
      expect(result.kind === 'unavailable' && result.reason).toContain(
        'Mermaid CLI (mmdc) was not found',
      );
    } finally {
      process.chdir(originalCwd);
    }
  });

  // 【補足】PATH 上にあっても node_modules/.bin 配下の mmdc は、明示的な許可なしには使わないこと（同様の防御）。
  it('does not auto-discover node_modules renderers from PATH without opt-in', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-path-mmdc-'));
    tempDirs.push(tempDir);
    const binDir = path.join(
      tempDir,
      'packages',
      'app',
      'node_modules',
      '.bin',
    );
    fs.mkdirSync(binDir, { recursive: true });
    createFakeMmdc(binDir);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[End]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: binDir,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'Mermaid CLI (mmdc) was not found',
    );
  });

  // 【補足】QWEN_CODE_MERMAID_IMAGE_PROTOCOL で使用プロトコルを強制指定できる（'off' なら null＝画像なし）。
  it('detects forced terminal image protocols', () => {
    expect(
      detectTerminalImageProtocol({
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      }),
    ).toBe('kitty');
    expect(
      detectTerminalImageProtocol({
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'iterm2',
      }),
    ).toBe('iterm2');
    expect(
      detectTerminalImageProtocol({
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'off',
      }),
    ).toBeNull();
  });

  // 【補足】無効化フラグ QWEN_CODE_DISABLE_MERMAID_IMAGES はプロトコル強制指定より優先されること。
  it('honors the Mermaid image disable flag over forced protocols', () => {
    expect(
      detectTerminalImageProtocol({
        QWEN_CODE_DISABLE_MERMAID_IMAGES: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      }),
    ).toBeNull();
  });

  // 【補足】出力がパイプやファイル（非 TTY）の場合は、強制指定があっても画像エスケープを出さないこと。
  // 出すとファイルにバイナリ混じりのゴミが書き込まれてしまう。
  it('does not force terminal image protocols when stdout is not a TTY', () => {
    setStdoutIsTTY(false);

    expect(
      detectTerminalImageProtocol({
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      }),
    ).toBeNull();
    expect(
      detectTerminalImageProtocol({
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'iterm2',
      }),
    ).toBeNull();
  });

  // 【補足】PNG ヘッダーからのサイズ読み取りと、各プロトコルのエスケープシーケンス生成を検証する。
  //   - iTerm2: OSC 1337（ESC ] 1337;File=...）
  //   - Kitty:  APC（ESC _G ...）。a=T は転送して表示、f=100 は PNG、c/r は列数/行数。
  //   - Kitty 仮想配置: i=画像 ID、q=2 は応答抑制、U=1 は Unicode プレースホルダーによる配置。
  it('encodes PNG data for terminal image protocols', () => {
    expect(readPngSize(PNG_1X1)).toEqual({ width: 1, height: 1 });
    expect(encodeITerm2InlineImage(PNG_1X1, 40, 10)).toContain(
      '\u001b]1337;File=inline=1;width=40;height=10;',
    );
    expect(encodeKittyImage(PNG_1X1, 40, 10)).toContain(
      '\u001b_Ga=T,f=100,c=40,r=10,',
    );
    expect(encodeKittyVirtualImage(PNG_1X1, 42, 40, 10)).toContain(
      '\u001b_Ga=T,f=100,i=42,q=2,U=1,c=40,r=10,',
    );
  });

  // 【補足】Kitty の仮想配置では、画像を置きたいセルに特殊文字 U+10EEEE を並べ、
  // 結合用ダイアクリティカルマーク（U+305 など）で行・列番号を、前景色で画像 ID を表す。
  // 画像 ID 42 は色 #00002a（16 進で 0x2a = 42）になる。3 列 x 2 行のプレースホルダーを検証する。
  // 【補足】この方式だと画像がテキストとして扱われるため、Ink の再描画やスクロールでも位置がずれにくい。
  it('builds Kitty unicode placeholders for virtual placements', () => {
    const placeholder = buildKittyPlaceholder(42, 3, 2);

    expect(placeholder.color).toBe('#00002a');
    expect(placeholder.lines).toEqual([
      '\u{10EEEE}\u{305}\u{305}\u{10EEEE}\u{305}\u{30D}\u{10EEEE}\u{305}\u{30E}',
      '\u{10EEEE}\u{30D}\u{305}\u{10EEEE}\u{30D}\u{30D}\u{10EEEE}\u{30D}\u{30E}',
    ]);
  });

  // 【補足】列番号を表すダイアクリティカルマークの種類には上限がある。幅 200 を指定しても
  // 表の範囲外アクセスで 'undefined' が混入せず、幅が上限で切り詰められること。
  it('clamps Kitty placeholder width to the available diacritic alphabet', () => {
    const placeholder = buildKittyPlaceholder(42, 200, 1);

    expect(placeholder.lines[0]).not.toContain('undefined');
    expect(Array.from(placeholder.lines[0] ?? '').length).toBeLessThan(200 * 3);
  });

  // 【補足】正常系（同期版）: 偽 mmdc を PATH の先頭に置き、iTerm2 プロトコルの画像シーケンスが返ること。
  // path.delimiter は PATH の区切り文字（POSIX では ':'、Windows では ';'）。
  it('renders Mermaid through mmdc when terminal images are available', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[End]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'iterm2',
      },
    });

    expect(result.kind).toBe('terminal-image');
    expect(result.kind === 'terminal-image' && result.protocol).toBe('iterm2');
    expect(result.kind === 'terminal-image' && result.sequence).toContain(
      '\u001b]1337;File=inline=1;',
    );
  });

  // 【補足】非同期版（対話 UI 用。描画中に UI をブロックしないため）でも Kitty 画像が生成されること。
  it('renders Mermaid through Kitty asynchronously for interactive UI callers', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);

    const result = await renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[End async]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    expect(result.kind).toBe('terminal-image');
    expect(result.kind === 'terminal-image' && result.protocol).toBe('kitty');
  });

  // 【補足】iTerm2 の画像は「出力した時点のカーソル位置」に描かれる。非同期で後から出すと
  // 位置が狂うため、非同期版では iTerm2 を使わず 'unavailable' を返すこと。
  it('does not render iTerm2 images asynchronously because placement is cursor-bound', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);

    const result = await renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[No async iTerm2]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'iterm2',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain('iTerm2');
  });

  // 【補足】端末セルの縦横比（通常は縦長）を QWEN_CODE_MERMAID_CELL_ASPECT_RATIO で上書きできること。
  // 比率 1 にすると、表示行数が利用可能な高さいっぱい（60 行）になる。
  it('honors the configured terminal cell aspect ratio when fitting images', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[Aspect]',
      contentWidth: 80,
      availableTerminalHeight: 60,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'iterm2',
        QWEN_CODE_MERMAID_CELL_ASPECT_RATIO: '1',
      },
    });

    expect(result.kind === 'terminal-image' && result.rows).toBe(60);
  });

  // 【補足】タイムアウト設定が数値でない場合も例外にならず、既定のタイムアウトで描画が成功すること。
  it('falls back to the default render timeout when configured timeout is invalid', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[End invalid timeout]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'iterm2',
        QWEN_CODE_MERMAID_RENDER_TIMEOUT_MS: 'not-a-number',
      },
    });

    expect(result.kind).toBe('terminal-image');
    expect(result.kind === 'terminal-image' && result.protocol).toBe('iterm2');
  });

  // 【補足】画像プロトコルが 'off' のときは chafa にフォールバックし、その標準出力を行配列（kind: 'ansi'）で返すこと。
  it('renders Mermaid through chafa when terminal images are unavailable', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chafa-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);
    createFakeChafa(binDir);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[ANSI sync]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'off',
      },
    });

    expect(result.kind).toBe('ansi');
    expect(result.kind === 'ansi' && result.lines).toEqual([
      'ansi line 1',
      'ansi line 2',
    ]);
  });

  // 【補足】無効化フラグは chafa フォールバックにも効き、理由にフラグ名が含まれること（同期版・非同期版の両方）。
  it('honors the Mermaid image disable flag over chafa fallback rendering', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chafa-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);
    createFakeChafa(binDir);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[Disabled]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_DISABLE_MERMAID_IMAGES: '1',
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'off',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'QWEN_CODE_DISABLE_MERMAID_IMAGES',
    );
  });

  it('honors the Mermaid image disable flag in async rendering', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chafa-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);
    createFakeChafa(binDir);

    const result = await renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[Disabled async]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_DISABLE_MERMAID_IMAGES: '1',
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'off',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'QWEN_CODE_DISABLE_MERMAID_IMAGES',
    );
  });

  // 【補足】セキュリティ上のテスト。外部コマンドに渡す環境変数から API キー（OPENAI_API_KEY など）を
  // 除外すること。偽 mmdc はキーを受け取ると終了コード 5 で失敗するので、成功すれば漏えいしていない。
  it('does not forward API credentials to external renderers', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-env-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir, [
      'const fs = require("node:fs");',
      'if (process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) {',
      '  console.error("secret leaked");',
      '  process.exit(5);',
      '}',
      'const out = process.argv[process.argv.indexOf("-o") + 1];',
      `fs.writeFileSync(out, Buffer.from("${PNG_1X1.toString(
        'base64',
      )}", "base64"));`,
    ]);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[Env]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        OPENAI_API_KEY: 'should-not-leak',
        GEMINI_API_KEY: 'should-not-leak',
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    expect(result.kind).toBe('terminal-image');
  });

  // 【補足】非同期版でも chafa フォールバックが動くこと（同期版と同じ結果）。
  it('renders Mermaid through chafa asynchronously for interactive UI callers', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chafa-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);
    createFakeChafa(binDir);

    const result = await renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[ANSI async]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'off',
      },
    });

    expect(result.kind).toBe('ansi');
    expect(result.kind === 'ansi' && result.lines).toEqual([
      'ansi line 1',
      'ansi line 2',
    ]);
  });

  // 【補足】外部コマンドが失敗時に大量の stderr（50KB）を出しても、保持する出力に上限を設け
  // （理由文字列は 17KB 未満）、'renderer output truncated' と明示すること。メモリ浪費や巨大なエラー表示を防ぐ。
  it('bounds retained renderer output from async command failures', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chafa-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);
    createFakeChafa(binDir, [
      'process.stderr.write("x".repeat(50 * 1024), () => process.exit(1));',
    ]);

    const result = await renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[Large stderr]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'off',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason.length).toBeLessThan(
      17 * 1024,
    );
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'renderer output truncated',
    );
  });

  // 【補足】1KB ずつ 80 回に分けて stderr に書く場合も、チャンクをまたいで上限が守られること
  // （1 チャンクごとの判定だけだと合計で上限を超えてしまう不具合を防ぐ）。
  it('bounds retained renderer output across many async stderr chunks', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-chafa-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);
    createFakeChafa(binDir, [
      'let remaining = 80;',
      'const writeNext = () => {',
      '  if (remaining-- <= 0) {',
      '    process.exit(1);',
      '    return;',
      '  }',
      '  process.stderr.write("x".repeat(1024), writeNext);',
      '};',
      'writeNext();',
    ]);

    const result = await renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[Chunked stderr]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'off',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason.length).toBeLessThan(
      17 * 1024,
    );
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'renderer output truncated',
    );
  });

  // 【補足】中断（AbortController）のテスト。手順:
  //   1. 60 秒ハングする偽 mmdc を作り、AbortSignal 付きで非同期描画を開始する
  //   2. すぐに abort() → 結果は 'unavailable'（理由に 'cancelled'）になること
  //   3. 正常な偽 mmdc に差し替えて同じソースで再実行 → 成功すること
  //      （中断結果がキャッシュされて、以後ずっと失敗し続けることがないかの確認）
  it('cancels async Mermaid CLI rendering when the caller aborts', async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir, ['setTimeout(() => {}, 60_000);']);

    const abortController = new AbortController();
    const resultPromise = renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[Abort]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      signal: abortController.signal,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    abortController.abort();
    const result = await resultPromise;

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'cancelled',
    );

    createFakeMmdc(binDir);
    const retry = await renderMermaidImageAsync({
      source: 'flowchart TD\n  A[Start] --> B[Abort]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    expect(retry.kind).toBe('terminal-image');
  });

  // 【補足】Kitty の場合は仮想配置（q=2,U=1）で出力し、表示用の Unicode プレースホルダーも結果に含めること。
  it('renders Kitty terminal images as virtual placements', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[End]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    expect(result.kind).toBe('terminal-image');
    expect(result.kind === 'terminal-image' && result.protocol).toBe('kitty');
    expect(result.kind === 'terminal-image' && result.sequence).toContain(
      'q=2,U=1',
    );
    expect(result.kind === 'terminal-image' && result.placeholder).toBeTruthy();
    expect(
      result.kind === 'terminal-image' && result.placeholder?.lines[0],
    ).toContain('\u{10EEEE}');
  });

  // 【補足】mmdc の出力 PNG が上限（8MB）を超える場合、ファイルを読み込む前にサイズで拒否すること。
  // 偽 mmdc は truncateSync で中身のない大きなファイルを作る。
  it('rejects oversized Mermaid PNG output before reading it', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    createFakeMmdc(binDir, [
      'const fs = require("node:fs");',
      'const out = process.argv[process.argv.indexOf("-o") + 1];',
      'fs.closeSync(fs.openSync(out, "w"));',
      'fs.truncateSync(out, 8 * 1024 * 1024 + 1);',
    ]);

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A[Start] --> B[End]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env: {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
        QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'kitty',
      },
    });

    expect(result.kind).toBe('unavailable');
    expect(result.kind === 'unavailable' && result.reason).toContain(
      'exceeded',
    );
  });

  // 【補足】描画結果のキャッシュが件数ではなく保持バイト数で追い出されること。手順:
  //   1. 偽 mmdc は呼ばれるたびに count.txt を加算し、約 7MB の PNG を出力する
  //   2. 異なるソース 5 件を描画 → mmdc は 5 回呼ばれる
  //   3. 最初のソースを再描画 → バイト上限で既に追い出されているため mmdc が再度呼ばれ 6 回になる
  //   （件数上限だけなら 5 件はキャッシュに残り、6 にはならない）
  it('evicts Mermaid image caches by retained byte size', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mmdc-'));
    tempDirs.push(binDir);
    const countPath = path.join(binDir, 'count.txt');
    createFakeMmdc(binDir, [
      'const fs = require("node:fs");',
      `const countPath = ${JSON.stringify(countPath)};`,
      'let count = 0;',
      'try { count = Number(fs.readFileSync(countPath, "utf8")) || 0; } catch {}',
      'fs.writeFileSync(countPath, String(count + 1));',
      'const out = process.argv[process.argv.indexOf("-o") + 1];',
      `fs.writeFileSync(out, Buffer.concat([Buffer.from("${PNG_1X1.toString(
        'base64',
      )}", "base64"), Buffer.alloc(7 * 1024 * 1024)]));`,
    ]);

    const env = {
      PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      QWEN_CODE_MERMAID_IMAGE_RENDERING: '1',
      QWEN_CODE_MERMAID_IMAGE_PROTOCOL: 'iterm2',
    };

    for (let index = 0; index < 5; index++) {
      const result = renderMermaidImageSync({
        source: `flowchart TD\n  A${index}[Start] --> B${index}[End]`,
        contentWidth: 80,
        availableTerminalHeight: 20,
        env,
      });
      expect(result.kind).toBe('terminal-image');
    }

    expect(fs.readFileSync(countPath, 'utf8')).toBe('5');

    const result = renderMermaidImageSync({
      source: 'flowchart TD\n  A0[Start] --> B0[End]',
      contentWidth: 80,
      availableTerminalHeight: 20,
      env,
    });

    expect(result.kind).toBe('terminal-image');
    expect(fs.readFileSync(countPath, 'utf8')).toBe('6');
  });
});
