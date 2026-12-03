/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  managedTerminalProtocols,
  newManagedTerminalId,
} from './managed-terminal-protocol';

// 【補足】このファイルの役割: managed-terminal-protocol.ts の単体テスト。
// ManagedTerminalPanel.tsx が WebSocket 接続時に渡すサブプロトコル配列と、
// ManagedSessionsPage.tsx が採番する端末 ID の形式を検証する。

describe('managed terminal protocol', () => {
  // 【補足】チケットが再エンコードされず `qwen-bearer.<ticket>` としてそのまま埋め込まれることを検証する。
  // 二重エンコードされるとリレー側で認証チケットを解釈できず接続が拒否されるため。
  it('offers the raw base64url ticket without re-encoding it', () => {
    const ticket = 'eyJhbGciOiJub25lIn0-_abc123';
    expect(managedTerminalProtocols(ticket)).toEqual([
      'qwen-ws',
      `qwen-bearer.${ticket}`,
    ]);
  });

  // 【補足】同じ時刻（now）で 2 回採番しても ID が衝突せず（連番カウンタの効果）、
  // リレーの URL パスが受け付ける文字種・長さ（英数字と `._-`、1〜256 文字）に収まることを検証する。
  it('generates terminal IDs the relay path accepts', () => {
    const first = newManagedTerminalId(1_700_000_000_000);
    const second = newManagedTerminalId(1_700_000_000_000);
    expect(first).toMatch(/^[A-Za-z0-9._-]{1,256}$/);
    expect(second).toMatch(/^[A-Za-z0-9._-]{1,256}$/);
    expect(first).not.toBe(second);
  });
});
