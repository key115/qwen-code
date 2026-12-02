import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ObservedChannelContactStore } from './observed-contact-store.js';

// 【補足】このファイルの役割: observed-contact-store.ts の ObservedChannelContactStore
// （チャネルで観測したユーザー・グループ・トピックを JSON ファイルに記録するストア）の単体テスト。
// 一時ディレクトリの実ファイルを使い、現在時刻は now 変数を返す関数を注入して自由に進められるようにしている。
// 検証観点: DM とグループの区別、ラベル・時刻の更新、鮮度による絞り込み、件数上限と古い記録の削除、
// 長い文字列の切り詰め（ID は切らずラベルだけ）、ファイル権限、壊れたファイルの拒否。
// 書き込み元は daemon-worker.ts、読み出し元は serve/routes/workspace-channel-observed-contacts.ts。

describe('ObservedChannelContactStore', () => {
  let filePath: string;
  let now: Date;

  // 【補足】テストごとに新しい一時ディレクトリとファイルパスを用意し、時刻を固定値に戻す。
  beforeEach(() => {
    filePath = join(
      mkdtempSync(join(tmpdir(), 'qwen-observed-contacts-')),
      'observed-contacts.json',
    );
    now = new Date('2026-07-17T12:00:00.000Z');
  });

  // 【補足】時刻の取得関数（now）と保持件数の上限を注入してストアを作る。
  // `() => now` はクロージャ（closure）で、テスト中に now を書き換えると以後の呼び出しに反映される。
  function createStore(maxObservations = 500): ObservedChannelContactStore {
    return new ObservedChannelContactStore(filePath, {
      now: () => now,
      maxObservations,
    });
  }

  // 【補足】ファイルがまだ存在しなければ例外にせず空の一覧を返すことを検証する。
  it('returns an empty graph when the registry is missing', () => {
    expect(
      createStore().list({ freshWithinSeconds: 7 * 24 * 60 * 60 }),
    ).toEqual({ users: [], groups: [] });
  });

  // 【補足】グループなしの観測は DM ユーザー（users）、グループ付きは groups の下に、
  // トピック付きはさらに topics の下に入る、という階層構造で一覧化されることを検証する。
  it('separates direct users from observed group and topic membership', () => {
    const store = createStore();
    store.observe('dingtalk-main', {
      user: { id: 'direct-user', label: 'Direct User' },
    });
    store.observe('dingtalk-main', {
      user: { id: 'user-1', label: 'User One' },
      group: { id: 'group-1', label: 'group-1' },
      topic: { id: 'topic-1', label: 'topic-1' },
    });

    expect(store.list({ freshWithinSeconds: 604800 })).toEqual({
      users: [
        {
          channelName: 'dingtalk-main',
          id: 'direct-user',
          label: 'Direct User',
          lastObservedAt: '2026-07-17T12:00:00.000Z',
        },
      ],
      groups: [
        {
          channelName: 'dingtalk-main',
          id: 'group-1',
          label: 'group-1',
          lastObservedAt: '2026-07-17T12:00:00.000Z',
          users: [
            {
              id: 'user-1',
              label: 'User One',
              lastObservedAt: '2026-07-17T12:00:00.000Z',
            },
          ],
          topics: [
            {
              id: 'topic-1',
              label: 'topic-1',
              lastObservedAt: '2026-07-17T12:00:00.000Z',
              users: [
                {
                  id: 'user-1',
                  label: 'User One',
                  lastObservedAt: '2026-07-17T12:00:00.000Z',
                },
              ],
            },
          ],
        },
      ],
    });
  });

  // 【補足】同じユーザーが DM とグループの両方で観測されたら、両方の一覧に現れることを検証する。
  it('keeps the same user in both direct and group observations', () => {
    const store = createStore();
    store.observe('feishu', {
      user: { id: 'user-1', label: 'User One' },
    });
    store.observe('feishu', {
      user: { id: 'user-1', label: 'User One' },
      group: { id: 'group-1', label: 'group-1' },
    });

    const graph = store.list({ freshWithinSeconds: 604800 });
    expect(graph.users.map((user) => user.id)).toEqual(['user-1']);
    expect(graph.groups[0]?.users.map((user) => user.id)).toEqual(['user-1']);
  });

  // 【補足】同じ関係（ユーザー × グループ）を再観測すると、表示名と最終観測時刻が新しい値に更新されることを検証する。
  it('updates labels and timestamps when a relationship is observed again', () => {
    const store = createStore();
    store.observe('telegram', {
      user: { id: '42', label: 'Old Name' },
      group: { id: '-100', label: '-100' },
    });
    now = new Date('2026-07-18T12:00:00.000Z');
    store.observe('telegram', {
      user: { id: '42', label: 'New Name' },
      group: { id: '-100', label: 'New Group Name' },
    });

    const graph = store.list({ freshWithinSeconds: 604800 });
    expect(graph.users).toEqual([]);
    expect(graph.groups[0]).toMatchObject({
      id: '-100',
      label: 'New Group Name',
      lastObservedAt: '2026-07-18T12:00:00.000Z',
    });
    expect(graph.groups[0]?.users[0]).toMatchObject({
      id: '42',
      label: 'New Name',
      lastObservedAt: '2026-07-18T12:00:00.000Z',
    });
  });

  // 【補足】freshWithinSeconds（ここでは 7 日）より古い観測は、ユーザー・グループ・所属関係のいずれも一覧から除かれることを検証する。
  // 時刻を 7 日 + 1 秒進めて境界のすぐ外を確認している。
  it('filters stale users, groups, and group-user relationships', () => {
    const store = createStore();
    store.observe('wecom', {
      user: { id: 'stale-user', label: 'Stale User' },
      group: { id: 'group-1', label: 'group-1' },
    });
    now = new Date('2026-07-25T12:00:01.000Z');

    expect(store.list({ freshWithinSeconds: 7 * 24 * 60 * 60 })).toEqual({
      users: [],
      groups: [],
    });
  });

  // 【補足】保持件数の上限（ここでは 2）を超えたら古いものから捨て、新しい順に返すことを検証する。
  it('keeps the newest bounded relationship observations', () => {
    const store = createStore(2);
    for (const id of ['1', '2', '3']) {
      store.observe('feishu', { user: { id, label: `User ${id}` } });
      now = new Date(now.getTime() + 1000);
    }

    expect(
      store.list({ freshWithinSeconds: 604800 }).users.map((user) => user.id),
    ).toEqual(['3', '2']);
  });

  // 【補足】書き込み時に、読み出しで使える最長期間（365 日）を超えた観測をファイルから削除することを検証する。
  // 読めない古いデータを溜め込まず、個人情報を不必要に残さないため。
  it('drops observations older than the maximum readable window on write', () => {
    const store = createStore();
    store.observe('wecom', {
      user: { id: 'stale-user', label: 'Stale User' },
    });
    now = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000 + 1000);
    store.observe('wecom', {
      user: { id: 'fresh-user', label: 'Fresh User' },
    });

    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as {
      observations: Array<{ user: { id: string } }>;
    };
    expect(persisted.observations.map((item) => item.user.id)).toEqual([
      'fresh-user',
    ]);
  });

  // 【補足】300 文字の ID はそのまま保持し（切ると別人と区別できなくなる）、表示名だけを 256 文字に切り詰めることを検証する。
  it('preserves complete IDs while truncating fallback labels', () => {
    const store = createStore();
    const longId = 'x'.repeat(300);

    store.observe('telegram', {
      user: { id: longId, label: longId },
      group: { id: longId, label: longId },
    });

    const group = store.list({ freshWithinSeconds: 604800 }).groups[0];
    expect(group?.id).toBe(longId);
    expect(group?.label).toBe('x'.repeat(256));
    expect(group?.users[0]?.id).toBe(longId);
    expect(group?.users[0]?.label).toBe('x'.repeat(256));
  });

  // 【補足】切り詰め位置が絵文字（UTF-16 のサロゲートペア 2 単位）の途中に来る場合、半端な片割れを残さず
  // 絵文字ごと落とすことを検証する（壊れた文字が JSON や画面に出るのを防ぐ）。
  it('does not split a Unicode surrogate pair when truncating labels', () => {
    const store = createStore();

    store.observe('feishu', {
      user: {
        id: 'user-1',
        label: `${'x'.repeat(255)}😀suffix`,
      },
    });

    expect(store.list({ freshWithinSeconds: 604800 }).users[0]?.label).toBe(
      'x'.repeat(255),
    );
  });

  // 【補足】Windows 以外では、ファイルを 0600（所有者のみ読み書き）、ディレクトリを 0700 で作ることを検証する。
  // 観測した連絡先は個人情報なので、他のユーザーから読めないようにする。
  it('uses private file permissions where supported', () => {
    createStore().observe('telegram', {
      user: { id: '1', label: 'User One' },
    });

    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
      expect(statSync(join(filePath, '..')).mode & 0o777).toBe(0o700);
    }
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      version: 1,
    });
  });

  // 【補足】未知のバージョンや壊れた JSON のファイルは、空として扱って上書きするのではなく例外にすることを検証する
  // （黙って既存データを消さないため）。
  it('rejects malformed or unsupported registries', () => {
    writeFileSync(filePath, JSON.stringify({ version: 2, observations: [] }));
    expect(() => createStore().list({ freshWithinSeconds: 604800 })).toThrow(
      'Unsupported observed contact registry version',
    );

    writeFileSync(filePath, '{');
    expect(() => createStore().list({ freshWithinSeconds: 604800 })).toThrow(
      'Invalid observed contact registry',
    );
  });
});
