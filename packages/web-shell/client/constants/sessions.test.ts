/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DAEMON_SESSION_DEFAULT_MAX_BLOCKS } from '@qwen-code/web-shell/daemon-react-sdk';
import { WEB_SHELL_MAX_TRANSCRIPT_BLOCKS } from './sessions';

// 【補足】このファイルの役割: Web Shell が DaemonSessionProvider に渡すトランスクリプト
// 最大ブロック数（./sessions.ts の WEB_SHELL_MAX_TRANSCRIPT_BLOCKS）が、プロバイダー側の
// 既定値 DAEMON_SESSION_DEFAULT_MAX_BLOCKS と一致しているかを検証する。
// sessions.ts はモジュールグラフ肥大化を避けるためプロバイダーから定数を import せず値を複製して
// いるので、両者のずれをこのテストで検出する。

describe('web-shell session constants', () => {
  it('keeps the transcript window aligned with the provider default', () => {
    // Web Shell passes its own maxBlocks to every DaemonSessionProvider it
    // mounts; if the provider default moves, this copy must move with it
    // (see WEB_SHELL_MAX_TRANSCRIPT_BLOCKS).
    // Web Shell はマウントするすべての DaemonSessionProvider に独自の maxBlocks を渡している。
    // プロバイダーの既定値が変わったら、この複製も一緒に変える必要がある
    // （WEB_SHELL_MAX_TRANSCRIPT_BLOCKS を参照）。
    expect(WEB_SHELL_MAX_TRANSCRIPT_BLOCKS).toBe(
      DAEMON_SESSION_DEFAULT_MAX_BLOCKS,
    );
  });
});
