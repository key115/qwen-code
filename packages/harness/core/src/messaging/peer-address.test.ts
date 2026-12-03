/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  hopChainContains,
  hopIdForAddress,
  isLocalIpcPath,
  isValidPeerAddress,
  parsePeerAddress,
  toUdsAddress,
} from './peer-address.js';

// 【補足】このファイルの役割: peer-address.ts（他セッション＝ピアのアドレスの生成・解析・検証と、転送ループ検出用の hop chain）を検証する。
// アドレスは `uds:<パーセントエンコードしたソケットパス>` の形で、UDS（Unix Domain Socket）のパスを指す。
// 例: `/tmp/my sockets/1.sock` → `uds:/tmp/my%20sockets/1.sock`。
// cross-session-envelope.ts（from 属性）、uds-client.ts / uds-server.ts、peer-listing.ts などがこの関数群を使う。

describe('peer address', () => {
  // 【補足】普通のソケットパスが toUdsAddress() → parsePeerAddress() で元のパスに戻ること。
  it('round-trips an ordinary socket path', () => {
    const socketPath = '/tmp/test-socks/1234.sock';
    const address = toUdsAddress(socketPath);
    expect(address).toBe('uds:/tmp/test-socks/1234.sock');
    expect(parsePeerAddress(address)).toEqual({
      scheme: 'uds',
      target: socketPath,
    });
  });

  // 【補足】空白を含むパスはエンコードされてアドレスに空白が残らず、かつ復元でき、検証も通ること。
  // 空白が残ると、エンベロープの属性やモデルが扱うテキストの中でアドレスが途切れる恐れがある。
  it('round-trips a path containing spaces', () => {
    const socketPath = '/tmp/my sockets/1.sock';
    const address = toUdsAddress(socketPath);
    expect(address).not.toContain(' ');
    expect(parsePeerAddress(address).target).toBe(socketPath);
    expect(isValidPeerAddress(address)).toBe(true);
  });

  // 【補足】`uds:` 接頭辞のない絶対パスも UDS アドレスとして受け付ける（利用者が生のパスを渡す場合への配慮）。
  it('treats a bare absolute path as a uds address', () => {
    expect(parsePeerAddress('/tmp/a.sock')).toEqual({
      scheme: 'uds',
      target: '/tmp/a.sock',
    });
  });

  // 【補足】未知のスキームは 'other' に分類する（現状 UDS 以外の転送手段はない）。
  it('classifies anything else as other', () => {
    expect(parsePeerAddress('bridge:abc').scheme).toBe('other');
  });

  // 【補足】空文字・長さ上限（MAX_PEER_ADDRESS_LENGTH = 300）超え・未エンコードの空白を含むアドレスは不正。
  it('rejects over-long and malformed addresses', () => {
    expect(isValidPeerAddress('')).toBe(false);
    expect(isValidPeerAddress(`uds:${'a'.repeat(400)}`)).toBe(false);
    expect(isValidPeerAddress('uds:/tmp/a b.sock')).toBe(false);
  });

  // 【補足】isLocalIpcPath(): ローカルのプロセス間通信（IPC）用パスとして妥当か。絶対パスだけを許し、
  // 相対パス・URL・NUL バイト（パス文字列の途中で切れて別ファイルを指す攻撃に使われる）・空文字を拒否する。
  describe('isLocalIpcPath', () => {
    it('accepts an absolute path', () => {
      expect(isLocalIpcPath('/tmp/a.sock')).toBe(true);
    });

    it('rejects a relative path, a URL and a NUL byte', () => {
      expect(isLocalIpcPath('tmp/a.sock')).toBe(false);
      expect(isLocalIpcPath('http://example.com/a')).toBe(false);
      expect(isLocalIpcPath('/tmp/a\0.sock')).toBe(false);
      expect(isLocalIpcPath('')).toBe(false);
    });
  });

  // 【補足】hop chain: メッセージが経由したセッションの ID 列。自分の ID が既に含まれていれば転送ループとして破棄する。
  // ID はアドレスから決定的に（同じ入力なら常に同じ値に）作る 24 桁の 16 進ハッシュ。
  describe('hop chain', () => {
    it('derives a stable 24-hex id', () => {
      const id = hopIdForAddress('uds:/tmp/a.sock');
      expect(id).toMatch(/^[0-9a-f]{24}$/);
      expect(hopIdForAddress('uds:/tmp/a.sock')).toBe(id);
      expect(hopIdForAddress('uds:/tmp/b.sock')).not.toBe(id);
    });

    it('detects a hop in a chain', () => {
      const first = hopIdForAddress('uds:/tmp/a.sock');
      expect(hopChainContains([first], first)).toBe(true);
      expect(hopChainContains([first], hopIdForAddress('uds:/tmp/b.sock'))).toBe(
        false,
      );
      expect(hopChainContains(undefined, first)).toBe(false);
    });
  });
});
