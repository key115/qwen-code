/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: channel-workspace-grouping.ts の単体テスト。
// `qwen serve --channel <名前>` で指定されたチャネル（Telegram/Feishu 等のチャットボット連携）を、
// どの登録済みワークスペースが「所有」するかで振り分ける resolveChannelWorkspaceGroups() と、
// チャネル設定の cwd を正規化する resolveChannelOwnerCwd() を検証する。
// 本番では packages/cli/src/serve/run-qwen-serve.ts がこの結果に従って、
// ワークスペースごとにチャネルワーカープロセス（channel-worker-supervisor.ts）を起動する。
// 対象は純粋関数なので、ファイル I/O の代わりに loader() で設定を直接注入してテストする。
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resolveChannelOwnerCwd,
  resolveChannelWorkspaceGroups,
  type ChannelWorkspaceInput,
} from './channel-workspace-grouping.js';

// 【補足】テスト用のワークスペースパス。path.resolve() で絶対パス化しておくのは、
// 本体側も正規化済みの絶対パスで比較するため（Windows でもドライブ付きの形に揃う）。
// UNREGISTERED はどのワークスペースとしても登録されていない cwd の例。
const PRIMARY = path.resolve('/ws/primary');
const SECONDARY = path.resolve('/ws/secondary');
const UNREGISTERED = path.resolve('/ws/other');

// 【補足】PRIMARY（プライマリ）と SECONDARY の 2 ワークスペース構成を作るヘルパー。
// overrides で各ワークスペースの trusted（フォルダ信頼済みか）を false にでき、
// 「未信頼ワークスペースはチャネルをホストできない」系のテストに使う。
// Partial<Record<...>> は「キーがすべて省略可能なオブジェクト型」（Java なら Map だが、ここでは型付きオブジェクト）。
function workspaces(
  overrides: Partial<Record<'primary' | 'secondary', boolean>> = {},
): ChannelWorkspaceInput[] {
  return [
    {
      workspaceCwd: PRIMARY,
      primary: true,
      trusted: overrides.primary ?? true,
    },
    {
      workspaceCwd: SECONDARY,
      primary: false,
      trusted: overrides.secondary ?? true,
    },
  ];
}

// 【補足】loadChannelsConfig の代用品。ワークスペース cwd → そのワークスペースで見える
// マージ済みチャネル設定（settings.merged.channels 相当）を返す。未定義の cwd は空設定 {}。
// 同じエントリを複数ワークスペースに渡すと「user/system スコープで定義され全ワークスペースから見える」状況を再現できる。
function loader(byWorkspace: Record<string, Record<string, unknown>>) {
  return (cwd: string): Record<string, unknown> => byWorkspace[cwd] ?? {};
}

// 【補足】resolveChannelOwnerCwd: チャネル設定の cwd（未指定・絶対・相対）を、
// 読み込んだワークスペースを基準に正規化済み絶対パスへ解決できるかを確認する。
describe('resolveChannelOwnerCwd', () => {
  // cwd 未指定なら、設定を読み込んだワークスペース自身が cwd になる。
  it('defaults an unset cwd to the loading workspace', () => {
    expect(resolveChannelOwnerCwd(undefined, PRIMARY)).toBe(PRIMARY);
  });

  // 絶対パスの cwd は読み込み元ワークスペースに関係なくそのパスに解決される。
  it('canonicalizes an explicit cwd independently of the workspace', () => {
    expect(resolveChannelOwnerCwd(SECONDARY, PRIMARY)).toBe(SECONDARY);
  });

  // 相対パスは読み込み元ワークスペースを基準に解決される（/ws/primary/../secondary → /ws/secondary）。
  it('resolves a relative cwd against the loading workspace', () => {
    expect(resolveChannelOwnerCwd('../secondary', PRIMARY)).toBe(SECONDARY);
  });
});

// 【補足】resolveChannelWorkspaceGroups の基本動作。
// 結果は判別共用体（ok: true なら groups、ok: false なら error）なので、
// 失敗系テストは `if (!result.ok)` で型を絞り込んでから error.code を検査している。
describe('resolveChannelWorkspaceGroups', () => {
  // プライマリワークスペースが 1 つも無いレジストリは no_primary_workspace で拒否する。
  it('rejects a registry with no primary workspace', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: [{ workspaceCwd: SECONDARY, primary: false, trusted: true }],
      selection: { mode: 'all' },
      loadChannelsConfig: loader({}),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('no_primary_workspace');
    }
  });

  // 明示的な cwd を持つチャネルは、その cwd が指すワークスペース（SECONDARY）の所有になる。
  // 【補足】PRIMARY からも同じエントリが見えるが、PRIMARY を cwd に解決しても PRIMARY に戻らないので所有者にならない。
  it('assigns an explicit-cwd channel to the workspace it targets', () => {
    // Same user-scope entry is visible in every workspace's merged config, but
    // its explicit cwd pins ownership to SECONDARY.
    // 日本語
    // 同じ user スコープのエントリはどのワークスペースのマージ済み設定にも見えるが、
    // 明示的な cwd によって所有者は SECONDARY に固定される。
    const entry = { telegram: { type: 'telegram', cwd: SECONDARY } };
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({ [PRIMARY]: entry, [SECONDARY]: entry }),
    });
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });

  // `~/...` 形式（ホームディレクトリ基準）の cwd も展開され、該当する登録済みワークスペースに割り当てられる。
  it('assigns a home-relative channel to its registered workspace', () => {
    const homeWorkspace = path.join(os.homedir(), 'qwen-channel-workspace');
    const result = resolveChannelWorkspaceGroups({
      workspaces: [
        { workspaceCwd: PRIMARY, primary: true, trusted: true },
        { workspaceCwd: homeWorkspace, primary: false, trusted: true },
      ],
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: {
          telegram: { type: 'telegram', cwd: '~/qwen-channel-workspace' },
        },
        [homeWorkspace]: {
          telegram: { type: 'telegram', cwd: '~/qwen-channel-workspace' },
        },
      }),
    });

    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: homeWorkspace,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });

  // cwd を持たないが SECONDARY のワークスペーススコープ設定にだけ存在するチャネルは SECONDARY の所有。
  it('assigns a workspace-scoped cwdless channel to that workspace', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [SECONDARY]: { telegram: { type: 'telegram' } },
      }),
    });
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });

  // Conversations 機能が会話用に一時登録したランタイム（provenance: 'live-conversation'）は
  // チャネルの所有者候補から除外される。除外しないと PRIMARY と重複して ambiguous になってしまう。
  it('excludes the Conversations runtime from channel ownership', () => {
    const live = path.resolve('/ws/conversations');
    const loadChannelsConfig = loader({
      [PRIMARY]: { telegram: { type: 'telegram' } },
      [live]: { telegram: { type: 'telegram' } },
    });
    const result = resolveChannelWorkspaceGroups({
      workspaces: [
        { workspaceCwd: PRIMARY, primary: true, trusted: true },
        {
          workspaceCwd: live,
          primary: false,
          trusted: true,
          provenance: 'live-conversation',
        },
      ],
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig,
    });

    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });

  // 異なるチャネルは、それぞれの所有ワークスペースごとに別グループへまとめられる。
  it('groups distinct channels by their owning workspace', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { feishu: { type: 'feishu' } },
        [SECONDARY]: { telegram: { type: 'telegram' } },
      }),
    });
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['feishu'] },
        },
      ],
    });
  });

  // cwd 無しで user/system スコープに定義されたチャネルは全ワークスペースに一致するため、
  // どこが所有者か決められず ambiguous_channel_workspace で拒否する。
  it('rejects a cwdless channel defined in user/system scope as ambiguous', () => {
    const entry = { telegram: { type: 'telegram' } };
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({ [PRIMARY]: entry, [SECONDARY]: entry }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ambiguous_channel_workspace');
      expect(result.error.channel).toBe('telegram');
    }
  });

  // cwd が登録されていないワークスペースを指すチャネルは channel_workspace_mismatch で拒否する。
  it('rejects a channel whose cwd is not a registered workspace', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { telegram: { type: 'telegram', cwd: UNREGISTERED } },
      }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('channel_workspace_mismatch');
    }
  });

  // cwd の正規化自体が失敗した場合（NUL 文字 '\0' を含む不正パス）も、例外で落ちずに
  // channel_workspace_mismatch として扱われることを確認する。
  it('treats a cwd canonicalization failure as a workspace mismatch', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { telegram: { type: 'telegram', cwd: '\0' } },
      }),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        code: 'channel_workspace_mismatch',
        channel: 'telegram',
      });
    }
  });

  // どのワークスペースにも定義されていないチャネル名も channel_workspace_mismatch。
  it('rejects a channel unknown to every registered workspace', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({}),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('channel_workspace_mismatch');
    }
  });

  // 所有者が未信頼（trusted: false）のワークスペースなら untrusted_workspace で拒否する。
  // 【補足】未信頼フォルダの設定でボットプロセスを起動させないためのセキュリティ上のチェック。
  it('rejects a channel owned by an untrusted workspace', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces({ secondary: false }),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [SECONDARY]: { telegram: { type: 'telegram' } },
      }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('untrusted_workspace');
    }
  });

  // `--channel all` は v1 ではプライマリのみ対象。SECONDARY のチャネルがあっても
  // ワークスペース横断で暗黙にプロセスを増やさない（fan-out しない）。
  it('keeps --channel all primary-only', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'all' },
      loadChannelsConfig: loader({
        [PRIMARY]: { feishu: { type: 'feishu' } },
        [SECONDARY]: { telegram: { type: 'telegram' } },
      }),
    });
    expect(result).toEqual({
      ok: true,
      groups: [{ workspaceCwd: PRIMARY, selection: { mode: 'all' } }],
    });
  });

  // `--channel all` でもプライマリが未信頼なら untrusted_workspace で拒否する。
  it('rejects --channel all when the primary workspace is untrusted', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces({ primary: false }),
      selection: { mode: 'all' },
      loadChannelsConfig: loader({}),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('untrusted_workspace');
    }
  });

  // ワークスペースが 1 つだけの構成では、プライマリ 1 グループがそのまま返る。
  it('produces a single primary group in single-workspace mode', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: [{ workspaceCwd: PRIMARY, primary: true, trusted: true }],
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { telegram: { type: 'telegram' } },
      }),
    });
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });
});

// 【補足】preferredOwners（「どのワークスペースがその名前を要求したか」のヒント）の検証。
// 本番では各ワークスペースの serve.channels に列挙された名前から作られる（run-qwen-serve.ts）。
describe('resolveChannelWorkspaceGroups preferredOwners', () => {
  const sharedEntry = { telegram: { type: 'telegram' } };

  // 複数ワークスペースが所有者候補になる曖昧なケースで、ヒントされた SECONDARY が採用される。
  it('breaks an ambiguous tie in favor of the workspace that asked', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: sharedEntry,
        [SECONDARY]: sharedEntry,
      }),
      preferredOwners: new Map([['telegram', SECONDARY]]),
    });
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });

  // 所有者候補に含まれないワークスペースを指すヒントは無視され、曖昧さはエラーとして残る。
  // 【補足】ヒントで所有していないワークスペースにチャネルを渡せてしまうことを防ぐ。
  it('ignores a hint that names a workspace which does not own the channel', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: sharedEntry,
        [SECONDARY]: sharedEntry,
      }),
      preferredOwners: new Map([['telegram', UNREGISTERED]]),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ambiguous_channel_workspace');
    }
  });

  // ヒントで選ばれたワークスペースにも信頼チェックは適用される（ヒントで trust を迂回できない）。
  it('still applies the owner trust check to a hinted workspace', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces({ secondary: false }),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: sharedEntry,
        [SECONDARY]: sharedEntry,
      }),
      preferredOwners: new Map([['telegram', SECONDARY]]),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        code: 'untrusted_workspace',
        channel: 'telegram',
      });
    }
  });

  // 所有者がすでに 1 つに決まっているチャネルは、ヒントがあっても移動しない（ヒントはタイブレーク専用）。
  it('does not move a channel that already has exactly one owner', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { telegram: { type: 'telegram' } },
      }),
      preferredOwners: new Map([['telegram', SECONDARY]]),
    });
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });
});

// 【補足】tolerant（失敗しても全体を失敗させない名前の集合）の検証。
// 1 つのワークスペースの不正なエントリが、他のワークスペースのチャネル起動まで巻き込まないようにする仕組み。
describe('resolveChannelWorkspaceGroups tolerant names', () => {
  // 許容された名前（telegram）が解決できなければ skipped に報告され、残り（feishu）は通常どおりグループ化される。
  it('drops a tolerated name and keeps grouping the rest', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { feishu: { type: 'feishu' } },
      }),
      tolerant: new Set(['telegram']),
    });
    // 【補足】expect.stringContaining() は「この部分文字列を含む任意の文字列」に一致する非対称マッチャー。
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['feishu'] },
        },
      ],
      skipped: [
        {
          code: 'channel_workspace_mismatch',
          channel: 'telegram',
          message: expect.stringContaining('"telegram"'),
        },
      ],
    });
  });

  // tolerant に含まれない名前（feishu）の失敗は従来どおり即時失敗（fail-fast）。
  it('keeps a name outside the tolerant set fail-fast', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      loadChannelsConfig: loader({}),
      tolerant: new Set(['telegram']),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        code: 'channel_workspace_mismatch',
        channel: 'feishu',
      });
    }
  });

  // 未信頼の所有者と曖昧な名前のどちらも tolerant ならスキップされる。
  // 【補足】telegram は PRIMARY にだけ見える（SECONDARY は未信頼だが telegram を持たない）ので PRIMARY に決まり、
  // feishu は両方に見えて ambiguous → skipped になる。
  it('tolerates an untrusted owner and an ambiguous name alike', () => {
    const shared = { telegram: { type: 'telegram' } };
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces({ secondary: false }),
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { ...shared, feishu: { type: 'feishu' } },
        [SECONDARY]: { feishu: { type: 'feishu' } },
      }),
      tolerant: new Set(['telegram', 'feishu']),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.groups).toEqual([
        {
          workspaceCwd: PRIMARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ]);
      expect(result.skipped).toEqual([
        {
          code: 'ambiguous_channel_workspace',
          channel: 'feishu',
          message: expect.stringContaining('multiple registered workspaces'),
        },
      ]);
    }
  });

  // 全名前がスキップされた場合も ok: true のまま、空の groups が返る（エラーにはしない）。
  it('returns no groups when every name is skipped', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram', 'feishu'] },
      loadChannelsConfig: loader({}),
      tolerant: new Set(['telegram', 'feishu']),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.groups).toEqual([]);
      expect(result.skipped?.map((skip) => skip.channel)).toEqual([
        'telegram',
        'feishu',
      ]);
    }
  });

  // tolerant な名前でも、ヒントで曖昧さが解消されれば通常どおり解決され skipped には入らない。
  it('resolves a tolerated name normally when a hint settles it', () => {
    const shared = { telegram: { type: 'telegram' } };
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({ [PRIMARY]: shared, [SECONDARY]: shared }),
      preferredOwners: new Map([['telegram', SECONDARY]]),
      tolerant: new Set(['telegram']),
    });
    expect(result).toEqual({
      ok: true,
      groups: [
        {
          workspaceCwd: SECONDARY,
          selection: { mode: 'names', names: ['telegram'] },
        },
      ],
    });
  });

  // どちらのオプションも渡さない呼び出しでは、結果に `skipped` プロパティ自体が存在しない
  // （undefined 値を持つのではなく、キーが無い）。toEqual で比較する既存の呼び出し側との互換性のため。
  // 【補足】Object.hasOwn() は「自身のプロパティとしてキーが存在するか」を判定する（Java の Map.containsKey に近い）。
  it('omits `skipped` entirely when the caller passes neither option', () => {
    const result = resolveChannelWorkspaceGroups({
      workspaces: workspaces(),
      selection: { mode: 'names', names: ['telegram'] },
      loadChannelsConfig: loader({
        [PRIMARY]: { telegram: { type: 'telegram' } },
      }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.hasOwn(result, 'skipped')).toBe(false);
    }
  });
});
