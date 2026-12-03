/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import { createThreadsHttpApi } from './threads-api';

// 【補足】このファイルの役割: Agents ページ用のデーモン API クライアント createThreadsHttpApi()（./threads-api.ts、
// ./agents-route.tsx から使われる）のうち、時間のかかる 2 つの呼び出しのタイムアウト設定を検証する。
// SDK の既定タイムアウト（30 秒）で打ち切ると、サーバー側では成功している（参加トークンを消費済みの）処理が
// クライアントでは失敗と表示されてしまうため、呼び出し側で十分長い AbortSignal.timeout() を渡している。
// vi.spyOn(AbortSignal, 'timeout') で、どの長さのタイムアウトが作られたかを記録する。
// requestRest の第 3 引数 0 は、【推測】SDK 側の既定タイムアウトを使わない（呼び出し側のシグナルに任せる）指定。

afterEach(() => {
  vi.restoreAllMocks();
});

// 【補足】リモート接続（hosts/remote-connect）は 120 秒のタイムアウトを呼び出し側で設定し、ワークスペースパスを URL エンコードすること。
it("leaves remote-connect's deadline to the caller so it outlasts the server's two legs", async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const client = new DaemonClient({ baseUrl: 'https://daemon' });
  const requestRest = vi
    .spyOn(client, 'requestRest')
    .mockResolvedValue(Response.json({ ok: true }));
  const api = createThreadsHttpApi(
    'https://daemon',
    undefined,
    '/repo a',
    client,
  );
  try {
    await api.connectRemoteHost!({
      remoteUrl: 'https://remote.example',
      remoteToken: 'remote-secret',
      remoteCwd: '/remote/repo',
      serverUrl: 'https://daemon',
      allowHttp: false,
    });
    expect(requestRest).toHaveBeenCalledWith(
      '/workspaces/%2Frepo%20a/agent/hosts/remote-connect',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      0,
    );
    // Longer than the coordinator's 20 s and 90 s remote legs together.
    // コーディネーター側の 2 段階のリモート処理（20 秒と 90 秒）を合わせたより長い。
    expect(timeout).toHaveBeenCalledWith(120_000);
  } finally {
    client.dispose();
  }
});

// 【補足】コーディネーターへの参加（hosts/connect）は 90 秒のタイムアウトを呼び出し側で設定すること。
it("leaves a join's deadline to the caller so it outlasts enrollment and the save", async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const client = new DaemonClient({ baseUrl: 'https://daemon' });
  const requestRest = vi
    .spyOn(client, 'requestRest')
    .mockResolvedValue(Response.json({ connected: true }));
  const api = createThreadsHttpApi(
    'https://daemon',
    undefined,
    '/repo a',
    client,
  );
  try {
    await api.joinCoordinator!({
      serverUrl: 'https://coordinator.example',
      workspaceId: 'ws_1',
      enrollmentToken: 'join-secret',
      allowHttp: false,
    });
    expect(requestRest).toHaveBeenCalledWith(
      '/workspaces/%2Frepo%20a/agent/hosts/connect',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
      0,
    );
    // Longer than the probes, enrollment, the heartbeats and the save.
    // プログラムの調査、登録、ハートビート、接続の保存を合わせたより長い。
    expect(timeout).toHaveBeenCalledWith(90_000);
  } finally {
    client.dispose();
  }
});
