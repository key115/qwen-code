/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The detector relies on real `process.stdin`/`process.stdout` globals and
// carries one-shot module-level state (detection runs once per process), so
// each case imports a fresh copy of the module against mocked TTY streams.
//
// 日本語
// 検出器は本物の `process.stdin`/`process.stdout` グローバルに依存し、一度きりのモジュールレベル状態
// （検出はプロセスにつき 1 回だけ実行）を持つ。そのため各ケースでは、モックした TTY ストリームに対して
// モジュールの新しいコピーを import する。
// 【補足】このファイルの役割: ./kittyProtocolDetector.ts のテスト。Kitty キーボードプロトコル
// （Shift+Enter など修飾キー付き入力を区別できる端末の拡張仕様）の検出と有効化を検証する。
// 実装は起動時に端末へ問い合わせを書き込み、stdin に返ってくる応答で対応可否を判断する。
// テストでは stdin を EventEmitter で偽装して応答を流し込み、stdout.write をスパイして書き込みを記録する。
// vi.resetModules() + 動的 import で、モジュール内の「検出済み」フラグを毎回リセットしている。

interface MockStdin extends EventEmitter {
  isTTY: boolean;
  isRaw: boolean;
  setRawMode: (raw: boolean) => void;
}

// 【補足】process.stdin を偽の TTY に差し替え、stdout への書き込みを writes 配列に記録するようにする。
// Object.defineProperty を使うのは、process.stdin が通常の代入では書き換えられない getter のため。
function installMockStreams(): { stdin: MockStdin; writes: string[] } {
  const stdin = new EventEmitter() as MockStdin;
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (raw: boolean) => {
    stdin.isRaw = raw;
  };
  const writes: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  Object.defineProperty(process, 'stdin', {
    value: stdin,
    configurable: true,
  });
  Object.defineProperty(process.stdout, 'isTTY', {
    value: true,
    configurable: true,
  });
  return { stdin, writes };
}

// 【補足】プロトコルを有効化するエスケープシーケンス（フラグ 1 をスタックに push）。
const KITTY_PUSH = '\x1b[>1u';

describe('kittyProtocolDetector', () => {
  const realStdin = process.stdin;
  const realStdoutIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, 'stdin', {
      value: realStdin,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: realStdoutIsTTY,
      configurable: true,
    });
  });

  async function detectWithSupport(stdin: MockStdin) {
    const mod = await import('./kittyProtocolDetector.js');
    const promise = mod.detectAndEnableKittyProtocol();
    // Progressive-enhancement reply (CSI ? <flags> u) then device attributes
    // (CSI ? <attrs> c) — the pair the detector waits for to enable.
    // プログレッシブ・エンハンスメントの応答（CSI ? <flags> u）、続いてデバイス属性（CSI ? <attrs> c）
    // — 検出器が有効化の判断のために待つ 2 つの応答の組。
    // 【補足】前者が返ってくれば対応端末。後者は全端末が返すので「応答待ちの終わり」の目印になる。
    stdin.emit('data', Buffer.from('\x1b[?1u'));
    stdin.emit('data', Buffer.from('\x1b[?62;c'));
    await promise;
    return mod;
  }

  it('pushes the enable sequence when the terminal supports the protocol', async () => {
    const { stdin, writes } = installMockStreams();
    const mod = await detectWithSupport(stdin);

    expect(mod.isKittyProtocolSupported()).toBe(true);
    expect(mod.isKittyProtocolEnabled()).toBe(true);
    expect(writes).toContain(KITTY_PUSH);
  });

  // 【補足】フラグは画面バッファごとに管理されるため、代替画面（alternate screen）に入り直したときは
  // 再度 push する必要がある。pushKittyProtocolFlags() がシーケンスを 1 回だけ書くことを確認する。
  it('re-pushes the flags on demand (alternate-screen re-entry)', async () => {
    const { stdin, writes } = installMockStreams();
    const mod = await detectWithSupport(stdin);

    writes.length = 0;
    mod.pushKittyProtocolFlags();

    expect(writes).toEqual([KITTY_PUSH]);
  });

  // 【補足】非対応端末に有効化シーケンスを送ると画面にゴミ文字が出るおそれがあるので、何も書かないこと。
  it('is a no-op when the protocol is unsupported', async () => {
    const { writes } = installMockStreams();
    const mod = await import('./kittyProtocolDetector.js');
    // No detection ran → unsupported. Re-push must not write anything.
    // 検出を実行していない → 非対応扱い。再 push しても何も書き込んではならない。
    writes.length = 0;
    mod.pushKittyProtocolFlags();

    expect(writes).toEqual([]);
    expect(mod.isKittyProtocolSupported()).toBe(false);
  });
});
