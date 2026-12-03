import { describe, expect, it } from 'vitest';
import type {
  DaemonChannelInstanceSnapshot,
  DaemonChannelTypeCatalog,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { groupSessionsByChannelType } from './channelSessionGroups';

// 【補足】このファイルの役割: channelSessionGroups.ts の groupSessionsByChannelType() の単体テスト。
// チャネル（DingTalk・Feishu などの外部チャットツール連携）から作られたセッションを、
// サイドバー上で「チャネルの種類（type）ごと」のセクションにまとめる処理を検証する。
// セッションの sourceId はチャネルのインスタンス名で、インスタンス → type → カタログの表示名、と辿ってラベルを決める。
// 解決できないセッションは「その他のチャネル」用のフォールバックグループに入る。
//
// 【補足】テスト用のチャネル由来セッションを作るヘルパー。
function session(sessionId: string, sourceId?: string): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/workspace',
    sourceType: 'channel',
    sourceId,
  };
}

// 【補足】チャネル種類のカタログ（type と画面表示名の対応表）。
const catalog: DaemonChannelTypeCatalog = [
  { type: 'dingtalk', displayName: 'DingTalk', manageable: true, fields: [] },
  { type: 'feishu', displayName: 'Feishu', manageable: true, fields: [] },
];

// 【補足】チャネルインスタンス（設定済みの接続 1 つ分）のスナップショットを作るヘルパー。テストでは name と type だけが意味を持つ。
function instance(name: string, type: string): DaemonChannelInstanceSnapshot {
  return {
    name,
    config: { type },
    secrets: {},
    startsWithServe: false,
    runtime: { state: 'stopped' },
  };
}

// 【補足】グループ id の並びだけを取り出すヘルパー。`ReturnType<typeof f>` は関数 f の戻り値の型を取り出す TypeScript の型演算。
function groupIds(groups: ReturnType<typeof groupSessionsByChannelType>) {
  return groups.map((group) => group.id);
}

describe('groupSessionsByChannelType', () => {
  // 【補足】同じ type の複数インスタンス（ding-one と ding-two）が 1 つのセクションにまとまり、
  // セクションの並びは最初に現れた順になることを確認する。
  it('combines channel instances of the same type in first-seen order', () => {
    const groups = groupSessionsByChannelType(
      [
        session('d1', 'ding-one'),
        session('f1', 'feishu'),
        session('d2', 'ding-two'),
      ],
      catalog,
      {
        'ding-one': instance('ding-one', 'dingtalk'),
        'ding-two': instance('ding-two', 'dingtalk'),
        feishu: instance('feishu', 'feishu'),
      },
      'Other channels',
    );

    expect(
      groups.map(({ id, label, sessions }) => ({
        id,
        label,
        sessions: sessions.map((item) => item.sessionId),
      })),
    ).toEqual([
      {
        id: 'channel-type:dingtalk',
        label: 'DingTalk',
        sessions: ['d1', 'd2'],
      },
      {
        id: 'channel-type:feishu',
        label: 'Feishu',
        sessions: ['f1'],
      },
    ]);
  });

  it('treats prototype-member sourceIds as missing instances instead of crashing', () => {
    // Instance names are portable path components, so a deleted instance can
    // leave orphaned sessions whose sourceId is 'constructor'/'__proto__'.
    // A bare index read would resolve through Object.prototype and throw
    // inside the sidebar render path; they must land in the fallback group.
    //
    // 日本語
    // インスタンス名はパスの一部として使える文字列なので、インスタンスを削除すると、
    // sourceId が 'constructor' や '__proto__' の孤立セッションが残ることがある。
    // 単純に添字でオブジェクトを読むと Object.prototype 経由で値が解決されてしまい、
    // サイドバーの描画処理の中で例外が発生する。こうしたセッションはフォールバックグループに入れなければならない。
    // 【補足】JavaScript のオブジェクトはプロトタイプ（prototype）を継承するため、
    // `instances['constructor']` は Object 関数を返してしまう（Java の Map.get とは違い、キーが無くても値が返る）。
    const groups = groupSessionsByChannelType(
      [
        session('orphan-constructor', 'constructor'),
        session('orphan-proto', '__proto__'),
        session('d1', 'ding-one'),
      ],
      catalog,
      { 'ding-one': instance('ding-one', 'dingtalk') },
      'Other channels',
    );

    expect(
      groups.map(({ id, label, sessions }) => ({
        id,
        label,
        sessions: sessions.map((item) => item.sessionId),
      })),
    ).toEqual([
      {
        id: 'channel-type:dingtalk',
        label: 'DingTalk',
        sessions: ['d1'],
      },
      {
        id: 'channel-type-fallback',
        label: 'Other channels',
        sessions: ['orphan-constructor', 'orphan-proto'],
      },
    ]);
  });

  it('pins the fallback group after every resolved platform section', () => {
    // The fallback section is emitted in session iteration order unless pinned,
    // so an orphan seen before any platform session would otherwise render
    // between two real platform sections.
    //
    // 日本語
    // 固定しなければフォールバックセクションはセッションの走査順に出力されるため、
    // どのプラットフォームのセッションよりも先に孤立セッションが現れると、
    // 本物のプラットフォームセクション 2 つの間に描画されてしまう。
    // 【補足】そのため、フォールバックグループは常に最後に置かれることを確認する。
    const groups = groupSessionsByChannelType(
      [
        session('legacy', 'retired-instance'),
        session('f1', 'feishu'),
        session('d1', 'ding-one'),
      ],
      catalog,
      {
        feishu: instance('feishu', 'feishu'),
        'ding-one': instance('ding-one', 'dingtalk'),
      },
      'Other channels',
    );

    expect(groupIds(groups)).toEqual([
      'channel-type:feishu',
      'channel-type:dingtalk',
      'channel-type-fallback',
    ]);
  });

  // 【補足】カタログに無い type（github）は type 名そのものをラベルに使い、
  // sourceId の無いレガシーなセッションはフォールバックグループに入ることを確認する。
  it('uses the raw type or fallback group when catalog metadata is incomplete', () => {
    const groups = groupSessionsByChannelType(
      [
        session('github', 'github'),
        session('legacy-one'),
        session('legacy-two'),
      ],
      catalog,
      { github: instance('github', 'github') },
      'Other channels',
    );

    expect(
      groups.map(({ id, label, sessions }) => ({
        id,
        label,
        sessions: sessions.map((item) => item.sessionId),
      })),
    ).toEqual([
      {
        id: 'channel-type:github',
        label: 'github',
        sessions: ['github'],
      },
      {
        id: 'channel-type-fallback',
        label: 'Other channels',
        sessions: ['legacy-one', 'legacy-two'],
      },
    ]);
  });
});
