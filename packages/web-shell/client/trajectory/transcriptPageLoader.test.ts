/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createTrajectoryPageLoader,
  trajectoryLoaderIdentity,
} from './transcriptPageLoader';
import type { TrajectoryTranscriptClient } from './transcriptPageLoader';

// 【補足】このファイルの役割: trajectory/transcriptPageLoader.ts の createTrajectoryPageLoader() を検証する。
// この関数は、デーモンクライアントの getSessionTranscriptPage（`GET /session/:id/transcript` のページ取得）を包んだ
// 「ページ読み込み関数」を返す。トラジェクトリのウィンドウ管理フック（useTrajectoryWindow.ts）がこれを使い、
// 最新ページから過去へとカーソルでさかのぼって読み込む。
// 同じ（クライアント, セッション, scope）の組には同じ関数インスタンスを返す（キャッシュ）ので、
// フック側が依存配列の変化と誤認して再取得するのを防げる。

// 【補足】呼び出し引数を記録し、常に空ページを返すスタブ（偽物）のクライアント。
function stubClient() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const client: TrajectoryTranscriptClient = {
    getSessionTranscriptPage: vi.fn(async (sessionId, opts) => {
      calls.push([sessionId, opts as Record<string, unknown>]);
      return { events: [], hasMore: false };
    }),
  };
  return { client, calls };
}

describe('createTrajectoryPageLoader', () => {
  // 【補足】同じセッション ID でもワークスペース scope が違えば別のローダーになり、trajectoryLoaderIdentity で
  // ローダーがどのセッション・scope のものかを取り出せる（scope 未指定なら undefined）。
  it('isolates cached loader identity by workspace scope', () => {
    const { client } = stubClient();
    const first = createTrajectoryPageLoader(client, 's', 'workspace:a');
    expect(createTrajectoryPageLoader(client, 's', 'workspace:a')).toBe(first);
    expect(createTrajectoryPageLoader(client, 's', 'workspace:b')).not.toBe(
      first,
    );
    expect(trajectoryLoaderIdentity(first)).toEqual({
      sessionId: 's',
      scope: 'workspace:a',
    });
    expect(
      trajectoryLoaderIdentity(createTrajectoryPageLoader(client, 's'))?.scope,
    ).toBeUndefined();
  });

  // 【補足】カーソル無しの初回読み込みは direction: 'backward'（最新から過去へ）で要求する。
  it('reads the newest page first', async () => {
    const { client, calls } = stubClient();

    await createTrajectoryPageLoader(client, 's-1')({ limit: 100 });

    expect(calls).toEqual([['s-1', { direction: 'backward', limit: 100 }]]);
  });

  it('walks back by the cursor a previous page handed out', async () => {
    const { client, calls } = stubClient();

    await createTrajectoryPageLoader(
      client,
      's-1',
    )({
      limit: 100,
      cursor: 'older-1',
    });

    // The cursor carries the direction; the daemon rejects both together.
    // カーソル自体が方向の情報を持っており、デーモンはカーソルと direction の同時指定を拒否する。
    expect(calls).toEqual([['s-1', { cursor: 'older-1', limit: 100 }]]);
  });

  it('never asks for the summary projection', async () => {
    const { client, calls } = stubClient();

    await createTrajectoryPageLoader(client, 's-1')({ limit: 100 });

    // Summary rewrites the event stream that the timing frames sit in.
    // 要約（summary）表示は、計測フレームが置かれているイベント列そのものを書き換えてしまう。
    // 【補足】そのため compactedReplayMode（圧縮リプレイ）を指定せず、生のイベント列を取得する。
    expect(calls[0]![1]).not.toHaveProperty('compactedReplayMode');
  });

  it('returns one loader per session so the window hook does not refetch', () => {
    const { client } = stubClient();

    const first = createTrajectoryPageLoader(client, 's-1');
    expect(createTrajectoryPageLoader(client, 's-1')).toBe(first);
    expect(createTrajectoryPageLoader(client, 's-2')).not.toBe(first);
  });

  // 【補足】キャッシュはクライアント単位でも分かれる（別のデーモン接続のローダーを使い回さない）。
  it('keeps loaders of different clients apart', () => {
    const a = stubClient().client;
    const b = stubClient().client;

    expect(createTrajectoryPageLoader(a, 's-1')).not.toBe(
      createTrajectoryPageLoader(b, 's-1'),
    );
  });
});
