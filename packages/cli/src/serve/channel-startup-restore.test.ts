/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  resolveStartupChannelSelection,
  type StartupChannelWorkspace,
} from './channel-startup-restore.js';

// 【補足】このファイルの役割: channel-startup-restore.ts の resolveStartupChannelSelection() の
// ユニットテスト。`qwen serve` デーモン起動時に、登録済みの全ワークスペースの `serve.channels`
// 設定を合算して「どのチャネル（Telegram・Feishu 等の外部メッセージング接続）を復元するか」を
// 決める処理を検証する。本番では run-qwen-serve.ts から呼ばれ、結果の ownerHints / tolerantNames は
// channel-workspace-grouping.ts で所有ワークスペースの決定に使われる。
// 対象は純粋関数なので、設定ファイルの読み込みは下の loader() で差し替え（依存性注入）している。

// 【補足】テスト用のワークスペース 3 つ。先頭がプライマリ（デーモン起動時のワークスペース）。

const PRIMARY = '/ws/primary';
const SECOND = '/ws/second';
const THIRD = '/ws/third';

const workspaces: StartupChannelWorkspace[] = [
  { workspaceCwd: PRIMARY, primary: true },
  { workspaceCwd: SECOND, primary: false },
  { workspaceCwd: THIRD, primary: false },
];

// 【補足】loadStartupChannels の偽実装を作るヘルパー。ワークスペースのパス → 設定値の表を受け取り、
// 値が Error なら throw して「設定が読めない」状況を再現する。表にないパスは undefined（未設定）になる。
// 戻り値を unknown にしているのは、本番でも設定ファイルの中身が任意の形であり得るため。
function loader(byWorkspace: Record<string, unknown>) {
  return (cwd: string): unknown => {
    const value = byWorkspace[cwd];
    if (value instanceof Error) throw value;
    return value;
  };
}

describe('resolveStartupChannelSelection', () => {
  // 【補足】後方互換の確認: プライマリだけが設定を持つ場合、マルチワークスペース対応前と同じ結果
  // （名前一覧そのまま、所有者ヒントも診断もなし）になること。
  // `[...map]` はスプレッド構文で Map/Set を配列に変換し、toEqual で比較しやすくしている。
  it('restores the primary workspace alone exactly as before', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({ [PRIMARY]: ['feishu', 'telegram'] }),
    });
    expect(result.selection).toEqual({
      mode: 'names',
      names: ['feishu', 'telegram'],
    });
    expect([...result.ownerHints]).toEqual([]);
    expect([...result.tolerantNames]).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });

  // 【補足】全ワークスペースの名前を和集合（プライマリが先頭）にし、非プライマリ由来の名前には
  // ownerHints（名前 → 要求元ワークスペース）と tolerantNames（失敗しても全体を失敗させない名前）が付くこと。
  it('unions every workspace, primary first, and attributes the rest', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [PRIMARY]: ['feishu'],
        [SECOND]: ['telegram'],
        [THIRD]: ['dingtalk'],
      }),
    });
    expect(result.selection).toEqual({
      mode: 'names',
      names: ['feishu', 'telegram', 'dingtalk'],
    });
    expect([...result.ownerHints]).toEqual([
      ['telegram', SECOND],
      ['dingtalk', THIRD],
    ]);
    expect([...result.tolerantNames]).toEqual(['telegram', 'dingtalk']);
    expect(result.diagnostics).toEqual([]);
  });

  // 【補足】プライマリが 'all' の場合は { mode: 'all' } が勝ち、他ワークスペースの名前指定
  // （telegram）は覆い隠される。その事実が診断メッセージで報告されることを確認する。
  it('keeps a primary "all" and reports the workspaces it shadows', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [PRIMARY]: ['all'],
        [SECOND]: ['telegram'],
      }),
    });
    expect(result.selection).toEqual({ mode: 'all' });
    expect([...result.ownerHints]).toEqual([]);
    expect(result.diagnostics).toEqual([
      {
        code: 'all_is_primary_only',
        workspaceCwd: PRIMARY,
        message: expect.stringContaining('telegram'),
      },
    ]);
  });

  // 【補足】'all' はプライマリ専用の概念。非プライマリの 'all' は無視され、どのワークスペースかが診断に載る。
  it('ignores "all" outside the primary workspace', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [PRIMARY]: ['feishu'],
        [SECOND]: ['all'],
      }),
    });
    expect(result.selection).toEqual({ mode: 'names', names: ['feishu'] });
    expect(result.diagnostics).toEqual([
      {
        code: 'all_is_primary_only',
        workspaceCwd: SECOND,
        message: expect.stringContaining(SECOND),
      },
    ]);
  });

  // 【補足】1 つのワークスペースの設定読み込みが例外（権限エラー等）でも、そのワークスペースだけを
  // 除外して他は復元を続けること。1 件の不具合でデーモン全体の起動が失敗しないための検証。
  it('drops only the workspace whose settings cannot be read', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [PRIMARY]: ['feishu'],
        [SECOND]: new Error('EACCES: permission denied'),
        [THIRD]: ['dingtalk'],
      }),
    });
    expect(result.selection).toEqual({
      mode: 'names',
      names: ['feishu', 'dingtalk'],
    });
    expect(result.diagnostics).toEqual([
      {
        code: 'settings_unreadable',
        workspaceCwd: SECOND,
        message: 'EACCES: permission denied',
      },
    ]);
  });

  // 【補足】serve.channels が文字列配列でない（ここではオブジェクト）場合は invalid_setting として除外する。
  it('drops a workspace whose serve.channels is not a string array', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [PRIMARY]: ['feishu'],
        [SECOND]: { telegram: true },
      }),
    });
    expect(result.selection).toEqual({ mode: 'names', names: ['feishu'] });
    expect(result.diagnostics).toEqual([
      {
        code: 'invalid_setting',
        workspaceCwd: SECOND,
        message: 'serve.channels must be a string array.',
      },
    ]);
  });

  // 【補足】'all' と個別名の混在は意味が曖昧なので、そのワークスペースの設定全体を不正扱いにする。
  it('drops a workspace that combines "all" with channel names', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [PRIMARY]: ['feishu'],
        [SECOND]: ['all', 'telegram'],
      }),
    });
    expect(result.selection).toEqual({ mode: 'names', names: ['feishu'] });
    expect(result.diagnostics).toEqual([
      {
        code: 'invalid_setting',
        workspaceCwd: SECOND,
        message: expect.stringContaining('cannot be combined'),
      },
    ]);
  });

  // 【補足】要素単位の不正（前後に空白がある ' padded'、空文字 ''）は、その要素だけを捨てて
  // 位置（index）付きで報告し、残りの正しい要素（telegram）は活かすこと。
  it('reports and skips unusable entries without losing the rest', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [SECOND]: [' padded', 'telegram', ''],
      }),
    });
    expect(result.selection).toEqual({ mode: 'names', names: ['telegram'] });
    expect(result.diagnostics.map((item) => item.message)).toEqual([
      'ignored invalid workspace serve.channels entry at index 0',
      'ignored invalid workspace serve.channels entry at index 2',
    ]);
  });

  // 【補足】複数の非プライマリワークスペースが同じ名前を要求した場合、所有者が曖昧なので ownerHints には
  // 入れず（所有者の決定は channel-workspace-grouping.ts 側に任せる）、claimants に要求元を全員記録する。
  it('does not hint a name several workspaces claim', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [SECOND]: ['telegram'],
        [THIRD]: ['telegram'],
      }),
    });
    expect(result.selection).toEqual({ mode: 'names', names: ['telegram'] });
    expect([...result.ownerHints]).toEqual([]);
    expect([...result.tolerantNames]).toEqual(['telegram']);
    // Each workspace that asked is named, so a dropped name is reported
    // against both.
    // 要求したワークスペースがすべて記録されるので、名前が落とされた場合は両方に対して報告される。
    expect([...result.claimants]).toEqual([['telegram', [SECOND, THIRD]]]);
    expect(result.diagnostics).toEqual([
      {
        code: 'claimed_by_multiple_workspaces',
        workspaceCwd: SECOND,
        channel: 'telegram',
        message: expect.stringContaining(THIRD),
      },
    ]);
  });

  // 【補足】プライマリも同じ名前を要求している場合は、プライマリの扱い（失敗したら復元全体を
  // 失敗させる fail-fast）を維持する。tolerantNames に入らないことがポイント。
  it('keeps a name the primary also claims fail-fast, and unhinted', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({
        [PRIMARY]: ['telegram'],
        [SECOND]: ['telegram'],
      }),
    });
    expect(result.selection).toEqual({ mode: 'names', names: ['telegram'] });
    expect([...result.ownerHints]).toEqual([]);
    // Another workspace naming the channel must not downgrade the primary's
    // own restore to a droppable one.
    // 他のワークスペースが同じチャネル名を指定したからといって、プライマリ自身の復元を
    // 「落としてもよいもの」に格下げしてはならない。
    expect([...result.tolerantNames]).toEqual([]);
    expect(result.diagnostics.map((item) => item.code)).toEqual([
      'claimed_by_multiple_workspaces',
    ]);
  });

  // 【補足】同一ワークスペース内の重複は単純に 1 つにまとめ、複数ワークスペースの重複とは違い診断も出さない。
  it('deduplicates repeated names within one workspace', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({ [SECOND]: ['telegram', 'telegram'] }),
    });
    expect(result.selection).toEqual({ mode: 'names', names: ['telegram'] });
    expect(result.diagnostics).toEqual([]);
  });

  // 【補足】どのワークスペースも設定していなければ selection は undefined（「復元対象なし」）になる。
  // 空配列の names ではなく undefined なのは、呼び出し側で「何も起動しない」と区別するため【推測】。
  it('selects nothing when no workspace configures startup channels', () => {
    const result = resolveStartupChannelSelection({
      workspaces,
      loadStartupChannels: loader({}),
    });
    expect(result.selection).toBeUndefined();
    expect(result.diagnostics).toEqual([]);
  });
});
