/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  QWEN_CODE_DESKTOP_ENV,
  QWEN_CODE_MANAGED_RUNTIME_ENV,
  QWEN_CODE_SERVE_ENV,
  resolveAcpChannelFallback,
  resolveDaemonExportChannel,
} from './acp-channel-fallback.js';

// 【補足】このファイルの役割: acp-channel-fallback.ts の 2 関数の単体テスト。
// - resolveDaemonExportChannel(profile, env): デーモン起動時に一度だけ、会話履歴エクスポートに付ける
//   チャネル名（managed / desktop / daemon）を決める。packages/cli/src/serve/server.ts から呼ばれる。
// - resolveAcpChannelFallback(env): `--acp` 起動で `--channel` 未指定のとき、環境変数マーカー
//   （QWEN_CODE_SERVE / QWEN_CODE_DESKTOP / QWEN_CODE_MANAGED_RUNTIME）からチャネルを推定する。
//   packages/cli/src/config/config.ts から呼ばれ、テレメトリ等で「どこから起動されたか」の識別に使われる。
// env を引数で渡せるので、process.env を書き換えずに純粋関数としてテストできる。
// 【補足】デーモン単位のエクスポートチャネル判定。プロファイル名が最優先で、
// 環境変数マーカーは同じプロセスに同居する別デーモンの影響を受けうるため限定的にしか見ないことを確認する。
describe('resolveDaemonExportChannel', () => {
  // 【補足】hosted-harness プロファイルなら、デスクトップのマーカーがあっても常に 'managed'。
  it('labels hosted-harness daemons managed regardless of ambient markers', () => {
    expect(resolveDaemonExportChannel('hosted-harness', {})).toBe('managed');
    expect(
      resolveDaemonExportChannel('hosted-harness', {
        [QWEN_CODE_DESKTOP_ENV]: '1',
      }),
    ).toBe('managed');
  });

  it('labels desktop-shell daemons desktop and everything else daemon', () => {
    expect(
      resolveDaemonExportChannel(undefined, { [QWEN_CODE_DESKTOP_ENV]: '1' }),
    ).toBe('desktop');
    expect(resolveDaemonExportChannel(undefined, {})).toBe('daemon');
    // A co-resident harness's marker must not relabel an independent daemon.
    //
    // 日本語
    // 同じプロセスで動くハーネスのマーカーで、独立したデーモンのチャンネルを変更してはいけない。
    expect(
      resolveDaemonExportChannel(undefined, {
        [QWEN_CODE_MANAGED_RUNTIME_ENV]: '1',
      }),
    ).toBe('daemon');
  });
});

// 【補足】`--acp` 子プロセス側のチャネル推定。優先順位は managed > desktop > daemon > ACP（マーカーなし）。
describe('resolveAcpChannelFallback', () => {
  it('falls back to ACP for a direct launch without daemon markers', () => {
    expect(resolveAcpChannelFallback({})).toBe('ACP');
  });

  it('reports daemon for daemon-spawned children', () => {
    expect(resolveAcpChannelFallback({ [QWEN_CODE_SERVE_ENV]: '1' })).toBe(
      'daemon',
    );
  });

  it('reports desktop for the Tauri desktop shell', () => {
    expect(resolveAcpChannelFallback({ [QWEN_CODE_DESKTOP_ENV]: '1' })).toBe(
      'desktop',
    );
    // Tauri sessions are daemon-spawned too; the launcher identity wins.
    //
    // 日本語
    // Tauri のセッションもデーモンが起動するが、ランチャーの識別情報を優先する。
    expect(
      resolveAcpChannelFallback({
        [QWEN_CODE_SERVE_ENV]: '1',
        [QWEN_CODE_DESKTOP_ENV]: '1',
      }),
    ).toBe('desktop');
  });

  it('reports managed for the Hosted Harness and its children', () => {
    expect(
      resolveAcpChannelFallback({ [QWEN_CODE_MANAGED_RUNTIME_ENV]: '1' }),
    ).toBe('managed');
    // The Harness is a daemon too; the Managed deployment identity wins.
    //
    // 日本語
    // Harness もデーモンだが、Managed のデプロイを示す識別情報を優先する。
    expect(
      resolveAcpChannelFallback({
        [QWEN_CODE_SERVE_ENV]: '1',
        [QWEN_CODE_MANAGED_RUNTIME_ENV]: '1',
      }),
    ).toBe('managed');
    expect(
      resolveAcpChannelFallback({
        [QWEN_CODE_SERVE_ENV]: '1',
        [QWEN_CODE_DESKTOP_ENV]: '1',
        [QWEN_CODE_MANAGED_RUNTIME_ENV]: '1',
      }),
    ).toBe('managed');
  });

  // 【補足】マーカーは値が厳密に '1' のときだけ有効。空文字・'0'・'false' は「未設定」と同じ扱いで ACP に戻ることを確認する。
  it.each(['', '0', 'false'])('ignores marker value %j', (value) => {
    expect(
      resolveAcpChannelFallback({
        [QWEN_CODE_SERVE_ENV]: value,
        [QWEN_CODE_DESKTOP_ENV]: value,
        [QWEN_CODE_MANAGED_RUNTIME_ENV]: value,
      }),
    ).toBe('ACP');
  });
});
