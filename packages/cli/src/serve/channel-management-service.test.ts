/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PairingStore } from '@qwen-code/channel-base';
import type { CreatePairingRequestResult } from '@qwen-code/channel-base';
import { describe, expect, it, vi } from 'vitest';
import {
  loadSettings,
  resetHomeEnvBootstrapForTesting,
} from '../config/settings.js';
import type { ChannelSettingsSnapshot } from './channel-settings-store.js';
import { WorkspaceChannelSettingsStore } from './channel-settings-store.js';
import {
  createChannelManagementService,
  type ChannelManagementWorkerManager,
} from './channel-management-service.js';
import {
  createChannelRestoreFailures,
  type ChannelRestoreFailures,
} from './channel-restore-failures.js';

// 【補足】このファイルの役割: ./channel-management-service.ts（`qwen serve` の管理 API が使う、ワークスペース単位の
// チャネル管理サービス）のユニットテスト。Web UI のチャネル設定画面から呼ばれる各操作
//  - list（一覧: 秘密情報を隠した設定・起動対象・実行状態）
//  - upsert / remove（設定の追加更新・削除。リビジョンによる楽観的排他、ワークスペース分離）
//  - setStartup（`serve.channels` の起動対象の切替）、setEnabled（起動/停止）、restart
//  - ペアリング（未知の送信者を承認する仕組み）の一覧・承認・拒否
// を検証する。設定ストア（./channel-settings-store.ts）とワーカーマネージャー（./channel-worker-manager.ts）は
// setup() 内のフェイクで置き換えるが、一部のテストは本物の WorkspaceChannelSettingsStore や PairingStore を
// 一時ディレクトリ上で使う。呼び出し元（本番）は ./routes/workspace-channel-management.ts の HTTP ルート。

// The home-directory scope-collapse test redirects the settings loader's home
// directory; every other consumer keeps the real one.
//
// 日本語
// 「ホームディレクトリでスコープが重なる」ケースのテストは、設定ローダーが参照するホームディレクトリを差し替える。
// それ以外の利用者は本物のホームディレクトリのまま。
// 【補足】mockHome.dir が空文字なら本物の os.homedir() を返すので、他のテストには影響しない。
// vi.hoisted を使うのは、vi.mock のファクトリ（ファイル先頭へ巻き上げられて実行される）から参照するため。
const mockHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof import('node:os')>();
  // Mock both the named and the default export: consumers that do
  // `import os from 'node:os'` would otherwise resolve the real home
  // directory while the test believes it was redirected.
  // （名前付きエクスポートとデフォルトエクスポートの両方をモックする。そうしないと
  // `import os from 'node:os'` と書く利用者は、テストが差し替えたつもりでも本物のホームディレクトリを解決してしまう）
  // 【補足】ESM では `import { homedir } from 'node:os'`（名前付き）と `import os from 'node:os'`（default）が
  // 別のエクスポートとして扱われるため、両方を置き換える必要がある。
  const homedir = () => mockHome.dir || actualOs.homedir();
  return {
    ...actualOs,
    homedir,
    default: { ...actualOs, homedir },
  };
});

const WORKSPACE = '/ws/primary';

// 【補足】設定ストアのスナップショット（ある時点の設定内容）を作るヘルパー。既定では DingTalk の 'bot' チャネルが
// 1 つあり、clientSecret は環境変数参照（'$BOT_SECRET'）。overrides で一部だけ上書きできる。
// `Partial<T>` は T の全プロパティを省略可能にした型（Java には無い TypeScript のユーティリティ型）。
function settingsSnapshot(
  overrides: Partial<ChannelSettingsSnapshot> = {},
): ChannelSettingsSnapshot {
  return {
    revision: 'rev-1',
    channels: {
      bot: {
        type: 'dingtalk',
        clientId: 'client-id',
        clientSecret: '$BOT_SECRET',
        senderPolicy: 'open',
      },
    },
    startupNames: [],
    ...overrides,
  };
}

// 【補足】テスト用にサービスと依存のフェイクを組み立てる。
//  - store: 設定ストアのフェイク。upsert / remove / setStartupNames は `persisted` を書き換え、revision を 'rev-2' にする。
//    upsert では clientSecret の 'clear' 操作のみ反映し、それ以外は以前の秘密値を保持する（本物の簡略版）
//  - manager: ワーカーマネージャーのフェイク。`names`（起動中のチャネル名）を状態として持ち、
//    state() はそれに応じて「primary ワーカーが running、各アダプターが connected」の状態を返す。
//    setChannelEnabled で names を増減できる
//  - loadChannelsConfig: system + user + workspace をマージした設定（ワーカーが実際に解決する内容）の代わり
//  - options.restoreFailures: 復元失敗ストアを渡すと、サービスがそれを参照する
// 戻り値の persisted() は関数なので、テスト中に書き換わった最新の値を読める。
function setup(options: {
  snapshot?: ChannelSettingsSnapshot;
  committedNames?: string[];
  workspaceCwd?: string;
  restoreFailures?: ChannelRestoreFailures;
  mergedChannels?: Record<string, unknown>;
}) {
  let persisted = options.snapshot ?? settingsSnapshot();
  const store = {
    snapshot: vi.fn(() => persisted),
    upsert: vi.fn(async (name, request) => {
      const previous = persisted.channels[name] ?? {};
      const clientSecret =
        request.secrets?.clientSecret?.operation === 'clear'
          ? undefined
          : previous['clientSecret'];
      persisted = settingsSnapshot({
        revision: 'rev-2',
        channels: {
          ...persisted.channels,
          [name]: {
            ...request.config,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        },
        startupNames: persisted.startupNames,
      });
      return persisted;
    }),
    remove: vi.fn(async (name) => {
      const channels = { ...persisted.channels };
      delete channels[name];
      persisted = settingsSnapshot({
        revision: 'rev-2',
        channels,
        startupNames: persisted.startupNames.filter((item) => item !== name),
      });
      return persisted;
    }),
    setStartupNames: vi.fn(async (startupNames) => {
      persisted = settingsSnapshot({
        revision: 'rev-2',
        channels: persisted.channels,
        startupNames: [...startupNames],
      });
      return persisted;
    }),
  };
  let names = options.committedNames ?? [];
  const manager: ChannelManagementWorkerManager & {
    reload: ReturnType<typeof vi.fn>;
    reloadWorkspace: ReturnType<typeof vi.fn>;
    setChannelEnabled: ReturnType<typeof vi.fn>;
  } = {
    committedChannelNames: vi.fn(() => [...names]),
    state: vi.fn(() => ({
      enabled: names.length > 0,
      selection:
        names.length > 0 ? { mode: 'names' as const, names: [...names] } : null,
      transition: 'idle' as const,
      workers:
        names.length > 0
          ? [
              {
                enabled: true,
                state: 'running' as const,
                channels: [...names],
                requestedChannels: [...names],
                adapters: names.map((name) => ({
                  name,
                  state: 'connected' as const,
                })),
                workspaceId: 'primary',
                workspaceCwd: options.workspaceCwd ?? WORKSPACE,
                primary: true,
              },
            ]
          : [],
    })),
    setChannelEnabled: vi.fn(async ({ name }, enabled) => {
      names = enabled
        ? names.includes(name)
          ? names
          : [...names, name]
        : names.filter((item) => item !== name);
    }),
    reload: vi.fn(async () => ({
      enabled: true,
      state: 'running' as const,
      channels: [...names],
    })),
    reloadWorkspace: vi.fn(async () => ({
      enabled: true,
      state: 'running' as const,
      channels: [...names],
    })),
  };
  // The merged system + user + workspace view the worker resolves; by
  // default it mirrors what this scope persisted.
  // （ワーカーが解決する system + user + workspace のマージ済みビュー。既定ではこのスコープが保存した内容をそのまま映す）
  const loadChannelsConfig = vi.fn(() => ({
    ...(options.mergedChannels ?? persisted.channels),
  }));
  const service = createChannelManagementService({
    workspaceCwd: WORKSPACE,
    store,
    manager,
    loadChannelsConfig,
    ...(options.restoreFailures
      ? { restoreFailures: options.restoreFailures }
      : {}),
  });
  return {
    service,
    store,
    manager,
    loadChannelsConfig,
    persisted: () => persisted,
  };
}

// 【補足】ペアリング要求の作成結果から承認コードを取り出す。結果は「コードを含む成功」か「rejected を含む拒否」の
// ユニオン型なので、`'code' in result` で絞り込む（型ガード。Java の instanceof による分岐に相当）。
function codeOf(result: CreatePairingRequestResult): string {
  if ('code' in result) return result.code;
  throw new Error(
    `expected a pairing code, got rejection "${result.rejected}"`,
  );
}

describe('createChannelManagementService', () => {
  // 【補足】list() の基本形: config から clientSecret が除かれ、secrets には「存在するか」と「出所」
  // （'$BOT_SECRET' は環境変数参照なので 'environment'）だけが出る。起動対象でなければ startsWithServe: false、
  // 実行状態はアダプターの状態（connected）。
  it('lists sanitized config, secret presence, startup selection, and runtime', async () => {
    const { service } = setup({ committedNames: ['bot'] });

    const result = await service.list();

    expect(result.instances['bot']).toEqual({
      name: 'bot',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'open',
      },
      secrets: {
        clientSecret: { present: true, source: 'environment' },
      },
      startsWithServe: false,
      runtime: { state: 'connected' },
    });
  });

  // 【補足】serve.channels が 'all'（前後空白付きでも可）なら、設定済みの全チャネルが startsWithServe: true と表示される。
  it('projects the all startup sentinel onto configured instances', async () => {
    const { service } = setup({
      snapshot: settingsSnapshot({ startupNames: [' all '] }),
    });

    const result = await service.list();

    expect(result.instances['bot']?.startsWithServe).toBe(true);
  });

  // 【補足】管理画面が項目定義を持たない種別（ここでは telegram）は、どの項目が秘密か判別できないので
  // type 以外を一切出さない（token の環境変数名すら漏らさない）。
  it('does not expose config fields from an unmanaged channel type', async () => {
    const { service } = setup({
      snapshot: settingsSnapshot({
        channels: {
          legacy: {
            type: 'telegram',
            token: '$LEGACY_TOKEN',
            senderPolicy: 'open',
          },
        },
      }),
    });

    const result = await service.list();

    expect(result.instances['legacy']).toMatchObject({
      config: { type: 'telegram' },
      secrets: {},
    });
    expect(JSON.stringify(result.instances['legacy'])).not.toContain(
      'LEGACY_TOKEN',
    );
  });

  // 【補足】アダプターのエラー文に含まれる秘密値（clientSecret=top-secret）は <redacted> に置き換えてから返す。
  // vi.mocked(...).mockReturnValue で state() の戻り値だけをエラー状態に差し替えている。
  it('redacts credentials from adapter runtime errors', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      workers: state.workers.map((worker) => ({
        ...worker,
        adapters: [
          {
            name: 'bot',
            state: 'error' as const,
            error: 'connect failed clientSecret=top-secret',
          },
        ],
      })),
    });

    const result = await service.list();

    expect(result.instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'connect failed clientSecret=<redacted>',
    });
  });

  // 【補足】起動中チャネルの設定を更新し、そのワーカー再読み込み（reloadWorkspace）が失敗したケース。
  //  1. 設定は先に保存され（store.upsert が reloadWorkspace より前）、ロールバックはしない（clientSecret は消えたまま）
  //  2. そのチャネルは無効化される（setChannelEnabled(..., false)）
  //  3. 結果の runtime は error で、エラー文の秘密値はマスクされる
  //  4. デーモン全体の reload ではなく、このワークスペースの 'bot' だけを再読み込みする
  it('keeps a failed replacement config and reports the instance as error', async () => {
    const { service, store, manager, persisted } = setup({
      committedNames: ['other', 'bot'],
    });
    manager.reloadWorkspace.mockRejectedValueOnce(
      new Error('invalid token clientSecret=start-secret'),
    );

    const result = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'pairing',
      },
      secrets: { clientSecret: { operation: 'clear' } },
    });

    expect(store.upsert).toHaveBeenCalledBefore(manager.reloadWorkspace);
    expect(persisted().channels['bot']).not.toHaveProperty('clientSecret');
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(result.instance.runtime).toEqual({
      state: 'error',
      lastError: 'invalid token clientSecret=<redacted>',
    });
    expect(manager.reload).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).toHaveBeenCalledWith(WORKSPACE, 'bot');
  });

  // 【補足】ワークスペース分離: cwd を '../secondary' のようにして別ワークスペースを指す設定は
  // channel_workspace_mismatch で拒否し、保存もワーカー操作も行わない。
  it('rejects a config whose effective cwd escapes the selected workspace', async () => {
    const { service, store, manager } = setup({ committedNames: [] });

    await expect(
      service.upsert('bot', {
        expectedRevision: 'rev-1',
        config: {
          type: 'dingtalk',
          cwd: '../secondary',
        },
      }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });

    expect(store.upsert).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  // 【補足】保存済み設定が既に別ワークスペースを指している（cwd: '../secondary'）場合、更新リクエストで cwd を
  // 省略しても拒否する。省略＝現在のワークスペース扱いにして所有権を奪い取る抜け道を塞ぐ。
  it('rejects an upsert that omits cwd on a stored cross-workspace config', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({
        channels: {
          bot: {
            type: 'dingtalk',
            cwd: '../secondary',
            senderPolicy: 'pairing',
          },
        },
      }),
    });

    await expect(
      service.upsert('bot', {
        expectedRevision: 'rev-1',
        config: { type: 'dingtalk', senderPolicy: 'open' },
      }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });

    expect(store.upsert).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】別ワークスペースを指す（旧形式の）設定に対しては、起動・停止・起動対象切替・再起動・削除・
  // ペアリングの一覧/承認一覧/取り消しのすべてを channel_workspace_mismatch で拒否する（fail closed:
  // 判断できないときは安全側＝拒否に倒す）。副作用（ストア書き込み・ワーカー操作）が一切起きないことも確認する。
  it('fails closed for lifecycle and pairing on a legacy cross-workspace config', async () => {
    const { service, store, manager } = setup({
      committedNames: ['bot'],
      snapshot: settingsSnapshot({
        channels: {
          bot: {
            type: 'dingtalk',
            cwd: '../secondary',
            senderPolicy: 'pairing',
          },
        },
      }),
    });

    await expect(service.start('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(service.stop('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(
      service.setStartup('bot', {
        expectedRevision: 'rev-1',
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });
    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_workspace_mismatch' });
    await expect(service.pairingRequests('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(service.pairingApprovals('bot')).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });
    await expect(
      service.revokePairingApproval('bot', {
        type: 'user',
        id: 'sender-1',
      }),
    ).rejects.toMatchObject({
      code: 'channel_workspace_mismatch',
    });

    expect(store.setStartupNames).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】ユーザー単位のペアリング（senderPolicy: 'pairing'）の一連の流れを、本物の PairingStore で検証する。
  // PairingStore は QWEN_HOME 配下にファイルを書くので、一時ディレクトリに向けて finally で元に戻す。
  //  1. 未知の送信者 sender-1 がペアリング要求を作成（承認コードが発行される）
  //  2. pairingRequests で要求が見える → approvePairing(code) で承認、要求一覧は空に
  //  3. pairingApprovals に sender-1 が載る → revokePairingApproval で取り消し
  //  4. 既に取り消したものを再度取り消すと channel_pairing_approval_not_found
  it('manages pairing requests and approvals in the selected workspace scope', async () => {
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-pairing-'),
    );
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: {
              type: 'dingtalk',
              senderPolicy: 'pairing',
            },
          },
        }),
      });
      const pairing = new PairingStore('bot', WORKSPACE);
      const created = pairing.createRequest('sender-1', 'Alice');
      expect(created).toEqual({ code: expect.any(String) });
      const code = codeOf(created);

      await expect(service.pairingRequests('bot')).resolves.toEqual({
        requests: [
          expect.objectContaining({
            senderId: 'sender-1',
            senderName: 'Alice',
            code,
          }),
        ],
      });
      await expect(service.approvePairing('bot', code)).resolves.toEqual({
        approved: expect.objectContaining({ senderId: 'sender-1', code }),
        requests: [],
      });
      expect(pairing.isApproved('sender-1')).toBe(true);
      await expect(service.pairingApprovals('bot')).resolves.toEqual({
        senderIds: ['sender-1'],
        groupIds: [],
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'user',
          id: 'sender-1',
        }),
      ).resolves.toEqual({
        revoked: 'sender-1',
        senderIds: [],
        groupIds: [],
      });
      expect(pairing.isApproved('sender-1')).toBe(false);
      await expect(
        service.revokePairingApproval('bot', {
          type: 'user',
          id: 'sender-1',
        }),
      ).rejects.toMatchObject({
        code: 'channel_pairing_approval_not_found',
      });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  });

  // 【補足】グループ単位のペアリング（groupPolicy: 'pairing'）版。2 つのグループの要求を作り、1 つずつ承認すると
  // 残りの要求一覧・承認済み groupIds が正しく変化し、取り消し・二重取り消しも期待どおりになることを確認する。
  it('manages group pairing when groupPolicy uses pairing mode', async () => {
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-group-pairing-'),
    );
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: {
              type: 'dingtalk',
              senderPolicy: 'open',
              groupPolicy: 'pairing',
            },
          },
        }),
      });
      const pairing = new PairingStore('bot', WORKSPACE);
      const code = codeOf(
        pairing.createGroupRequest(
          'group-1',
          'Release Team',
          'sender-1',
          'Alice',
        ),
      );
      const secondCode = codeOf(
        pairing.createGroupRequest(
          'group-2',
          'Platform Team',
          'sender-2',
          'Bob',
        ),
      );

      await expect(service.pairingRequests('bot')).resolves.toEqual({
        requests: [
          expect.objectContaining({
            senderId: 'sender-1',
            subject: {
              type: 'group',
              id: 'group-1',
              name: 'Release Team',
            },
          }),
          expect.objectContaining({
            senderId: 'sender-2',
            subject: {
              type: 'group',
              id: 'group-2',
              name: 'Platform Team',
            },
          }),
        ],
      });
      await expect(service.approvePairing('bot', code)).resolves.toEqual({
        approved: expect.objectContaining({
          subject: { type: 'group', id: 'group-1', name: 'Release Team' },
        }),
        requests: [
          expect.objectContaining({
            subject: { type: 'group', id: 'group-2', name: 'Platform Team' },
          }),
        ],
      });
      await service.approvePairing('bot', secondCode);
      await expect(service.pairingApprovals('bot')).resolves.toEqual({
        senderIds: [],
        groupIds: ['group-1', 'group-2'],
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'group',
          id: 'group-1',
        }),
      ).resolves.toEqual({
        revoked: 'group-1',
        senderIds: [],
        groupIds: ['group-2'],
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'group',
          id: 'group-1',
        }),
      ).rejects.toMatchObject({
        code: 'channel_pairing_approval_not_found',
      });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  });

  // 【補足】更新後の再読み込みが失敗し、さらに後始末の停止も失敗したケース。表示するエラーは
  // 根本原因である再読み込みの失敗（invalid token ...）の方で、停止失敗のメッセージで上書きしない。
  it('retains the reload diagnostic when stopping the failed replacement also fails', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    manager.reloadWorkspace.mockRejectedValueOnce(
      new Error('invalid token clientSecret=start-secret'),
    );
    manager.setChannelEnabled.mockRejectedValueOnce(
      new Error('stop failed clientSecret=stop-secret'),
    );

    const result = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'pairing',
      },
    });

    expect(result.instance.runtime).toEqual({
      state: 'error',
      lastError: 'invalid token clientSecret=<redacted>',
    });
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
  });

  // 【補足】一度 restart が失敗して記録されたエラー（stale failure）は、その後の更新が成功したら消え、
  // 実行状態は connected に戻る（古いエラーを表示し続けない）。
  it('clears a stale runtime diagnostic after a successful replacement', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    manager.reloadWorkspace.mockRejectedValueOnce(new Error('stale failure'));

    await expect(service.restart('bot')).rejects.toThrow('stale failure');
    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'stale failure',
    });

    const result = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: {
        type: 'dingtalk',
        clientId: 'client-id',
        senderPolicy: 'pairing',
      },
    });

    expect(result.instance.runtime).toEqual({ state: 'connected' });
  });

  // 【補足】起動時の復元に失敗したチャネルは（起動対象に入らないので本来「停止」に見えるが）、
  // 復元失敗ストアの記録を使って error と理由を表示する。別ワークスペースの同名チャネルの記録は使わない。
  it('lists a channel that failed to restore as an error, not stopped', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'gateway did not answer',
      },
      // Another workspace's same-name channel is not this one.
      // （別ワークスペースの同名チャネルは、このチャネルではない）
      {
        workspaceCwd: '/ws/other',
        channel: 'bot',
        message: 'unrelated',
      },
    ]);
    const { service } = setup({ restoreFailures });

    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'gateway did not answer',
    });
  });

  // 【補足】既に起動対象（committed）として動いているチャネルは、古い復元失敗の記録よりワーカーの実際の状態を優先する。
  it('reports a committed channel from its worker, not a restore failure', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'stale',
      },
    ]);
    const { service } = setup({ committedNames: ['bot'], restoreFailures });

    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'connected',
    });
  });

  // 【補足】it.each は同じテスト本体を表の各行で繰り返し実行する（JUnit の @ParameterizedTest に相当）。
  // テスト名の $operation は各行の operation の値に置き換わる。
  // オペレーターが start / stop / upsert / remove のいずれかを操作したら、復元失敗の記録は役目を終えたので消す。
  it.each([
    {
      operation: 'start',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.start('bot'),
    },
    {
      operation: 'stop',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.stop('bot'),
    },
    {
      operation: 'upsert',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.upsert('bot', {
          expectedRevision: 'rev-1',
          config: { type: 'dingtalk', clientId: 'client-id' },
        }),
    },
    {
      operation: 'remove',
      act: (service: ReturnType<typeof setup>['service']) =>
        service.remove('bot', { expectedRevision: 'rev-1' }),
    },
  ])(
    'forgets a restore failure once an operator uses $operation',
    async ({ act }) => {
      const restoreFailures = createChannelRestoreFailures();
      restoreFailures.record([
        {
          workspaceCwd: WORKSPACE,
          channel: 'bot',
          message: 'x',
        },
      ]);
      const { service } = setup({ restoreFailures });

      await act(service);

      expect(restoreFailures.get(WORKSPACE, 'bot')).toBeUndefined();
    },
  );

  // 【補足】一方、起動対象フラグ（setStartup）を変えるだけでは実行状態は変わらないので、復元失敗の記録は残す。
  it('keeps a restore failure when only the startup flag changes', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      { workspaceCwd: WORKSPACE, channel: 'bot', message: 'x' },
    ]);
    const { service } = setup({ restoreFailures });

    await service.setStartup('bot', {
      expectedRevision: 'rev-1',
      enabled: false,
    });

    expect(restoreFailures.get(WORKSPACE, 'bot')).toMatchObject({
      message: 'x',
    });
  });

  // 【補足】削除（remove）は「ワーカー停止 → 設定削除」の順。停止が確認できなかった
  // （channel_worker_stop_failed）なら設定は消さない。消してしまうと、動き続けるワーカーを管理画面から
  // 操作する手段が無くなる（いわゆる孤児プロセス化）ため。
  it('does not delete config when worker stop is unconfirmed', async () => {
    const { service, store, manager, persisted } = setup({
      committedNames: ['bot'],
    });
    vi.mocked(manager.setChannelEnabled).mockRejectedValueOnce(
      Object.assign(new Error('stop unconfirmed'), {
        code: 'channel_worker_stop_failed',
      }),
    );

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_worker_stop_failed' });

    expect(store.remove).not.toHaveBeenCalled();
    expect(persisted().channels['bot']).toBeDefined();
  });

  // 【補足】楽観的排他制御（optimistic locking）: expectedRevision が現在のリビジョン（rev-1）と違えば
  // channel_settings_conflict で拒否する。しかもワーカー停止などの副作用より前に判定すること。
  it('rejects stale removal before changing runtime state', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });

    await expect(
      service.remove('bot', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });

    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  // 【補足】ここから「設定が消えたチャネル（missing-config）の削除」のテスト群。
  // 設定ファイルを手で編集する等でチャネル定義が消えても、ワーカーは動き続けていたり serve.channels に名前が
  // 残っていたりする。remove() はそうした食い違いを解消（収束: converge）させる役目を持つ。
  // ただし「本当にこのワークスペースのワーカーか」が確定できない場合は誤って他人のワーカーを止めないよう拒否する。
  //
  // 【補足】設定は消えたが serve.channels と起動中ワーカーが残っているケース。
  //  - list() では設定が無いので一覧に出ず、自動では何も止めない／消さない（一覧表示は副作用を持たない）
  //  - 明示的な remove('old-bot') で、ワーカーを停止し、選択を空にし、ストアから startup 名を削除する
  it('converges an explicitly deleted owned worker after its config disappears', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['old-bot'] }),
      committedNames: ['old-bot'],
    });
    expect((await service.list()).instances).toEqual({});
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(store.snapshot().startupNames).toEqual(['old-bot']);
    expect(manager.state().workers).toHaveLength(1);

    await expect(
      service.remove('old-bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'old-bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(manager.state().workers).toEqual([]);
    expect(manager.state().selection).toBeNull();
    expect(store.remove).toHaveBeenCalledOnce();
  });

  // 【補足】起動対象が 'all' で選ばれていたワーカーの場合も、設定喪失を検出して停止・削除できる。
  // ただし 'all' は残り（他の）設定済みチャネルを指すので、startupNames の 'all' はそのまま残す。
  it('converges an owned worker selected by the all sentinel after its config disappears', async () => {
    // `serve.channels: ["all"]` never names the channel literally, so a gate
    // on the scope's literal startup entries cannot see this config loss.
    // （`serve.channels: ["all"]` はチャネル名を文字どおりには書かないので、スコープの startup エントリの
    // 文字列だけを見る判定では、この設定喪失を検出できない）
    const { service, store, manager, loadChannelsConfig, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['all'] }),
      committedNames: ['bot'],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(loadChannelsConfig).toHaveBeenCalledWith(WORKSPACE);
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(manager.state().workers).toEqual([]);
    expect(store.remove).toHaveBeenCalledOnce();
    // The sentinel refers to the remaining configured channels, so it stays.
    // （センチネル 'all' は残りの設定済みチャネルを指すので、そのまま残る）
    expect(persisted().startupNames).toEqual(['all']);
  });

  it('converges an owned worker whose selection was never persisted after its config disappears', async () => {
    // An API- or flag-started channel has no startup entry in any scope.
    // （API や --channel フラグで起動したチャネルは、どのスコープにも startup エントリを持たない）
    // 【補足】それでも remove() でワーカーを停止して収束させられることを確認する。
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: ['bot'],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(manager.state().workers).toEqual([]);
    expect(store.remove).toHaveBeenCalledOnce();
  });

  it('converges a stale startup selection when the runtime is silent', async () => {
    // The primary config-loss shape: config gone, daemon restarted, nothing
    // committed and no worker — the delete just cleans the persisted entry.
    // （設定喪失の代表的な形: 設定は消え、デーモンは再起動済みで、確定済みの選択もワーカーも無い —
    // 削除は保存されたエントリを掃除するだけ）
    const { service, store, manager, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: [],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });

    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).toHaveBeenCalledOnce();
    expect(persisted().startupNames).toEqual([]);
  });

  it('rejects a false-success deletion while an uncommitted worker is visible', async () => {
    // During an in-flight start or selection replacement a channel can have a
    // visible worker with no committed selection yet; the delete must not
    // report success while that worker keeps running.
    // （起動処理や選択の置き換えの最中は、確定済みの選択がまだ無いのにワーカーが見えることがある。
    // そのワーカーが動き続けているのに、削除が成功を報告してはならない）
    // 【補足】期待するエラーは channel_runtime_owner_mismatch（実行中のワーカーの所有関係が確定できない）。
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: [],
    });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
      ],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
      message: expect.stringContaining(
        'A worker exists but the channel is not committed.',
      ),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reload).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  // 【補足】設定喪失の削除でも、リビジョン不一致なら（ワーカー停止より前に）channel_settings_conflict で拒否する。
  it('rejects stale missing-config deletion before stopping its worker', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {} }),
      committedNames: ['bot'],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'stale' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('rejects deletion when the merged view still contains a channel this scope never persisted', async () => {
    // The worker resolves the merged system + user + workspace view, so a
    // channel configured only at user scope runs in this workspace while the
    // resolved scope snapshot shows neither its config nor a startup entry.
    // （ワーカーは system + user + workspace のマージ済みビューを解決するので、ユーザースコープだけで
    // 設定されたチャネルはこのワークスペースで動くが、解決されたスコープ（ワークスペース設定）のスナップショットには
    // 設定も startup エントリも現れない）
    // 【補足】この場合「設定が消えた」のではなく「別スコープ（ユーザー設定）にある」ので、ワーカーを止めず
    // channel_instance_not_found（'another scope' を含むメッセージ）で拒否する。
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: ['proj'],
      mergedChannels: { proj: { type: 'dingtalk' } },
    });

    await expect(
      service.remove('proj', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_instance_not_found',
      message: expect.stringContaining('another scope'),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.committedChannelNames()).toEqual(['proj']);
    expect(manager.state().workers).toHaveLength(1);
  });

  it('rejects with the foreign-owner mismatch when another workspace owns the only runtime trace and nothing is persisted here', async () => {
    // The channel's config lives in another workspace's settings file, so the
    // merged view here no longer contains it; convergence is attempted but
    // the foreign worker blocks it.
    // （チャネルの設定は別ワークスペースの設定ファイルにあるので、ここのマージ済みビューにはもう含まれない。
    // 収束は試みられるが、他ワークスペースのワーカーがそれを阻む）
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: [] }),
      committedNames: ['bot'],
    });
    const state = manager.state();
    const worker = state.workers[0]!;
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      workers: [{ ...worker, workspaceCwd: '/ws/other' }],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
      message: expect.stringContaining(
        'The only worker belongs to another workspace.',
      ),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  // 【補足】設定喪失の削除でワーカー停止が確認できなければ、エラーを呼び出し元に伝え、startup 名の削除も行わない。
  it('propagates missing-config worker stop failure without persisting deletion', async () => {
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: ['bot'],
    });
    manager.setChannelEnabled.mockRejectedValueOnce(
      Object.assign(new Error('stop unconfirmed'), {
        code: 'channel_worker_stop_failed',
      }),
    );

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_worker_stop_failed' });
    expect(store.remove).not.toHaveBeenCalled();
    expect(manager.committedChannelNames()).toEqual(['bot']);
  });

  // 【補足】設定喪失の削除で、ワーカーの所有関係が確定できない 4 パターンをパラメータ化テストで検証する。
  // %s はテスト名に各行の第 1 要素（ownership）を埋め込むプレースホルダー。
  //  - foreign: 唯一のワーカーが他ワークスペースのもの
  //  - ambiguous: 2 つのワーカー（自分と他ワークスペース）が同じチャネルを主張
  //  - unknown: 確定済みの選択はあるのにワーカーが観測されない
  //  - uncommitted: ワーカーはあるのにチャネルが確定済みでない
  // いずれも channel_runtime_owner_mismatch で拒否し、停止も削除もしない。
  it.each([
    ['foreign', 'The only worker belongs to another workspace.'],
    ['ambiguous', '2 workers claim this channel.'],
    ['unknown', 'Committed selection has no observed worker.'],
    ['uncommitted', 'A worker exists but the channel is not committed.'],
  ])(
    'rejects missing-config deletion with %s runtime ownership',
    async (ownership, reason) => {
      const { service, store, manager } = setup({
        snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
        committedNames: ['bot'],
      });
      const state = manager.state();
      const worker = state.workers[0]!;
      vi.mocked(manager.state).mockReturnValue({
        ...state,
        workers:
          ownership === 'unknown'
            ? []
            : ownership === 'ambiguous'
              ? [worker, { ...worker, workspaceCwd: '/ws/other' }]
              : [
                  {
                    ...worker,
                    workspaceCwd:
                      ownership === 'foreign' ? '/ws/other' : WORKSPACE,
                  },
                ],
      });
      if (ownership === 'uncommitted') {
        vi.mocked(manager.committedChannelNames).mockReturnValue([]);
      }

      await expect(
        service.remove('bot', { expectedRevision: 'rev-1' }),
      ).rejects.toMatchObject({
        code: 'channel_runtime_owner_mismatch',
        message: expect.stringContaining(reason),
      });
      expect(manager.setChannelEnabled).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
    },
  );

  // 【補足】設定喪失の削除を 2 回続けても成功し（冪等）、2 回目は停止状態として返る。ワーカー停止は 1 回だけ。
  // 2 回目は 1 回目の結果の新しいリビジョンを expectedRevision に使っている点に注意。
  it('makes repeated missing-config deletion idempotent and clears stale startup names', async () => {
    const { service, manager, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: ['bot'],
    });
    const first = await service.remove('bot', { expectedRevision: 'rev-1' });
    const second = await service.remove('bot', {
      expectedRevision: first.snapshot.revision,
    });

    expect(second.snapshot.instances).toEqual({});
    expect(second.instance.runtime.state).toBe('stopped');
    expect(persisted().startupNames).toEqual([]);
    expect(manager.setChannelEnabled).toHaveBeenCalledTimes(1);
    expect(manager.state().workers).toEqual([]);
  });

  it('rejects a missing-config deletion while the worker runtime is mid-transition', async () => {
    // A mid-transition manager reports the candidate selection as no workers
    // and nothing committed, which reads as the silent shape; the delete must
    // wait for the manager to settle rather than report a false convergence.
    // （遷移中のマネージャーは、候補の選択について「ワーカー無し・確定済み無し」と報告するため、何も動いていない
    // 形に見えてしまう。削除は誤った収束を報告せず、マネージャーが落ち着くのを待たなければならない）
    // 【補足】transition が 'starting' などの遷移中なら channel_service_conflict（HTTP 409 相当）で拒否し、再試行を促す。
    const { service, store, manager } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: [],
    });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'starting',
      workers: [],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_service_conflict',
      message: expect.stringContaining('mid-transition'),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('rejects a configured deletion while the worker runtime is mid-transition', async () => {
    // The first-start window publishes nothing committed, so the configured
    // branch would otherwise delete the configuration while a worker for it
    // is coming up — the same manager state the missing-config branch
    // already rejects.
    // （初回起動の間は確定済みのものを何も公開しないので、設定がある場合の分岐は、ワーカーが立ち上がりつつある
    // 最中にその設定を削除してしまいかねない — 設定喪失の分岐が既に拒否しているのと同じマネージャー状態である）
    const { service, store, manager } = setup({ committedNames: [] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'starting',
      pendingSelection: { mode: 'names', names: ['bot'] },
      workers: [
        {
          enabled: true,
          state: 'starting' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'starting' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
      ],
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({
      code: 'channel_service_conflict',
      message: expect.stringContaining('mid-transition'),
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('queues a configured deletion behind an unrelated transition instead of rejecting it', async () => {
    // `transition` is one value for the whole daemon: another workspace
    // starting its channel must not turn this workspace's ordinary delete of
    // a channel it runs into a 409. The stop queues behind that transition,
    // and the configuration is removed only once the stop has settled.
    //
    // 日本語
    // `transition` はデーモン全体で 1 つの値: 別のワークスペースが自分のチャネルを起動中だからといって、
    // このワークスペースが動かしているチャネルの通常の削除を 409 にしてはならない。停止はその遷移の後ろに
    // 並び（キューイング）、設定は停止が完了してから削除される。
    // 【補足】setChannelEnabled を手動で resolve できる Promise に差し替え（settleStop）、
    //  1. remove 開始 → 停止要求が出る（vi.waitFor で待つ）
    //  2. 停止完了前は store.remove が呼ばれていない
    //  3. settleStop() で停止完了 → store.remove が 1 回呼ばれる
    // という順序を確認する。`let settleStop!:` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'reconciling',
      pendingSelection: { mode: 'names', names: ['bot', 'other'] },
    });
    let settleStop!: () => void;
    vi.mocked(manager.setChannelEnabled).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        settleStop = resolve;
      }),
    );

    const removal = service.remove('bot', { expectedRevision: 'rev-1' });
    await vi.waitFor(() =>
      expect(manager.setChannelEnabled).toHaveBeenCalledWith(
        { name: 'bot', workspaceCwd: WORKSPACE },
        false,
      ),
    );
    expect(store.remove).not.toHaveBeenCalled();
    settleStop();
    await removal;
    expect(store.remove).toHaveBeenCalledTimes(1);
  });

  // 【補足】進行中の遷移の候補（pendingSelection）に含まれない、動いてもいないチャネルなら、待たずにすぐ削除してよい。
  it('deletes a configured channel the in-flight transition leaves out without waiting', async () => {
    const { service, store, manager } = setup({ committedNames: [] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'reconciling',
      pendingSelection: { mode: 'names', names: ['other'] },
    });

    await service.remove('bot', { expectedRevision: 'rev-1' });

    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).toHaveBeenCalledTimes(1);
  });

  it('rejects a configured deletion of a name another workspace runs while a transition lists it', async () => {
    // Selection names are not workspace-qualified, and a worker the
    // transition is still starting is not visible yet, so a name another
    // workspace runs cannot be told apart from one moving to this workspace.
    // （選択の名前はワークスペースで修飾されておらず、遷移がまだ起動中のワーカーは見えないので、
    // 他ワークスペースが動かしている名前と、このワークスペースへ移ってくる名前を区別できない）
    // 【補足】区別できないので安全側に倒し、channel_service_conflict で拒否する。
    const { service, store, manager } = setup({
      committedNames: ['bot'],
      workspaceCwd: '/tmp/other-workspace',
    });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'reconciling',
      pendingSelection: { mode: 'names', names: ['bot', 'other'] },
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_service_conflict' });
    expect(store.remove).not.toHaveBeenCalled();
  });

  // 【補足】起動中の候補が 'all'（全チャネル）なら、このチャネルも起動されうるので削除を拒否する。
  it('rejects a configured deletion while an all-channels selection is starting', async () => {
    const { service, store, manager } = setup({ committedNames: [] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'starting',
      pendingSelection: { mode: 'all' },
    });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_service_conflict' });
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('stops and deletes a configured channel while the manager is stopping everything', async () => {
    // A stopping transition starts nothing, so it has no candidate
    // selection; the stop queues behind it.
    // （'stopping' 遷移は何も起動しないので候補の選択を持たない。停止はその後ろに並ぶ）
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    const state = manager.state();
    vi.mocked(manager.state).mockReturnValue({
      ...state,
      transition: 'stopping',
    });

    await service.remove('bot', { expectedRevision: 'rev-1' });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(store.remove).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing-config deletion when the configuration reappears during the worker stop', async () => {
    // The revision token covers only this scope's files, so a configuration
    // written back to another scope while the worker stop is in flight must
    // fail closed instead of converging.
    // （リビジョントークンはこのスコープのファイルしか対象にしないので、ワーカー停止中に別スコープへ設定が
    // 書き戻された場合は、収束させずに安全側（拒否）に倒さなければならない）
    // 【補足】loadChannelsConfig は 1 回目（停止前の確認）は空、2 回目以降（停止後の再確認）は bot ありを返す。
    // 停止は行われるが、設定の削除は行わず channel_settings_conflict になる。
    const { service, store, manager, loadChannelsConfig } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['bot'] }),
      committedNames: ['bot'],
    });
    loadChannelsConfig
      .mockReturnValueOnce({})
      .mockReturnValue({ bot: { type: 'telegram' } });

    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_settings_conflict' });
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
    expect(store.remove).not.toHaveBeenCalled();
  });

  it('converges a stale startup selection when the merged view holds only a filtered entry', async () => {
    // A legacy scalar entry is visible in the raw merged map but in no read
    // view: it runs nothing, so the delete clears the stale startup
    // selection instead of blaming another scope.
    // （旧形式の文字列だけのエントリは、生のマージ済みマップには見えるが、どの読み取りビューにも現れない:
    // 何も実行しないので、削除は「別スコープにある」と拒否せず、古い startup 選択を掃除する）
    const { service, store, manager, persisted } = setup({
      snapshot: settingsSnapshot({ channels: {}, startupNames: ['legacy'] }),
      committedNames: [],
      mergedChannels: { legacy: 'telegram' },
    });

    await expect(
      service.remove('legacy', { expectedRevision: 'rev-1' }),
    ).resolves.toMatchObject({ snapshot: { instances: {} } });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(store.remove).toHaveBeenCalledOnce();
    expect(persisted().startupNames).toEqual([]);
  });

  it('deletes a user-scope channel when the workspace is the home directory', async () => {
    // A home-directory workspace resolves its channel settings scope to the
    // shared user file, so a user-scope channel is configured there and an
    // explicit delete removes it: the missing-config gate must not fire.
    //
    // 日本語
    // ホームディレクトリそのものをワークスペースにすると、チャネル設定のスコープは共有のユーザー設定ファイル
    // （~/.qwen/settings.json）に解決される。つまりユーザースコープのチャネルはそこで「設定済み」であり、
    // 明示的な削除で消せる: 設定喪失（missing-config）用の判定が発動してはならない。
    // 【補足】このテストだけはフェイクではなく本物の WorkspaceChannelSettingsStore と設定ファイルを使い、
    // node:os の homedir を一時ディレクトリへ差し替える（ファイル冒頭の vi.mock 参照）。finally で必ず元に戻す。
    const home = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-home-'),
    );
    await fs.mkdir(path.join(home, '.qwen'), { recursive: true });
    const userSettingsPath = path.join(home, '.qwen', 'settings.json');
    await fs.writeFile(
      userSettingsPath,
      JSON.stringify({
        $version: 4,
        channels: { 'team-bot': { type: 'telegram', token: '$T' } },
        serve: { channels: ['team-bot'] },
      }),
    );
    const savedQwenHome = process.env['QWEN_HOME'];
    delete process.env['QWEN_HOME'];
    mockHome.dir = home;
    resetHomeEnvBootstrapForTesting();
    try {
      expect(os.homedir()).toBe(home);
      // Pin the branch under test: the loader has to attribute the shared
      // settings file to the user scope, or this test silently exercises the
      // workspace-scope branch instead.
      // （テスト対象の分岐を固定する: ローダーが共有設定ファイルをユーザースコープのものと判定しなければ、
      // このテストは気付かないうちにワークスペーススコープの分岐を検証してしまう）
      expect(
        loadSettings(home, { skipLoadEnvironment: true })
          .workspaceSettingsActive,
      ).toBe(false);
      const store = new WorkspaceChannelSettingsStore(home);
      const manager: ChannelManagementWorkerManager = {
        committedChannelNames: () => [],
        state: () => ({
          enabled: false,
          selection: null,
          transition: 'idle',
          workers: [],
        }),
        setChannelEnabled: vi.fn(async () => undefined),
        reloadWorkspace: vi.fn(async () => {
          throw new Error('not used');
        }),
      };
      const loadChannelsConfig = vi.fn(() => ({
        'team-bot': { type: 'telegram', token: '$T' },
      }));
      const service = createChannelManagementService({
        workspaceCwd: home,
        store,
        manager,
        loadChannelsConfig,
      });

      const result = await service.remove('team-bot', {
        expectedRevision: store.snapshot().revision,
      });

      expect(result.snapshot.instances).toEqual({});
      // The configured path never consults the merged view.
      // （設定がある場合の処理経路は、マージ済みビューを一切参照しない）
      expect(loadChannelsConfig).not.toHaveBeenCalled();
      expect(
        JSON.parse(await fs.readFile(userSettingsPath, 'utf8')),
      ).toMatchObject({ channels: {}, serve: { channels: [] } });
    } finally {
      mockHome.dir = '';
      if (savedQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = savedQwenHome;
      resetHomeEnvBootstrapForTesting();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  // 【補足】start / stop は設定ファイルを書き換えず、ワーカーマネージャーの setChannelEnabled（マネージャー側で
  // 直列化された原子的な変更処理）に「このワークスペースの、このチャネル」を指定して委ねるだけであることを確認。
  // toHaveBeenNthCalledWith(n, ...) は n 回目の呼び出し引数の検証。
  it('delegates starts and stops to the manager atomic mutation lane', async () => {
    const { service, store, manager } = setup({
      committedNames: ['first', 'second'],
      snapshot: settingsSnapshot({
        channels: {
          first: { type: 'dingtalk' },
          second: { type: 'dingtalk' },
          bot: { type: 'dingtalk' },
        },
      }),
    });

    await service.start('bot');
    expect(manager.setChannelEnabled).toHaveBeenNthCalledWith(
      1,
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );

    await service.stop('second');
    expect(manager.setChannelEnabled).toHaveBeenNthCalledWith(
      2,
      { name: 'second', workspaceCwd: WORKSPACE },
      false,
    );
    expect(store.upsert).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  // 【補足】setStartup は「次回 serve 起動時に起動するか」（serve.channels）だけを保存し、今動いているワーカーには触れない。
  it('updates persisted startup selection without mutating runtime state', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });

    const result = await service.setStartup('bot', {
      expectedRevision: 'rev-1',
      enabled: true,
    });

    expect(store.setStartupNames).toHaveBeenCalledWith(['bot'], {
      expectedRevision: 'rev-1',
    });
    expect(result.instance.startsWithServe).toBe(true);
    expect(result.instance.runtime.state).toBe('connected');
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】起動対象が 'all' のときに 1 つ（bot）だけ無効にすると、'all' を「bot 以外の全チャネル名の列挙」
  // （['first', 'last']）に展開して保存する。他のチャネルの起動設定は変わらない。
  it('expands all to the other instances when disabling one startup', async () => {
    const { service, store } = setup({
      snapshot: settingsSnapshot({
        channels: {
          first: { type: 'dingtalk' },
          bot: { type: 'dingtalk' },
          last: { type: 'dingtalk' },
        },
        startupNames: [' all '],
      }),
    });

    const result = await service.setStartup('bot', {
      expectedRevision: 'rev-1',
      enabled: false,
    });

    expect(store.setStartupNames).toHaveBeenCalledWith(['first', 'last'], {
      expectedRevision: 'rev-1',
    });
    expect(result.instance.startsWithServe).toBe(false);
    expect(result.snapshot.instances['first']?.startsWithServe).toBe(true);
    expect(result.snapshot.instances['last']?.startsWithServe).toBe(true);
  });

  // 【補足】'all' は予約語（全チャネルを意味するセンチネル）なのでチャネル名として使えない。空白・タブ・改行付きでも
  // invalid_channel_instance_name で、ストアやマネージャーに触れる前に拒否する。%j はテスト名に JSON 形式で値を埋め込む指定。
  it.each(['all', ' all ', '\tall\n'])(
    'rejects reserved channel name %j before lifecycle mutation',
    async (name) => {
      const { service, store, manager } = setup({ committedNames: [] });

      await expect(
        service.remove(name, { expectedRevision: 'rev-1' }),
      ).rejects.toMatchObject({
        code: 'invalid_channel_instance_name',
      });
      await expect(service.start(name)).rejects.toMatchObject({
        code: 'invalid_channel_instance_name',
      });
      await expect(
        service.setStartup(name, {
          expectedRevision: 'rev-1',
          enabled: true,
        }),
      ).rejects.toMatchObject({ code: 'invalid_channel_instance_name' });

      expect(store.remove).not.toHaveBeenCalled();
      expect(store.setStartupNames).not.toHaveBeenCalled();
      expect(manager.committedChannelNames).not.toHaveBeenCalled();
      expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    },
  );

  // 【補足】JS のオブジェクトは Object.prototype から 'constructor' や 'toString' を継承しているため、
  // `channels[name]` のような素朴な参照だと「存在するチャネル」と誤判定しかねない。そうした継承プロパティ名は
  // 存在しないチャネル（channel_instance_not_found）として扱い、マネージャーまで到達させないことを確認する。
  it.each(['constructor', 'toString', '__proto__'])(
    'rejects inherited instance name %s before start or stop reaches the manager',
    async (name) => {
      const { service, manager } = setup({ committedNames: [] });

      await expect(service.start(name)).rejects.toMatchObject({
        code: 'channel_instance_not_found',
      });
      await expect(service.stop(name)).rejects.toMatchObject({
        code: 'channel_instance_not_found',
      });

      expect(manager.committedChannelNames).not.toHaveBeenCalled();
      expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    },
  );

  // 【補足】同名チャネルが別ワークスペース（/ws/secondary）で動いていても、このワークスペースでは動いていないので
  // restart は channel_worker_not_enabled で拒否する（他ワークスペースのワーカーを再起動しない）。
  it('rejects restart of a channel not running in this workspace', async () => {
    const { service, manager } = setup({
      committedNames: ['bot'],
      workspaceCwd: '/ws/secondary',
    });

    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_worker_not_enabled',
    });
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】復元に失敗したチャネルへの restart は「再試行」の意味になり、再読み込みではなく起動
  // （setChannelEnabled(..., true)）を行う。成功すれば connected になり、復元失敗の記録は消える。
  it('retries a channel whose restore failed by starting it', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'gateway did not answer',
      },
    ]);
    const { service, manager } = setup({ committedNames: [], restoreFailures });

    const result = await service.restart('bot');

    // Nothing is running to restart; the listed error is what retry acts on.
    // （再起動すべき実行中のものは無い。一覧に出ているエラーこそが、再試行の対象である）
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );
    expect(result.instance.runtime).toEqual({ state: 'connected' });
    expect(restoreFailures.get(WORKSPACE, 'bot')).toBeUndefined();
  });

  // 【補足】再試行の起動が失敗したら、元の復元失敗の記録（理由）は残し、一覧で引き続き error として表示する。
  it('keeps the restore failure when retrying it fails to start', async () => {
    const restoreFailures = createChannelRestoreFailures();
    restoreFailures.record([
      {
        workspaceCwd: WORKSPACE,
        channel: 'bot',
        message: 'gateway did not answer',
      },
    ]);
    const { service, manager } = setup({ committedNames: [], restoreFailures });
    manager.setChannelEnabled.mockRejectedValueOnce(new Error('still down'));

    await expect(service.restart('bot')).rejects.toThrow('still down');

    expect((await service.list()).instances['bot']?.runtime).toEqual({
      state: 'error',
      lastError: 'gateway did not answer',
    });
  });

  // 【補足】設定更新後の再読み込みに失敗して停止状態（error）になったチャネルも、restart で起動し直せる。
  // mockClear() で setChannelEnabled の呼び出し履歴（失敗時の停止呼び出し）を消してから検証している。
  it('retries a replacement that was rolled back by starting it', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    manager.reloadWorkspace.mockRejectedValueOnce(new Error('bad config'));
    const failed = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: { type: 'dingtalk', clientId: 'client-id' },
    });
    // The failed reload stopped the channel and kept its error.
    // （失敗した再読み込みはチャネルを停止し、そのエラーを保持している）
    expect(failed.instance.runtime).toEqual({
      state: 'error',
      lastError: 'bad config',
    });
    manager.setChannelEnabled.mockClear();

    const result = await service.restart('bot');

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );
    expect(result.instance.runtime).toEqual({ state: 'connected' });
  });

  // 【補足】設定はあるが起動しておらず、復元失敗の記録も無いチャネルの restart は channel_worker_not_enabled。
  it('rejects restart of a configured channel that is not enabled', async () => {
    const { service, manager } = setup({ committedNames: [] });

    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_worker_not_enabled',
    });
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】マネージャーが所有者不一致（channel_runtime_owner_mismatch）で起動を拒否したら、そのエラーを
  // そのまま返し、reload 系の追加操作は行わない。
  it('rejects an inactive cross-workspace start before lifecycle mutation', async () => {
    const { service, manager } = setup({ committedNames: [] });
    vi.mocked(manager.setChannelEnabled).mockRejectedValueOnce(
      Object.assign(new Error('owner mismatch'), {
        code: 'channel_runtime_owner_mismatch',
      }),
    );

    await expect(service.start('bot')).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
    });

    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      true,
    );
    expect(manager.reload).not.toHaveBeenCalled();
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】同じワークスペースのサービスでは変更操作が直列化される（ミューテーションレーン）ことの確認。
  //  1. restart を開始し、reloadWorkspace を未完了のまま止めておく（finishReload で手動完了）
  //  2. その間に stop を呼んでも、setChannelEnabled（停止）はまだ呼ばれない＝前の操作の完了待ち
  //  3. finishReload() で restart を完了させると、続いて stop が実行される
  // 直列化しないと、再起動と停止が入り混じってワーカーの状態が不整合になりうる。
  it('serializes lifecycle mutations for one workspace service', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    let finishReload!: () => void;
    manager.reloadWorkspace.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReload = () =>
            resolve({
              enabled: true,
              state: 'running' as const,
              channels: ['bot'],
            });
        }),
    );

    const restarting = service.restart('bot');
    await vi.waitFor(() => {
      expect(manager.reloadWorkspace).toHaveBeenCalledOnce();
    });
    const stopping = service.stop('bot');

    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
    finishReload();
    await restarting;
    await stopping;
    expect(manager.setChannelEnabled).toHaveBeenCalledWith(
      { name: 'bot', workspaceCwd: WORKSPACE },
      false,
    );
  });

  // 【補足】確定済みの名前 'bot' があっても、それを動かしているのが別ワークスペース（/ws/other）のワーカーなら、
  // このワークスペースの 'bot' は stopped と表示し、更新時もワーカー再読み込みはしない（名前だけで同一視しない）。
  it('scopes committed names so same-name channels across workspaces do not collide', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    vi.mocked(manager.state).mockReturnValue({
      enabled: true,
      selection: { mode: 'names' as const, names: ['bot'] },
      transition: 'idle' as const,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'other',
          workspaceCwd: '/ws/other',
          primary: false,
        },
      ],
    });

    const result = await service.list();
    expect(result.instances['bot']?.runtime).toEqual({ state: 'stopped' });

    const upserted = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: { type: 'dingtalk', clientId: 'new-id' },
    });
    expect(upserted.instance.config).toMatchObject({ clientId: 'new-id' });
    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(store.upsert).toHaveBeenCalledOnce();
  });

  // 【補足】同名ワーカーが別々のワークスペースで 1 つずつ動いているのは正常。このワークスペースの方を特定できるので
  // upsert（このワークスペースの bot だけ再読み込み）・restart・remove のすべてが許可される。
  it('allows mutations when two same-name workers run in different workspaces', async () => {
    const { service, store, manager } = setup({ committedNames: ['bot'] });
    const twoWorkers = {
      enabled: true,
      selection: { mode: 'names' as const, names: ['bot'] },
      transition: 'idle' as const,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'other',
          workspaceCwd: '/ws/other',
          primary: false,
        },
      ],
    };
    vi.mocked(manager.state).mockReturnValue(twoWorkers);

    const upserted = await service.upsert('bot', {
      expectedRevision: 'rev-1',
      config: { type: 'dingtalk', clientId: 'updated' },
    });
    expect(upserted.instance.config).toMatchObject({ clientId: 'updated' });
    expect(manager.reloadWorkspace).toHaveBeenCalledWith(WORKSPACE, 'bot');

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    const restarted = await service.restart('bot');
    expect(restarted.instance.runtime).toEqual({ state: 'connected' });

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    const removed = await service.remove('bot', {
      expectedRevision: 'rev-2',
    });
    expect(removed.snapshot.instances['bot']).toBeUndefined();
    expect(store.remove).toHaveBeenCalledOnce();
  });

  // 【補足】逆に、同じワークスペースに同名ワーカーが 2 つ見える状態は異常（どちらを操作すべきか曖昧）なので、
  // upsert / restart / remove をすべて channel_runtime_owner_mismatch で拒否し、ワーカーにも触れない。
  it('rejects mutations when two same-name workers run in the same workspace', async () => {
    const { service, manager } = setup({ committedNames: ['bot'] });
    const twoWorkers = {
      enabled: true,
      selection: { mode: 'names' as const, names: ['bot'] },
      transition: 'idle' as const,
      workers: [
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary',
          workspaceCwd: WORKSPACE,
          primary: true,
        },
        {
          enabled: true,
          state: 'running' as const,
          channels: ['bot'],
          requestedChannels: ['bot'],
          adapters: [{ name: 'bot', state: 'connected' as const }],
          workspaceId: 'primary-dup',
          workspaceCwd: WORKSPACE,
          primary: false,
        },
      ],
    };
    vi.mocked(manager.state).mockReturnValue(twoWorkers);

    await expect(
      service.upsert('bot', {
        expectedRevision: 'rev-1',
        config: { type: 'dingtalk', clientId: 'updated' },
      }),
    ).rejects.toMatchObject({ code: 'channel_runtime_owner_mismatch' });

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    await expect(service.restart('bot')).rejects.toMatchObject({
      code: 'channel_runtime_owner_mismatch',
    });

    vi.mocked(manager.state).mockReturnValue(twoWorkers);
    await expect(
      service.remove('bot', { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject({ code: 'channel_runtime_owner_mismatch' });

    expect(manager.reloadWorkspace).not.toHaveBeenCalled();
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  // 【補足】存在しないチャネル名への start / stop / restart / setStartup は channel_instance_not_found。
  it('rejects start, stop and restart for a nonexistent channel', async () => {
    const { service, manager } = setup({ committedNames: [] });

    await expect(service.restart('nonexistent')).rejects.toMatchObject({
      code: 'channel_instance_not_found',
    });
    await expect(service.start('nonexistent')).rejects.toMatchObject({
      code: 'channel_instance_not_found',
    });
    await expect(service.stop('nonexistent')).rejects.toMatchObject({
      code: 'channel_instance_not_found',
    });
    expect(manager.setChannelEnabled).not.toHaveBeenCalled();
  });

  it('rejects setStartup for a nonexistent channel', async () => {
    const { service } = setup({ committedNames: [] });

    await expect(
      service.setStartup('nonexistent', {
        expectedRevision: 'rev-1',
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'channel_instance_not_found' });
  });

  // 【補足】存在しない承認コードの承認は channel_pairing_request_not_found。privatePolicy: 'pairing' は
  // 個別チャット向けのポリシー。@qwen-code/channel-base の resolvePrivatePolicy() により
  // privatePolicy > （dmPolicy が 'disabled' なら disabled）> senderPolicy の優先順位で解決される。
  it('rejects approval of an unknown pairing code', async () => {
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = await fs.mkdtemp(
      path.join(os.tmpdir(), 'channel-management-pairing-'),
    );
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: {
              type: 'dingtalk',
              privatePolicy: 'pairing',
              senderPolicy: 'open',
              dmPolicy: 'disabled',
            },
          },
        }),
      });

      await expect(
        service.approvePairing('bot', 'ZZZZZZZZ'),
      ).rejects.toMatchObject({ code: 'channel_pairing_request_not_found' });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  });

  // 【補足】ペアリングが有効でない各種設定（privatePolicy が open/disabled、dmPolicy が disabled、senderPolicy が
  // open で groupPolicy も pairing でない等）では、ペアリング関連の 4 操作すべてを channel_pairing_not_enabled で拒否する。
  // 注目点: senderPolicy: 'pairing' でも privatePolicy や dmPolicy が優先されて無効になる組み合わせがある。
  it('rejects pairing operations on a channel without pairing mode', async () => {
    for (const config of [
      { type: 'dingtalk', privatePolicy: 'open', senderPolicy: 'pairing' },
      { type: 'dingtalk', privatePolicy: 'disabled', senderPolicy: 'pairing' },
      { type: 'dingtalk', dmPolicy: 'disabled', senderPolicy: 'pairing' },
      { type: 'dingtalk', senderPolicy: 'open' },
      { type: 'dingtalk', senderPolicy: 'open', groupPolicy: 'allowlist' },
      { type: 'dingtalk', senderPolicy: 'open', groupPolicy: 'disabled' },
    ]) {
      const { service } = setup({
        snapshot: settingsSnapshot({
          channels: {
            bot: config,
          },
        }),
      });

      await expect(service.pairingRequests('bot')).rejects.toMatchObject({
        code: 'channel_pairing_not_enabled',
      });
      await expect(
        service.approvePairing('bot', 'ABCDEFGH'),
      ).rejects.toMatchObject({ code: 'channel_pairing_not_enabled' });
      await expect(service.pairingApprovals('bot')).rejects.toMatchObject({
        code: 'channel_pairing_not_enabled',
      });
      await expect(
        service.revokePairingApproval('bot', {
          type: 'user',
          id: 'sender-1',
        }),
      ).rejects.toMatchObject({ code: 'channel_pairing_not_enabled' });
    }
  });
});
