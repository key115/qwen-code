/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createChannelRestoreFailures,
  type ChannelRestoreFailure,
} from './channel-restore-failures.js';

// 【補足】このファイルの役割: ./channel-restore-failures.ts（チャネル復元失敗のインメモリ記録）のユニットテスト。
// デーモン起動時に `serve.channels` のチャネルを起動できなかった理由を、管理 API
// （./channel-management-service.ts 経由）で見せるためのストアが、
//  - ワークスペース×チャネル単位で記録・上書きされること
//  - 秘密情報のマスクと長さ制限がかかること
//  - stale（もう意味のない）記録は隠すが消さないこと
//  - 個別／全件クリアできること
// を確認する。

// 【補足】比較用に「ワークスペース:チャネル」の文字列キーへ変換するヘルパー。
const key = (failure: ChannelRestoreFailure) =>
  `${failure.workspaceCwd}:${failure.channel}`;

describe('createChannelRestoreFailures', () => {
  // 【補足】同じチャネル名 'bot' でもワークスペースが違えば別の記録になり、list() は記録順で返ることを確認。
  it('records failures per workspace and channel', () => {
    const failures = createChannelRestoreFailures();
    failures.record([
      { workspaceCwd: '/ws/a', channel: 'bot', message: 'timed out' },
      { workspaceCwd: '/ws/b', channel: 'bot', message: 'no' },
    ]);

    expect(failures.get('/ws/a', 'bot')).toEqual({
      workspaceCwd: '/ws/a',
      channel: 'bot',
      message: 'timed out',
    });
    expect(failures.list().map(key)).toEqual(['/ws/a:bot', '/ws/b:bot']);
  });

  // 【補足】再起動などで同じチャネルが再び失敗したら、古い記録を残さず最新の理由で置き換える。
  it('replaces an earlier failure of the same channel', () => {
    const failures = createChannelRestoreFailures();
    failures.record([
      { workspaceCwd: '/ws/a', channel: 'bot', message: 'one' },
    ]);
    failures.record([
      { workspaceCwd: '/ws/a', channel: 'bot', message: 'two' },
    ]);

    expect(failures.list()).toEqual([
      expect.objectContaining({ message: 'two' }),
    ]);
  });

  // 【補足】失敗メッセージは HTTP で外部に返されるため、
  //  1. `Authorization: Bearer <トークン>` のような認証情報がマスクされる
  //  2. ANSI エスケープシーケンス（\u001b[31m = 端末の色指定）が除去される
  //  3. 2000 文字超の長文が 512 文字以内に切り詰められる
  // ことを確認する。末尾の `!` は TypeScript の非 null アサーション（undefined でないとコンパイラに伝える）。
  it('redacts credentials and bounds the text it will serve', () => {
    const failures = createChannelRestoreFailures();
    failures.record([
      {
        workspaceCwd: '/ws/a',
        channel: 'bot',
        message: `rejected Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 \u001b[31m${'x'.repeat(2000)}`,
      },
    ]);

    const message = failures.get('/ws/a', 'bot')!.message;
    expect(message).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
    expect(message).not.toContain('\u001b');
    expect(message.length).toBeLessThanOrEqual(512);
  });

  // 【補足】isStale 判定関数（本番では ./run-qwen-serve.ts が「チャネルが既に起動済み」や
  // 「ワークスペースが消えた」を判定する関数を渡す）が true を返す記録は、get() と list() の両方から見えなくなる。
  // ここでは Set `stale` を外部状態の代わりに使い、状態を変えて結果が追従することを確かめる。
  it('hides a record that went stale, on both read paths, without deleting it', () => {
    const stale = new Set<string>();
    const failures = createChannelRestoreFailures({
      isStale: (failure) => stale.has(key(failure)),
    });
    failures.record([
      { workspaceCwd: '/ws/a', channel: 'x', message: 'm' },
      { workspaceCwd: '/ws/a', channel: 'y', message: 'm' },
      { workspaceCwd: '/ws/b', channel: 'x', message: 'm' },
    ]);

    stale.add('/ws/a:x');
    expect(failures.get('/ws/a', 'x')).toBeUndefined();
    expect(failures.list().map(key)).toEqual(['/ws/a:y', '/ws/b:x']);

    // Filtered, not deleted. The predicate reads live state that can dip —
    // a workspace is briefly absent from the registry while its runtime is
    // replaced — and a dip must not destroy a failure that is still true.
    //
    // 日本語
    // 削除ではなくフィルタ（絞り込み）するだけ。判定関数は一時的に揺らぐことがある生の状態を読む
    // （ランタイムの差し替え中、ワークスペースが一瞬レジストリから消える等）。その一時的な揺らぎで、
    // まだ有効な失敗記録を消してはならない。
    stale.clear();
    expect(failures.get('/ws/a', 'x')).toMatchObject({ message: 'm' });
    expect(failures.list().map(key)).toEqual(['/ws/a:x', '/ws/a:y', '/ws/b:x']);
  });

  // 【補足】clear(ws, ch) は該当 1 件だけ、clearAll() は全件を消す（チャネル再起動成功時やデーモン停止時の想定）。
  it('clears one channel or everything', () => {
    const failures = createChannelRestoreFailures();
    failures.record([
      { workspaceCwd: '/ws/a', channel: 'x', message: 'm' },
      { workspaceCwd: '/ws/a', channel: 'y', message: 'm' },
      { workspaceCwd: '/ws/b', channel: 'x', message: 'm' },
    ]);

    failures.clear('/ws/a', 'x');
    expect(failures.list().map(key)).toEqual(['/ws/a:y', '/ws/b:x']);

    failures.clearAll();
    expect(failures.list()).toEqual([]);
  });
});
