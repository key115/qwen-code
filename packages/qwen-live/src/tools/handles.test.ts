/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HandleRegistry } from './handles.js';
import type { JobRecord } from './handles.js';
import type { BackendHandle } from '../adaptor/types.js';

// 【補足】このファイルの役割: src/tools/handles.ts の HandleRegistry のテスト。
// HandleRegistry は音声モデル向けの短いハンドル（session_N / job_N / asset_N）と、実際の
// バックエンド識別子（アダプター名＋セッション ID、jobRef = バックエンド側の相関 ID、画像パス）とを
// 双方向に対応付ける。orchestrator/live-session.ts がツール引数の解決やイベントの逆引きに使う。
// 番号の採番・空白の trim・重複防止・バックエンド間での衝突回避・上限付きの保持を検証する。

// 【補足】BackendHandle（id ＋ adaptor 名）を作るヘルパー。adaptor 既定値は 'qwen-code'。
function backend(id: string, adaptor = 'qwen-code'): BackendHandle {
  return { id, adaptor };
}

// 【補足】createdAt の値を固定するため、偽タイマーで現在時刻を 1_000_000 ms に固定する。
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HandleRegistry sessions', () => {
  // 【補足】同じバックエンドセッションには何度呼んでも同じ session_N を返す（冪等）。
  it('returns the same handle for the same backend session (idempotent)', () => {
    const registry = new HandleRegistry();

    const first = registry.session(backend('abc'));
    const again = registry.session(backend('abc'));

    expect(first).toBe('session_1');
    expect(again).toBe(first);
  });

  // 【補足】異なるバックエンドには連番を振る。キーは「アダプター名＋ID」の組。
  it('assigns incrementing handles to distinct backends', () => {
    const registry = new HandleRegistry();

    expect(registry.session(backend('abc'))).toBe('session_1');
    expect(registry.session(backend('def'))).toBe('session_2');
    // Same id under a different adaptor is a different backend.
    // ID が同じでもアダプターが違えば別のバックエンドとして扱う。
    expect(registry.session(backend('abc', 'acp'))).toBe('session_3');
  });

  // 【補足】モデルが前後に空白を付けたハンドルを渡しても解決できること。未知のハンドルは undefined。
  it('resolves session handles with surrounding whitespace trimmed', () => {
    const registry = new HandleRegistry();
    const handle = registry.session(backend('abc'));

    expect(registry.resolveSession(` ${handle} `)).toEqual(backend('abc'));
    expect(registry.resolveSession('session_99')).toBeUndefined();
  });
});

describe('HandleRegistry jobs', () => {
  // 【補足】bindJoinedJob() の検証。handoff 直後は jobRef 不明の仮ジョブ（placeholder, job_2）を作り、
  // 後でバックエンドが「この指示は実行中ターン 'active' に合流した」と通知してくる。そのとき:
  // 1. 仮ジョブのハンドルは既存ジョブ（original, job_1）を指す別名になり、新ジョブは増やさない。
  //    モデルには既に job_2 を伝えているので、そのハンドルも引き続き使えることが重要。
  // 2. 同じ通知の再送は同じ結果（冪等）、別の jobRef への付け替えは拒否（undefined）。
  // 3. 既存ジョブが無い jobRef（'external'）なら、そのジョブ自身に jobRef を設定する。
  // 仮ジョブの state が accepted / interrupted のどちらでも同じ動きであることを確認する。
  it.each(['accepted', 'interrupted'] as const)(
    'binds exact joined refs and retains promised aliases from %s without minting another job',
    (state) => {
      const registry = new HandleRegistry();
      const original = registry.createJob({
        sessionHandle: 'session_1',
        backend: backend('abc'),
        jobRef: 'active',
        task: 'Original',
      });
      const placeholder = registry.createJob({
        sessionHandle: 'session_1',
        backend: backend('abc'),
        task: 'Joined instruction',
      });
      placeholder.state = state;
      expect(
        registry.bindJoinedJob(placeholder.jobHandle, backend('abc'), 'active'),
      ).toBe(original);
      expect(registry.resolveJob(placeholder.jobHandle)).toBe(original);
      expect(
        registry.bindJoinedJob(placeholder.jobHandle, backend('abc'), 'active'),
      ).toBe(original);
      expect(
        registry.bindJoinedJob(
          placeholder.jobHandle,
          backend('abc'),
          'different',
        ),
      ).toBeUndefined();
      expect(registry.jobByRef(backend('abc'), 'different')).toBeUndefined();
      const independent = registry.createJob({
        sessionHandle: 'session_1',
        backend: backend('abc'),
        task: 'External join',
      });
      expect(
        registry.bindJoinedJob(
          independent.jobHandle,
          backend('abc'),
          'external',
        ),
      ).toBe(independent);
      expect(registry.jobByRef(backend('abc'), 'external')).toBe(independent);
    },
  );

  // 【補足】別セッション・別バックエンドが所有している jobRef を横取りしないこと。
  // 合流通知が別バックエンドから来た場合も拒否し、仮ジョブは元の状態のまま残す。
  it('does not steal a joined ref owned by another session or backend', () => {
    const registry = new HandleRegistry();
    const foreign = registry.createJob({
      sessionHandle: 'session_2',
      backend: backend('foreign'),
      jobRef: 'owned',
      task: 'Foreign',
    });
    const pending = registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      task: 'Waiting',
    });
    expect(
      registry.bindJoinedJob(pending.jobHandle, backend('abc'), 'owned'),
    ).toBeUndefined();
    expect(
      registry.bindJoinedJob(
        pending.jobHandle,
        backend('abc', 'other'),
        'free',
      ),
    ).toBeUndefined();
    expect(registry.resolveJob(pending.jobHandle)).toBe(pending);
    expect(pending.jobRef).toBeUndefined();
    expect(registry.jobByRef(backend('foreign'), 'owned')).toBe(foreign);
  });

  // 【補足】createJob() は job_1, job_2 … と連番で採番し、初期状態は 'accepted'。
  it('creates jobs with incrementing handles and accepted state', () => {
    const registry = new HandleRegistry();
    const sessionHandle = registry.session(backend('abc'));

    const job = registry.createJob({
      sessionHandle,
      backend: backend('abc'),
      jobRef: 'prompt-1',
      task: 'run the tests',
    });

    expect(job).toEqual({
      jobHandle: 'job_1',
      sessionHandle,
      backend: backend('abc'),
      jobRef: 'prompt-1',
      state: 'accepted',
      task: 'run the tests',
      createdAt: 1_000_000,
    });
    expect(
      registry.createJob({
        sessionHandle,
        backend: backend('abc'),
        task: 'another task',
      }).jobHandle,
    ).toBe('job_2');
  });

  // 【補足】jobRef 未指定なら jobRef: undefined を持たせず、プロパティ自体を作らない
  // （'jobRef' in job が false）。toEqual での比較や JSON 化で差が出ないようにするため。
  it('omits jobRef when none was supplied', () => {
    const registry = new HandleRegistry();
    const job = registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      task: 'no ref',
    });

    expect('jobRef' in job).toBe(false);
    expect(registry.jobByRef(backend('abc'), 'prompt-x')).toBeUndefined();
  });

  // 【補足】既知の jobRef で createJob() されたら新規作成せず既存記録を返す（job_2 は作られない）。
  it('returns the existing record instead of minting a duplicate for a known jobRef', () => {
    const registry = new HandleRegistry();
    const first = registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      jobRef: 'prompt-1',
      task: 'original task',
    });
    first.state = 'running';

    // A steer that joined the running turn reports the SAME jobRef: the
    // registry must not orphan the running job behind a second record.
    // 実行中ターンに合流したステア（steer、追加指示）は同じ jobRef を報告してくる。
    // 登録簿は 2 つ目の記録を作って、実行中のジョブを孤立させてはならない。
    const again = registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      jobRef: 'prompt-1',
      task: 'joined instruction',
    });

    expect(again).toBe(first);
    expect(again.jobHandle).toBe('job_1');
    expect(registry.resolveJob('job_2')).toBeUndefined();
    expect(registry.activeJobForSession('session_1')).toBe(first);

    first.state = 'done';
    expect(registry.activeJobForSession('session_1')).toBeUndefined();
  });

  it('scopes jobRefs by owning adaptor — identical refs never collide across backends', () => {
    // jobRefs are adaptor-local (serve mints prompt UUIDs, an ACP adaptor
    // counts turn-1, turn-2): the owning adaptor must scope the lookup key.
    // jobRef はアダプター内でしか一意でない（serve はプロンプトの UUID を採番し、ACP アダプターは
    // turn-1, turn-2 と数える）。そのため検索キーは所有アダプターで区切る必要がある。
    const registry = new HandleRegistry();
    const serveJob = registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      jobRef: 'turn-1',
      task: 'serve task',
    });
    const acpJob = registry.createJob({
      sessionHandle: 'session_2',
      backend: backend('x', 'acp'),
      jobRef: 'turn-1',
      task: 'acp task',
    });

    expect(acpJob).not.toBe(serveJob);
    expect(acpJob.jobHandle).toBe('job_2');
    // Each backend's lookup resolves to its own record…
    // 各バックエンドの検索はそれぞれ自分の記録に解決される…
    expect(registry.jobByRef(backend('abc'), 'turn-1')).toBe(serveJob);
    expect(registry.jobByRef(backend('x', 'acp'), 'turn-1')).toBe(acpJob);
    // …and the same jobRef under an unknown backend is simply unknown.
    // …そして未知のバックエンドでの同じ jobRef は、単に見つからない扱いになる。
    expect(registry.jobByRef(backend('x', 'other'), 'turn-1')).toBeUndefined();
  });

  // 【補足】ジョブはハンドル（前後空白は trim）でも、バックエンド＋jobRef でも引けること。
  it('resolves jobs by trimmed handle and by backend jobRef', () => {
    const registry = new HandleRegistry();
    const job = registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      jobRef: 'prompt-7',
      task: 'build',
    });

    expect(registry.resolveJob(` ${job.jobHandle} `)).toBe(job);
    expect(registry.resolveJob('job_99')).toBeUndefined();
    expect(registry.jobByRef(backend('abc'), 'prompt-7')).toBe(job);
    expect(registry.jobByRef(backend('abc'), 'prompt-8')).toBeUndefined();
  });

  // 【補足】activeJobForSession() は、そのセッションの未終了ジョブのうち最新のものを返す。
  // done / failed / cancelled は終了扱いで除外。偽タイマーで 1 秒ずつ進めて createdAt に差を付けている。
  it('picks the newest non-terminal job as the active job for a session', () => {
    const registry = new HandleRegistry();
    const create = (task: string): JobRecord => {
      vi.advanceTimersByTime(1_000);
      return registry.createJob({
        sessionHandle: 'session_1',
        backend: backend('abc'),
        task,
      });
    };

    const older = create('older');
    const newer = create('newer');
    expect(registry.activeJobForSession('session_1')?.task).toBe('newer');

    newer.state = 'done';
    expect(registry.activeJobForSession('session_1')?.task).toBe('older');

    older.state = 'failed';
    expect(registry.activeJobForSession('session_1')).toBeUndefined();

    const cancelled = create('cancelled one');
    cancelled.state = 'cancelled';
    expect(registry.activeJobForSession('session_1')).toBeUndefined();

    const running = create('running one');
    running.state = 'running';
    expect(registry.activeJobForSession('session_1')).toBe(running);
  });

  // 【補足】別セッションのジョブは返さない。
  it('scopes the active job lookup to the requested session', () => {
    const registry = new HandleRegistry();
    registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      task: 'for session 1',
    });

    expect(registry.activeJobForSession('session_2')).toBeUndefined();
  });

  // 【補足】バックエンドがアイドルになったのに完了通知が来ていない実行中ジョブは、成功とみなさず
  // 'interrupted' にして返す（結果不明を「完了」と誤報しないため）。2 回目の呼び出しでは対象なし。
  it('retires unknown idle outcomes as interrupted instead of successful', () => {
    const registry = new HandleRegistry();
    const job = registry.createJob({
      sessionHandle: 'session_1',
      backend: backend('abc'),
      task: 'Task',
    });
    job.state = 'running';
    expect(registry.reconcileIdleSession('session_1')).toEqual([job]);
    expect(job.state).toBe('interrupted');
    expect(registry.activeJobForSession('session_1')).toBeUndefined();
    expect(registry.reconcileIdleSession('session_1')).toEqual([]);
  });
});

describe('HandleRegistry assets', () => {
  // 【補足】画像などの asset を登録すると asset_N が振られ、trim したハンドルで引ける。
  it('registers assets and resolves trimmed handles', () => {
    const registry = new HandleRegistry();
    const asset = registry.registerAsset({
      path: '/tmp/shot.png',
      mimeType: 'image/png',
    });

    expect(asset.assetHandle).toBe('asset_1');
    expect(registry.resolveAsset(' asset_1 ')).toBe(asset);
  });

  // 【補足】asset は最大 32 件で、超えたら古い順に捨てる（一時ファイルの参照を無制限に溜めないため）。
  it('keeps at most 32 assets, evicting the oldest first', () => {
    const registry = new HandleRegistry();
    for (let index = 1; index <= 33; index++) {
      registry.registerAsset({
        path: `/tmp/shot-${index}.png`,
        mimeType: 'image/png',
      });
    }

    expect(registry.resolveAsset('asset_1')).toBeUndefined();
    expect(registry.resolveAsset('asset_2')?.path).toBe('/tmp/shot-2.png');
    expect(registry.resolveAsset('asset_33')?.path).toBe('/tmp/shot-33.png');

    registry.registerAsset({ path: '/tmp/shot-34.png', mimeType: 'image/png' });
    expect(registry.resolveAsset('asset_2')).toBeUndefined();
    expect(registry.resolveAsset('asset_3')).toBeDefined();
  });
});
