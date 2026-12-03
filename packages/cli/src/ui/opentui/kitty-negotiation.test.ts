/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tests for the headless kitty-keyboard negotiation probe: terminals that
 * answer `\x1b[?u` get kitty mode; terminals that only answer the device
 * attributes query, never answer, or are not TTYs fall back to legacy input
 * (probe resolves false → `useKittyKeyboard: null`).
 *
 * 日本語
 * ヘッドレスでも安全な kitty キーボードネゴシエーション用プローブのテスト。
 * `\x1b[?u` に応答する端末は kitty モードになる。DA（Device Attributes）問い合わせにしか応答しない端末、
 * まったく応答しない端末、TTY でない環境は従来（legacy）入力にフォールバックする
 * （プローブが false を返す → `useKittyKeyboard: null`）。
 */

// 【補足】このファイルの役割: kitty-negotiation.ts の probeKittyKeyboardSupport() を、
// 本物の端末を使わずに検証する。偽の stdin（EventEmitter）と、書き込み内容を記録する偽の stdout を注入し、
//   - 端末の返答を stdin.emit('data', ...) で再現する
//   - プローブが端末へ送った問い合わせを stdout.writes で確認する
// という形でテストする。検証観点は「判定結果」「TTY でない場合は何も送らない」「raw モードの復元」
// 「検出専用で kitty フラグを push しない」「エコーや大量入力・分割受信への耐性」。
// 背景: 応答しない端末で kitty モードを有効にすると通常のキー入力が効かなくなる問題（監査 G-02）があった。

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { probeKittyKeyboardSupport } from './kitty-negotiation.js';

// 【補足】テスト用の偽 stdin。Node の EventEmitter に TTY 関連のプロパティを足したもの。
// 本物の process.stdin と同じく 'data' イベントで端末からのバイト列を受け取る。
interface FakeStdin extends EventEmitter {
  isTTY: boolean;
  isRaw: boolean;
  setRawMode(raw: boolean): void;
}

function makeStdin(isTTY = true): FakeStdin {
  const stdin = new EventEmitter() as FakeStdin;
  stdin.isTTY = isTTY;
  stdin.isRaw = false;
  stdin.setRawMode = (raw: boolean) => {
    stdin.isRaw = raw;
  };
  return stdin;
}

// 【補足】テスト用の偽 stdout。プローブが書き込んだエスケープシーケンスを writes 配列に記録する。
function makeStdout(isTTY = true): {
  isTTY: boolean;
  writes: string[];
  write(chunk: string): boolean;
} {
  const writes: string[] = [];
  return {
    isTTY,
    writes,
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
  };
}

describe('probeKittyKeyboardSupport', () => {
  // 【補足】kitty 対応端末は `CSI ? <flags> u`（例: \x1b[?1u）で返答する。それを受けたら true。
  // あわせて kitty 問い合わせ \x1b[?u が実際に送られたことも確認する。
  it('resolves true when the terminal answers the kitty query', async () => {
    const stdin = makeStdin();
    const stdout = makeStdout();
    const probe = probeKittyKeyboardSupport({
      stdin,
      stdout,
      timeoutMs: 500,
    });
    stdin.emit('data', Buffer.from('\x1b[?1u'));
    await expect(probe).resolves.toBe(true);
    expect(stdout.writes).toContain('\x1b[?u');
  });

  // 【補足】DA 問い合わせ（\x1b[c）は多くの端末が必ず返すため「端末は応答したが kitty 返答は無い」
  // ことを確定する番兵として使われる。DA 返答（\x1b[?62;22c）が先に来たら kitty 非対応と判断し、
  // タイムアウトを待たずに false を返す。
  it('resolves false when only a device-attributes reply arrives', async () => {
    const stdin = makeStdin();
    const stdout = makeStdout();
    const probe = probeKittyKeyboardSupport({
      stdin,
      stdout,
      timeoutMs: 500,
    });
    stdin.emit('data', Buffer.from('\x1b[?62;22c'));
    await expect(probe).resolves.toBe(false);
  });

  // 【補足】まったく応答しない環境（CI 等）でもタイムアウトで必ず false に落ちる（ハングしない）ことを確認。
  it('resolves false on timeout when the terminal never answers', async () => {
    const stdin = makeStdin();
    const stdout = makeStdout();
    await expect(
      probeKittyKeyboardSupport({
        stdin,
        stdout,
        timeoutMs: 20,
      }),
    ).resolves.toBe(false);
    expect(stdout.writes).toContain('\x1b[?u');
    expect(stdout.writes).toContain('\x1b[c');
  });

  // 【補足】パイプやリダイレクトで TTY でない場合は、問い合わせのエスケープシーケンスを
  // 出力に混ぜないよう、何も書き込まずに false を返す。
  it('resolves false without querying when stdin is not a TTY', async () => {
    const stdin = makeStdin(false);
    const stdout = makeStdout();
    await expect(probeKittyKeyboardSupport({ stdin, stdout })).resolves.toBe(
      false,
    );
    expect(stdout.writes).toEqual([]);
  });

  it('resolves false without querying when stdout is not a TTY', async () => {
    const stdin = makeStdin();
    const stdout = makeStdout(false);
    await expect(probeKittyKeyboardSupport({ stdin, stdout })).resolves.toBe(
      false,
    );
    expect(stdout.writes).toEqual([]);
  });

  // 【補足】返答を 1 バイトずつ読むためプローブ中だけ raw モードにする。終了後に元へ戻さないと、
  // 後続の入力処理（行バッファリングやエコー）が壊れる。
  it('restores raw mode after the probe', async () => {
    const stdin = makeStdin();
    const stdout = makeStdout();
    const probe = probeKittyKeyboardSupport({
      stdin,
      stdout,
      timeoutMs: 500,
    });
    expect(stdin.isRaw).toBe(true); // enabled while probing （プローブ中は有効）
    stdin.emit('data', Buffer.from('\x1b[?1u'));
    await probe;
    expect(stdin.isRaw).toBe(false);
  });

  // 【補足】\x1b[>1u（フラグ push）や \x1b[<u（pop）を送ると端末のプロトコル状態を変えてしまう。
  // フラグスタックの所有者はフレームワーク側なので、プローブはそれらを送らないことを確認する。
  it('keeps the probe detection-only (never pushes kitty flags)', async () => {
    const stdin = makeStdin();
    const stdout = makeStdout();
    const probe = probeKittyKeyboardSupport({
      stdin,
      stdout,
      timeoutMs: 500,
    });
    stdin.emit('data', Buffer.from('\x1b[?1u'));
    await probe;
    expect(stdout.writes).not.toContain('\x1b[>1u');
    expect(stdout.writes).not.toContain('\x1b[<u');
  });

  it('does not resolve on an echo of the probe query itself (no flags)', async () => {
    // Echo environments (PTY harnesses, canonical-mode CI) replay stdout
    // into stdin; the bare query \x1b[?u has no flags parameter and must
    // not count as a kitty reply.
    // エコー環境（PTY ハーネスや canonical モードの CI）は stdout をそのまま stdin に流し返す。
    // 素の問い合わせ \x1b[?u にはフラグの数値が無いので、kitty の返答として数えてはならない。
    const stdin = makeStdin();
    const stdout = makeStdout();
    const probe = probeKittyKeyboardSupport({
      stdin,
      stdout,
      timeoutMs: 20,
    });
    stdin.emit('data', Buffer.from('\x1b[?u'));
    await expect(probe).resolves.toBe(false);
  });

  it('bounds the accumulation window under byte floods', async () => {
    // A PTY streaming non-matching bytes must not grow the buffer or slow
    // the probe; the timeout still settles the probe.
    // 一致しないバイトを流し続ける PTY でも、バッファを肥大化させたりプローブを遅くしたりしてはならない。
    // その場合でもタイムアウトでプローブは確定する。
    // 【補足】ここでは 1KB × 100 回（約 100KB）を流し込み、それでも false で終わることを確認している。
    const stdin = makeStdin();
    const stdout = makeStdout();
    const probe = probeKittyKeyboardSupport({
      stdin,
      stdout,
      timeoutMs: 20,
    });
    for (let i = 0; i < 100; i++) {
      stdin.emit('data', Buffer.from('x'.repeat(1024)));
    }
    await expect(probe).resolves.toBe(false);
  });

  // 【補足】端末の返答は複数の 'data' イベントに分割されて届くことがある。
  // 受信バイトを連結して判定しているため、分割されても正しく true になることを確認する。
  it('still resolves true when the reply is split across chunks', async () => {
    const stdin = makeStdin();
    const stdout = makeStdout();
    const probe = probeKittyKeyboardSupport({
      stdin,
      stdout,
      timeoutMs: 500,
    });
    stdin.emit('data', Buffer.from('\x1b'));
    stdin.emit('data', Buffer.from('[?1'));
    stdin.emit('data', Buffer.from('u'));
    await expect(probe).resolves.toBe(true);
  });
});
