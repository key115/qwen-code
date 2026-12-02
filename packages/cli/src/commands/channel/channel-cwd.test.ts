/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveChannelCwd } from './channel-cwd.js';

// 【補足】このファイルの役割: channel-cwd.ts の resolveChannelCwd()（チャネル設定の cwd を絶対パスへ解決する関数）の
// 単体テスト。config-utils.ts の parseChannelConfig() やデーモン側の channel-management-service.ts が
// 同じ規則で解決することを前提にしているため、4 つの解決規則（未指定・~ 始まり・相対・絶対）をそれぞれ固定する。
// path.resolve を期待値に使うのは、Windows でもドライブレター付きの同じ結果になるようにするため。

describe('resolveChannelCwd', () => {
  // 【補足】cwd 未指定なら、設定を読み込んだワークスペース（第 2 引数）をそのまま使うことを検証する。
  it('defaults to the loading workspace', () => {
    expect(resolveChannelCwd(undefined, '/workspace')).toBe(
      path.resolve('/workspace'),
    );
  });

  // 【補足】"~/..." はワークスペース基準ではなくホームディレクトリ基準で展開されることを検証する。
  it('resolves home-relative paths from the user home', () => {
    expect(resolveChannelCwd('~/channels', '/workspace')).toBe(
      path.join(os.homedir(), 'channels'),
    );
  });

  // 【補足】通常の相対パスはプロセスのカレントディレクトリではなくワークスペース基準で解決されることを検証する。
  // デーモンなど起動ディレクトリが異なるプロセスでも結果が変わらないようにするための規則。
  it('resolves ordinary relative paths from the loading workspace', () => {
    expect(resolveChannelCwd('../channels', '/workspace/project')).toBe(
      path.resolve('/workspace/channels'),
    );
  });

  // 【補足】絶対パスは変更されずにそのまま返ることを検証する。
  it('preserves absolute paths', () => {
    const absolute = path.resolve('/opt/app');
    expect(resolveChannelCwd(absolute, '/workspace')).toBe(absolute);
  });
});
