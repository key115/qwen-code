/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonChannelTypeDescriptor } from '@qwen-code/sdk/daemon';
import {
  githubEventNumber,
  githubEventWebUrl,
  isChannelPlatformAvailable,
  isPrivateOnlyChannelType,
  isRepositoryOnlyChannelType,
  isSupportedChannelType,
  PLATFORM_MARKS,
} from './channel-platform';

// 【補足】このファイルの役割: ./channel-platform.ts（Web Shell のチャネル管理画面で扱う「プラットフォーム種別」の
// 判定ヘルパー群）の単体テスト。
// - 対応チャネル種別の許可リスト（isSupportedChannelType / isChannelPlatformAvailable）と表示用マーク。
// - グループ設定を持たない Email（private-only）と、DM 設定を持たない GitHub/GitLab（repository-only）の分類。
// - GitHub イベントの Issue / PR 番号と Web URL の導出（githubEventNumber / githubEventWebUrl）。
// これらは ./ChannelsManagerPage.tsx、./ChannelEditorDialog.tsx、./ChannelEventsPage.tsx、
// ./channel-editor-state.ts から使われ、誤ると画面に出る編集項目やイベントのリンク先が変わってしまう。

// 【補足】テスト用のチャネル種別記述子（DaemonChannelTypeDescriptor）を作る。manageable は
// 「Web Shell から編集可能か」で、既定値 true（`manageable = true` はデフォルト引数）。
function descriptor(
  type: string,
  manageable = true,
): DaemonChannelTypeDescriptor {
  return { type, displayName: type, manageable, fields: [] };
}

// 【補足】どのチャネル種別を管理画面に出すかの判定を検証する。
describe('Channel platform availability', () => {
  // 【補足】manageable かつ組み込みの許可リストに含まれる種別だけが残ることを検証する。
  // 'telegram' は許可リスト外なので manageable でも除外され、manageable=false のものもすべて除外される。
  it('only exposes manageable built-in channel editors', () => {
    expect(
      [
        descriptor('dingtalk'),
        descriptor('dingtalk-webhook'),
        descriptor('dws'),
        descriptor('weixin'),
        descriptor('wecom'),
        descriptor('wecom-webhook'),
        descriptor('wecom-callback'),
        descriptor('feishu'),
        descriptor('feishu-webhook'),
        descriptor('generic-webhook'),
        descriptor('github'),
        descriptor('gitlab'),
        descriptor('email'),
        descriptor('telegram'),
        descriptor('qq'),
        descriptor('dingtalk', false),
        descriptor('weixin', false),
        descriptor('github', false),
        descriptor('gitlab', false),
        descriptor('email', false),
        descriptor('feishu-webhook', false),
        descriptor('wecom-webhook', false),
        descriptor('generic-webhook', false),
      ]
        .filter(isChannelPlatformAvailable)
        .map((item) => item.type),
    ).toEqual([
      'dingtalk',
      'dingtalk-webhook',
      'dws',
      'weixin',
      'wecom',
      'wecom-webhook',
      'wecom-callback',
      'feishu',
      'feishu-webhook',
      'generic-webhook',
      'github',
      'gitlab',
      'email',
      'qq',
    ]);
  });

  // 【補足】既に設定済みのチャネルインスタンスの種別判定（isSupportedChannelType）も同じ許可リストを使うこと、
  // および webhook 版の種別が本体と同じプラットフォームマーク（アイコン文字）を共有することを検証する。
  // undefined のような非文字列は false（型ガード関数なので unknown を受け取れる）。
  it('uses the same allowlist for configured Channel instances', () => {
    expect(isSupportedChannelType('dingtalk')).toBe(true);
    expect(isSupportedChannelType('dws')).toBe(true);
    expect(isSupportedChannelType('weixin')).toBe(true);
    expect(isSupportedChannelType('wecom')).toBe(true);
    expect(isSupportedChannelType('wecom-webhook')).toBe(true);
    expect(PLATFORM_MARKS['wecom-webhook']).toBe(PLATFORM_MARKS['wecom']);
    expect(isSupportedChannelType('wecom-callback')).toBe(true);
    expect(isSupportedChannelType('feishu')).toBe(true);
    expect(isSupportedChannelType('feishu-webhook')).toBe(true);
    expect(isSupportedChannelType('generic-webhook')).toBe(true);
    expect(PLATFORM_MARKS['feishu-webhook']).toBe(PLATFORM_MARKS['feishu']);
    expect(isSupportedChannelType('github')).toBe(true);
    expect(isSupportedChannelType('gitlab')).toBe(true);
    expect(isSupportedChannelType('email')).toBe(true);
    expect(isSupportedChannelType('telegram')).toBe(false);
    // The QQ plugin's channelType is 'qq'; 'qqbot' is only the loader name, so
    // asserting that spelling would guard a string no descriptor can carry.
    // 日本語: QQ プラグインの channelType は 'qq' であり、'qqbot' はローダー上の名前にすぎない。だから 'qqbot' を
    // 許可対象として検証しても、どの記述子にも現れない文字列を守ることになるだけである（ここでは false を確認）。
    expect(isSupportedChannelType('qq')).toBe(true);
    expect(isSupportedChannelType('qqbot')).toBe(false);
    expect(isSupportedChannelType(undefined)).toBe(false);
  });
});

// 【補足】常に 1 対 1 の会話になる（グループ設定が無意味な）チャネル種別の分類を検証する。
describe('Private-only channel types', () => {
  // 【補足】Email が private-only に分類されることを確認する（UI はグループ設定を隠す）。
  it('classifies Email as private-only', () => {
    expect(isPrivateOnlyChannelType('email')).toBe(true);
  });

  it('leaves every group-capable platform outside the set', () => {
    // A leak here would hide the group controls on a platform that needs them,
    // which is the same defect in the opposite direction.
    // 日本語: ここで分類が漏れる（誤って含まれる）と、グループ設定を必要とするプラットフォームでその設定が
    // 隠されてしまう。これは（設定を出し過ぎるのと）逆方向の同じ欠陥である。
    // 【補足】文字列以外（undefined や 42）を渡しても false になることも確認する。
    for (const type of [
      'dingtalk',
      'dws',
      'wecom',
      'wecom-callback',
      'feishu',
      'github',
      'gitlab',
      'telegram',
      'weixin',
      'qq',
    ]) {
      expect(isPrivateOnlyChannelType(type)).toBe(false);
    }
    expect(isPrivateOnlyChannelType(undefined)).toBe(false);
    expect(isPrivateOnlyChannelType(42)).toBe(false);
  });
});

// 【補足】常にリポジトリ単位のグループ通信になる（DM 設定が無意味な）チャネル種別の分類を検証する。
describe('Repository-only channel types', () => {
  it('classifies GitHub and GitLab as repository-only', () => {
    // Both adapters build every envelope with isGroup: true, so the injected
    // direct-message controls can never gate their traffic.
    // 日本語: どちらのアダプターも全エンベロープを isGroup: true で組み立てるので、フォームに注入される
    // ダイレクトメッセージ用の設定がそのトラフィックを制御（ゲート）することは決してない。
    expect(isRepositoryOnlyChannelType('github')).toBe(true);
    expect(isRepositoryOnlyChannelType('gitlab')).toBe(true);
  });

  it('leaves every direct-capable platform outside the set', () => {
    // A leak here would hide the private controls on a platform that needs
    // them, the same defect in the opposite direction.
    // 日本語: ここで分類が漏れると、1 対 1 の設定を必要とするプラットフォームでその設定が隠されてしまう。
    // 逆方向の同じ欠陥である。
    for (const type of [
      'dingtalk',
      'dws',
      'wecom',
      'wecom-callback',
      'feishu',
      'email',
      'telegram',
      'weixin',
      'qq',
    ]) {
      expect(isRepositoryOnlyChannelType(type)).toBe(false);
    }
    expect(isRepositoryOnlyChannelType(undefined)).toBe(false);
    expect(isRepositoryOnlyChannelType(42)).toBe(false);
  });
});

// 【補足】GitHub チャネルのイベント（ジャーナル）から github.com 等の Web URL を組み立てる処理の検証。
// チャネルイベント画面（./ChannelEventsPage.tsx）で Issue / PR へのリンクとして使われる。
describe('githubEventWebUrl', () => {
  const githubConfig = { type: 'github' };

  // 【補足】thread が 'pr:' なら /pull/<n>、'issue:' なら /issues/<n> になることを検証する。
  it('builds a pull URL for a PR thread and an issues URL for an issue thread', () => {
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 42, thread: 'pr:42' },
        githubConfig,
      ),
    ).toBe('https://github.com/owner/repo/pull/42');
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 7, thread: 'issue:7' },
        githubConfig,
      ),
    ).toBe('https://github.com/owner/repo/issues/7');
  });

  it('falls back to the issues path when the thread kind is unknown', () => {
    // GitHub redirects /issues/<n> to /pull/<n> for PR numbers.
    // 日本語: PR の番号であれば、GitHub は /issues/<n> を /pull/<n> へリダイレクトしてくれる。
    // 【補足】そのため種別不明なら /issues を使っても安全に正しいページへ辿り着ける。
    expect(
      githubEventWebUrl({ repository: 'owner/repo', number: 42 }, githubConfig),
    ).toBe('https://github.com/owner/repo/issues/42');
  });

  // 【補足】number フィールドが無いイベント（共通の受信経路で記録されたもの）でも thread 'pr:42' から番号を導くこと。
  it('derives the number from the thread when it is absent', () => {
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', thread: 'pr:42' },
        githubConfig,
      ),
    ).toBe('https://github.com/owner/repo/pull/42');
  });

  // 【補足】API の baseUrl から Web のオリジンへの変換を検証する:
  // GitHub Enterprise Server の 'https://<host>/api/v3' → 'https://<host>'、
  // データ所在地（data residency）版 GHE.com の 'https://api.<tenant>.ghe.com' → 'https://<tenant>.ghe.com'。
  it('maps GitHub Enterprise and data-residency API roots to the web origin', () => {
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 1, thread: 'pr:1' },
        { type: 'github', baseUrl: 'https://ghe.example.com/api/v3' },
      ),
    ).toBe('https://ghe.example.com/owner/repo/pull/1');
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 1, thread: 'pr:1' },
        { type: 'github', baseUrl: 'https://api.tenant.ghe.com' },
      ),
    ).toBe('https://tenant.ghe.com/owner/repo/pull/1');
  });

  // 【補足】baseUrl の末尾スラッシュを除去し、'https://host//owner/...' のような二重スラッシュを作らないこと。
  it('strips trailing slashes so links never double the path separator', () => {
    for (const baseUrl of [
      'https://api.github.com/',
      'https://ghe.example.com/',
      'https://ghe.example.com/api/v3/',
      'https://api.tenant.ghe.com/',
    ]) {
      const url = githubEventWebUrl(
        { repository: 'owner/repo', number: 42, thread: 'pr:42' },
        { type: 'github', baseUrl },
      );
      expect(url).toBeDefined();
      expect(url).not.toContain('//owner');
      expect(url?.endsWith('/owner/repo/pull/42')).toBe(true);
    }
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 42, thread: 'pr:42' },
        { type: 'github', baseUrl: 'https://api.github.com/' },
      ),
    ).toBe('https://github.com/owner/repo/pull/42');
  });

  // 【補足】GitHub 以外の種別や設定が無い場合はリンクを作らない（undefined）。
  it('returns undefined for non-GitHub channels or missing config', () => {
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 42 },
        { type: 'gitlab' },
      ),
    ).toBeUndefined();
    expect(
      githubEventWebUrl({ repository: 'owner/repo', number: 42 }, undefined),
    ).toBeUndefined();
  });

  // 【補足】repository が 'owner/repo' 形式でない、番号が無い・負数・小数の場合は信頼できないのでリンクしない。
  // 不正な値から URL を作ると、利用者を意図しないページへ誘導しうるため。
  it('returns undefined when the repository or number cannot be trusted', () => {
    expect(githubEventWebUrl({ number: 42 }, githubConfig)).toBeUndefined();
    expect(
      githubEventWebUrl({ repository: 'owner/repo' }, githubConfig),
    ).toBeUndefined();
    expect(
      githubEventWebUrl({ repository: 'not-a-repo', number: 42 }, githubConfig),
    ).toBeUndefined();
    expect(
      githubEventWebUrl({ repository: 'owner/repo', number: -1 }, githubConfig),
    ).toBeUndefined();
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 1.5 },
        githubConfig,
      ),
    ).toBeUndefined();
  });
});

// 【補足】デーモンが送ってくる解決済み Web オリジン（webOrigin）の扱いを検証する。
describe('githubEventWebUrl emitted-origin consumption', () => {
  it('concatenates the daemon-emitted origin without re-deriving it', () => {
    // The emitted origin wins even when baseUrl would map somewhere else:
    // the daemon is the single owner of the mapping.
    // 日本語: baseUrl からなら別のオリジンに変換されるはずの場合でも、送られてきたオリジンが優先される。
    // オリジンへの変換（mapping）の唯一の責任者はデーモンだからである。
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 42, thread: 'pr:42' },
        {
          type: 'github',
          webOrigin: 'https://ghe.resolved.example',
          baseUrl: 'https://api.github.com',
        },
      ),
    ).toBe('https://ghe.resolved.example/owner/repo/pull/42');
  });

  it('falls back to the baseUrl derivation when no origin is emitted', () => {
    // Older daemons (and the scope-local listing) carry no webOrigin.
    // 日本語: 古いデーモン（およびスコープローカルな一覧）は webOrigin を持たない。
    // 【補足】その場合は baseUrl から導出する。空白だけの webOrigin も「無い」とみなし、既定の github.com を使う。
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 42, thread: 'pr:42' },
        { type: 'github', baseUrl: 'https://ghe.example.com/api/v3' },
      ),
    ).toBe('https://ghe.example.com/owner/repo/pull/42');
    expect(
      githubEventWebUrl(
        { repository: 'owner/repo', number: 42, thread: 'pr:42' },
        { type: 'github', webOrigin: '   ' },
      ),
    ).toBe('https://github.com/owner/repo/pull/42');
  });
});

// 【補足】イベントが指す Issue / PR 番号の導出を検証する。表示（番号ラベル）と URL が同じ番号を使うための関数。
describe('githubEventNumber', () => {
  // 【補足】明示的な number を優先し、無ければ thread（'pr:42' / 'issue:7'）から取り出す。
  it('prefers the explicit number and falls back to the thread', () => {
    expect(githubEventNumber({ number: 42, thread: 'pr:42' })).toBe(42);
    expect(githubEventNumber({ thread: 'pr:42' })).toBe(42);
    expect(githubEventNumber({ thread: 'issue:7' })).toBe(7);
  });

  // 【補足】0・負数・小数、および 'pr:' / 'issue:' 形式でない thread からは番号を得られない（undefined）。
  it('returns undefined without a trustworthy number', () => {
    expect(githubEventNumber({})).toBeUndefined();
    expect(githubEventNumber({ thread: 'group-42' })).toBeUndefined();
    expect(githubEventNumber({ number: 0 })).toBeUndefined();
    expect(githubEventNumber({ number: -1 })).toBeUndefined();
    expect(githubEventNumber({ number: 1.5 })).toBeUndefined();
    expect(githubEventNumber({ thread: 'pr:abc' })).toBeUndefined();
  });
});
