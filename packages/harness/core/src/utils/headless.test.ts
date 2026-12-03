/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isHeadlessMode } from './headless.js';
import process from 'node:process';

// 【補足】このファイルの役割: headless.ts の isHeadlessMode() のテスト。
// isHeadlessMode() は CLI が「ヘッドレス（非対話）モード」で動いているかを判定する。
// true になる条件: CI 環境（CI / GITHUB_ACTIONS）、stdin/stdout が TTY（端末）でない、
// -p/--prompt 指定、--print や --input-format stream-json（SDK 経由）。
// 結果は「確認ダイアログを出すか」「Ink の対話 UI を描画するか」などの切り替えに影響する
// （例: agents/registry/agentRegistry.ts、services/autoMemoryExtractionService.ts から参照）。

describe('isHeadlessMode', () => {
  // 【補足】テスト後に元へ戻すため、実行環境の isTTY を保存しておく。
  const originalStdoutIsTTY = process.stdout.isTTY;
  const originalStdinIsTTY = process.stdin.isTTY;

  // 【補足】毎回「CI ではない・stdin/stdout とも端末」という対話環境を初期状態として作る。
  // テストランナー自体が CI や非 TTY で動いていても結果が変わらないようにするため。
  beforeEach(() => {
    vi.stubEnv('CI', '');
    vi.stubEnv('GITHUB_ACTIONS', '');
    // We can't easily stub process.stdout.isTTY with vi.stubEnv
    // So we'll use Object.defineProperty
    //
    // 日本語
    // process.stdout.isTTY は vi.stubEnv では簡単に差し替えられないので、
    // Object.defineProperty を使う。
    // 【補足】configurable: true にしておくことで、後で再定義（元に戻す）できる。
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
  });

  // 【補足】環境変数・isTTY・spy をすべて元に戻す。
  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process.stdout, 'isTTY', {
      value: originalStdoutIsTTY,
      configurable: true,
    });
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalStdinIsTTY,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  // 【補足】基準ケース: 何の指標もない通常の端末環境では対話モード（false）。
  it('should return false in a normal TTY environment', () => {
    expect(isHeadlessMode()).toBe(false);
  });

  it('should return true if CI environment variable is "true"', () => {
    vi.stubEnv('CI', 'true');
    expect(isHeadlessMode()).toBe(true);
  });

  it('should return true if GITHUB_ACTIONS environment variable is "true"', () => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    expect(isHeadlessMode()).toBe(true);
  });

  // 【補足】以下 4 件: stdin と stdout のどちらか一方でも端末でなければヘッドレス。
  // 例: `qwen | less`（stdout がパイプ）や `echo hi | qwen`（stdin がパイプ）。
  it('should return true if stdout is not a TTY', () => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: false,
      configurable: true,
    });
    expect(isHeadlessMode()).toBe(true);
  });

  it('should return true if stdin is not a TTY', () => {
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
    });
    expect(isHeadlessMode()).toBe(true);
  });

  it('should return true if stdin is a TTY but stdout is not', () => {
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: false,
      configurable: true,
    });
    expect(isHeadlessMode()).toBe(true);
  });

  it('should return true if stdout is a TTY but stdin is not', () => {
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    expect(isHeadlessMode()).toBe(true);
  });

  it('should return true if a prompt option is provided', () => {
    expect(isHeadlessMode({ prompt: 'test prompt' })).toBe(true);
    expect(isHeadlessMode({ prompt: true })).toBe(true);
  });

  // 【補足】位置引数のクエリ（`qwen "質問"`）だけでは対話モードのまま。query オプションは
  // 非推奨（deprecated）で判定に影響しない。
  it('should not treat positional query alone as headless', () => {
    expect(isHeadlessMode({ query: 'test query' })).toBe(false);
  });

  // 【補足】options を渡さなくても、process.argv（コマンドライン引数）を直接見て判定する
  // フォールバックの検証。各ケースの後に try/finally で argv を必ず元に戻している。
  it('should return true if -p, --print, or --prompt is in process.argv as a fallback', () => {
    const originalArgv = process.argv;
    process.argv = ['node', 'index.js', '-p', 'hello'];
    try {
      expect(isHeadlessMode()).toBe(true);
    } finally {
      process.argv = originalArgv;
    }

    process.argv = ['node', 'index.js', '--print', 'hello'];
    try {
      expect(isHeadlessMode()).toBe(true);
    } finally {
      process.argv = originalArgv;
    }

    process.argv = ['node', 'index.js', '--prompt', 'hello'];
    try {
      expect(isHeadlessMode()).toBe(true);
    } finally {
      process.argv = originalArgv;
    }
  });

  // 【補足】ヘッドレスと無関係なフラグ（--permission-mode）では誤検知しないこと。
  it('should return false if --permission-mode is in process.argv as a fallback', () => {
    const originalArgv = process.argv;
    process.argv = [
      'node',
      'index.js',
      '--permission-mode',
      'bypass_permissions',
    ];
    try {
      expect(isHeadlessMode()).toBe(false);
    } finally {
      process.argv = originalArgv;
    }
  });

  // 【補足】--input-format は値が stream-json（SDK 用の JSON ストリーム入力）のときだけ
  // ヘッドレス。'--input-format stream-json' と '--input-format=stream-json' の両方の書き方に対応。
  it('should only treat stream-json input format as headless in process.argv fallback', () => {
    const originalArgv = process.argv;
    process.argv = ['node', 'index.js', '--input-format', 'stream-json'];
    try {
      expect(isHeadlessMode()).toBe(true);
    } finally {
      process.argv = originalArgv;
    }

    process.argv = ['node', 'index.js', '--input-format=stream-json'];
    try {
      expect(isHeadlessMode()).toBe(true);
    } finally {
      process.argv = originalArgv;
    }

    process.argv = ['node', 'index.js', '--input-format', 'text'];
    try {
      expect(isHeadlessMode()).toBe(false);
    } finally {
      process.argv = originalArgv;
    }
  });

  // 【補足】process.stdout / stdin 自体が undefined の特殊な実行環境でも例外を投げないこと。
  // 実装は `!!process.stdout && !process.stdout.isTTY` のように存在確認してから isTTY を見るため、
  // 未定義なら「非 TTY の根拠なし」として false になる。
  it('should handle undefined process.stdout gracefully', () => {
    const originalStdout = process.stdout;
    Object.defineProperty(process, 'stdout', {
      value: undefined,
      configurable: true,
    });

    try {
      expect(isHeadlessMode()).toBe(false);
    } finally {
      Object.defineProperty(process, 'stdout', {
        value: originalStdout,
        configurable: true,
      });
    }
  });

  it('should handle undefined process.stdin gracefully', () => {
    const originalStdin = process.stdin;
    Object.defineProperty(process, 'stdin', {
      value: undefined,
      configurable: true,
    });

    try {
      expect(isHeadlessMode()).toBe(false);
    } finally {
      Object.defineProperty(process, 'stdin', {
        value: originalStdin,
        configurable: true,
      });
    }
  });

  // 【補足】複数の指標が同時に立っていても問題なく true になること。
  it('should return true if multiple headless indicators are set', () => {
    vi.stubEnv('CI', 'true');
    Object.defineProperty(process.stdout, 'isTTY', {
      value: false,
      configurable: true,
    });
    expect(isHeadlessMode({ prompt: true })).toBe(true);
  });
});
