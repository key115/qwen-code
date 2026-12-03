/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChannelQrLoginHandlers } from '@qwen-code/channel-base';

// 【補足】このファイルの役割: ./channel-management-service.ts の QR ログイン（startQrLogin）で、
// ログイン成功時に得た認証情報（appID / appSecret）を設定ストアへ保存（persist）する部分のテスト。
// QQ ボットのように「QR コードをスマホで読み取ると認証情報が発行される」チャネルを想定している。
// 主な検証点:
//  - secret 種別の値は config ではなく secrets 経由で保存する（2 回目のバインドが失敗したバグの回帰防止）
//  - 他ワークスペースのチャネルには書き込まない（開始時と、保存直前の再確認の両方）
//  - 起動中のワーカーは保存後に再読み込みして新しい認証情報を使わせる
// 設定ストアやワーカーマネージャーは vi.fn で作ったフェイクに置き換え、ファイルやプロセスは触らない。

// 【補足】vi.hoisted() で作ったモックは、ファイル先頭へ巻き上げられる vi.mock() のファクトリからも参照できる。
// チャネルプラグインのレジストリ（getPlugin）を差し替え、QQ チャネルのプラグイン定義をテストから注入する。
const { mockGetPlugin } = vi.hoisted(() => ({ mockGetPlugin: vi.fn() }));

vi.mock('../commands/channel/channel-registry.js', () => ({
  getPlugin: mockGetPlugin,
}));

import { createChannelManagementService } from './channel-management-service.js';

const WORKSPACE = '/tmp/qq-persist-workspace';

// 【補足】プラグインの qrLogin.start() に渡されたコールバック群（onSuccess など）を保存しておく変数。
// テストは captured!.onSuccess(...) を呼ぶことで「ユーザーが QR を読み取り、ログインに成功した」状況を再現する。
let captured: ChannelQrLoginHandlers | undefined;

/** A channel that already holds a credential — the state every bind leaves. （既に認証情報を持つチャネル。どのバインドの後もこの状態になる） */
// 【補足】テスト用の環境一式を組み立てる。
//  - persisted: 設定ストアの中身（snapshot() が返す）。upsert で書き換わる
//  - upsert: 設定の追加・更新のフェイク。secrets の replace/clear を反映して revision を進める
//  - manager: ワーカーマネージャーのフェイク。committed=true なら 'bot' が起動中として振る舞う
//  - opts.foreignCwd: チャネルの cwd を別ワークスペースにする（所有権違反のケース）
//  - repointToForeignWorkspace: テスト途中で cwd を別ワークスペースへ書き換える（並行保存の模擬）
// `as never` は複雑なインターフェース型を満たす完全なフェイクを書かずに渡すための型キャスト（テスト専用の手抜き）。
function setup(opts?: { foreignCwd?: boolean; committed?: boolean }) {
  let persisted = {
    revision: 'rev-1',
    channels: {
      bot: {
        type: 'qq',
        appID: 'app-old',
        // The stored snapshot resolves secret references to literals, so this
        // is what persist sees even when the operator used an env reference.
        // （保存済みスナップショットは秘密情報の参照をリテラル値に解決済みなので、オペレーターが
        // 環境変数参照を使っていても、persist から見えるのはこの値になる）
        appSecret: 'secret-old',
        ...(opts?.foreignCwd ? { cwd: '/tmp/other-project' } : {}),
      },
    } as Record<string, Record<string, unknown>>,
    startupNames: (opts?.committed ? ['bot'] : []) as string[],
  };
  const upsert = vi.fn(async (name: string, request: never) => {
    const body = request as unknown as {
      config: Record<string, unknown>;
      secrets?: Record<string, { operation: string; value?: string }>;
    };
    const next = { ...body.config };
    for (const [key, update] of Object.entries(body.secrets ?? {})) {
      if (update.operation === 'replace') next[key] = update.value;
      if (update.operation === 'clear') delete next[key];
    }
    persisted = {
      revision: 'rev-2',
      channels: { ...persisted.channels, [name]: next },
      startupNames: persisted.startupNames,
    };
    return persisted;
  });
  const reloadWorkspace = vi.fn(async () => ({
    enabled: true,
    state: 'running' as const,
    channels: ['bot'],
  }));
  const service = createChannelManagementService({
    workspaceCwd: WORKSPACE,
    store: {
      snapshot: () => persisted,
      upsert,
      remove: vi.fn(),
      setStartupNames: vi.fn(),
    } as never,
    manager: {
      committedChannelNames: vi.fn(() => (opts?.committed ? ['bot'] : [])),
      state: vi.fn(() => ({
        enabled: Boolean(opts?.committed),
        selection: opts?.committed
          ? { mode: 'names' as const, names: ['bot'] }
          : null,
        transition: 'idle' as const,
        workers: opts?.committed
          ? [
              {
                enabled: true,
                state: 'running' as const,
                channels: ['bot'],
                workspaceCwd: WORKSPACE,
              },
            ]
          : [],
      })),
      listChannelRuntimes: vi.fn(async () => []),
      setChannelEnabled: vi.fn(async () => {}),
      reload: vi.fn(async () => ({
        enabled: true,
        state: 'running' as const,
        channels: [],
      })),
      reloadWorkspace,
    } as never,
    loadChannelsConfig: vi.fn(() => ({})),
  });
  const repointToForeignWorkspace = () => {
    persisted = {
      ...persisted,
      channels: {
        ...persisted.channels,
        bot: { ...persisted.channels['bot']!, cwd: '/tmp/other-project' },
      },
    };
  };
  return {
    service,
    upsert,
    reloadWorkspace,
    repointToForeignWorkspace,
    stored: () => persisted.channels['bot']!,
  };
}

// 【補足】setImmediate で 1 回分イベントループを回し、onSuccess から始まる非同期の保存処理を進める。
// 処理段数が多いテストでは flush() を 2 回呼んでいる。
const flush = () => new Promise((resolve) => setImmediate(resolve));

// 【補足】各テスト前に、appID（文字列）と appSecret（secret 種別）の 2 フィールドを持ち、QR ログインに
// 対応した QQ プラグインを返すようモックを初期化する。start() は渡されたハンドラを captured に保存する。
beforeEach(() => {
  captured = undefined;
  mockGetPlugin.mockReset();
  mockGetPlugin.mockResolvedValue({
    channelType: 'qq',
    management: {
      fields: [
        { key: 'appID', label: 'App ID', kind: 'string' },
        { key: 'appSecret', label: 'App Secret', kind: 'secret' },
      ],
      qrLogin: {
        start: (handlers: ChannelQrLoginHandlers) => {
          captured = handlers;
          return () => {};
        },
      },
    },
  });
});

describe('QR login credential persistence', () => {
  // 【補足】upsert に渡るリクエストで、appSecret が config に含まれず secrets に { operation: 'replace' } として
  // 入り、appID は config に入ることを確認する。ログイン状態も 'succeeded' になる。
  it('never resubmits a secret-kind key inside config', async () => {
    const h = setup();
    const { view } = await h.service.startQrLogin('bot');
    captured!.onSuccess({ appID: 'app-new', appSecret: 'secret-new' });
    await flush();

    expect(h.upsert).toHaveBeenCalledOnce();
    const body = h.upsert.mock.calls[0]![1] as unknown as {
      config: Record<string, unknown>;
      secrets: Record<string, { operation: string; value?: string }>;
    };
    // The store rejects any secret-kind config key, so leaking it here is what
    // made a second bind impossible.
    // （ストアは secret 種別のキーを config に含む要求をすべて拒否する。ここで漏れていたことが、
    // 2 回目のバインドを不可能にしていた原因だった）
    expect(body.config).not.toHaveProperty('appSecret');
    expect(body.config['appID']).toBe('app-new');
    expect(body.secrets['appSecret']).toEqual({
      operation: 'replace',
      value: 'secret-new',
    });
    expect(h.service.qrLoginState(view.loginId)?.status).toBe('succeeded');
  });

  // 【補足】上記バグの回帰テスト。QR ログインを 2 回続けて行い、2 回目もエラーなく成功して
  // 認証情報が新しい値（app-2 / secret-2）に置き換わることを確認する。
  it('re-binds a channel that already holds a credential', async () => {
    const h = setup();
    const first = await h.service.startQrLogin('bot');
    captured!.onSuccess({ appID: 'app-1', appSecret: 'secret-1' });
    await flush();
    expect(h.service.qrLoginState(first.view.loginId)?.status).toBe(
      'succeeded',
    );
    expect(h.stored()['appSecret']).toBe('secret-1');

    const second = await h.service.startQrLogin('bot');
    captured!.onSuccess({ appID: 'app-2', appSecret: 'secret-2' });
    await flush();
    const state = h.service.qrLoginState(second.view.loginId)!;
    expect(state.status).toBe('succeeded');
    expect(state.error).toBeUndefined();
    expect(h.stored()['appSecret']).toBe('secret-2');
    expect(h.stored()['appID']).toBe('app-2');
  });

  // 【補足】チャネルの cwd が別ワークスペースなら、ログイン開始の時点で channel_workspace_mismatch で拒否する。
  // rejects.toMatchObject は「Promise が reject され、そのエラーが指定プロパティを持つ」ことの検証。
  it('refuses to start a login for a channel owned by another workspace', async () => {
    const h = setup({ foreignCwd: true });
    await expect(h.service.startQrLogin('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('refuses to persist when ownership changed after the login started', async () => {
    const h = setup();
    const { view } = await h.service.startQrLogin('bot');
    // A concurrent save repoints the entry at another workspace while the
    // operator is still scanning. The write must not follow it there.
    // Repoint during the descriptor import, i.e. after persist's outer read
    // and before it enters the mutation lane. Only the in-lane re-check can
    // catch this window.
    //
    // 日本語
    // オペレーターが QR を読み取っている最中に、並行した保存がこのエントリを別ワークスペースへ付け替える。
    // 書き込みはそれに追従して（別ワークスペースのチャネルへ）書いてはならない。
    // 付け替えはディスクリプター（プラグイン定義）の import 中、つまり persist の外側での読み取りの後、
    // ミューテーションレーン（変更処理を直列化する待ち行列）に入る前に行う。この隙間を検出できるのは
    // レーン内での再確認だけである。
    // 【補足】getPlugin のモックの中で repointToForeignWorkspace() を呼ぶことで、そのタイミングを正確に作っている。
    // 'attacker' という値は、悪意ある／意図しない認証情報が他ワークスペースへ書かれる状況を表している。
    mockGetPlugin.mockImplementation(async () => {
      h.repointToForeignWorkspace();
      return {
        channelType: 'qq',
        management: {
          fields: [
            { key: 'appID', label: 'App ID', kind: 'string' },
            { key: 'appSecret', label: 'App Secret', kind: 'secret' },
          ],
        },
      };
    });
    captured!.onSuccess({ appID: 'attacker', appSecret: 'attacker-secret' });
    await flush();
    await flush();
    const state = h.service.qrLoginState(view.loginId)!;
    expect(state.status).toBe('failed');
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.stored()['appSecret']).toBe('secret-old');
  });

  // 【補足】チャネルがこのワークスペースで起動対象（committed）なら、保存後に reloadWorkspace(WORKSPACE, 'bot')
  // でワーカーを再読み込みさせる。
  it('reloads the running worker after a successful bind', async () => {
    const h = setup({ committed: true });
    const { view } = await h.service.startQrLogin('bot');
    captured!.onSuccess({ appID: 'app-new', appSecret: 'secret-new' });
    await flush();
    await flush();
    expect(h.service.qrLoginState(view.loginId)?.status).toBe('succeeded');
    // Without this the worker keeps authenticating as the previous bot.
    // （これが無いと、ワーカーは以前のボットの認証情報で認証し続けてしまう）
    expect(h.reloadWorkspace).toHaveBeenCalledWith(WORKSPACE, 'bot');
  });

  // 【補足】起動対象でないチャネルは保存のみで、不要なワーカー再読み込みは行わない。
  it('does not reload when the channel is not committed to this workspace', async () => {
    const h = setup();
    await h.service.startQrLogin('bot');
    captured!.onSuccess({ appID: 'a', appSecret: 's' });
    await flush();
    await flush();
    expect(h.reloadWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】設定に存在しないチャネル名は channel_qr_login_channel_missing で拒否する。
  it('refuses to bind a channel that was never saved', async () => {
    const h = setup();
    await expect(h.service.startQrLogin('absent')).rejects.toMatchObject({
      code: 'channel_qr_login_channel_missing',
    });
  });

  // 【補足】プラグインが management.qrLogin を持たない（QR ログイン非対応の）種別なら channel_qr_login_unsupported。
  it('refuses a channel type without the capability', async () => {
    const h = setup();
    mockGetPlugin.mockResolvedValue({
      channelType: 'qq',
      management: { fields: [] },
    });
    await expect(h.service.startQrLogin('bot')).rejects.toMatchObject({
      code: 'channel_qr_login_unsupported',
    });
  });
});
