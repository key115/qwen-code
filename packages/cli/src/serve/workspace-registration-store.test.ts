/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: serve/workspace-registration-store.ts（serve デーモンに追加登録された
// セカンダリワークスペース一覧を ~/.qwen/daemon/workspaces/<プライマリパスの sha256>.json に永続化するストア）の単体テスト。
// 実際の一時ディレクトリ（tempHome）をホームとして使い、本物のファイル I/O で次を検証する:
// - 追加・削除・表示名・並び順の永続化と、並行更新（プロセス内直列化＋ファイルロック）で変更が失われないこと
// - 件数上限（255 件）・サイズ上限（8MiB）・スキーマ・パス・表示名の厳格な検証（不正なら上書きせず例外＝fail closed）
// - シンボリックリンク拒否、古いロックの回復、ロック解放失敗時のエラー報告
// 呼び出し元の実装: serve/run-qwen-serve.ts（起動時の復元）、serve/routes/workspace-management.ts（HTTP API）。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorkspaceRegistrationStore,
  WorkspaceRegistrationStoreError,
  WorkspaceRegistrationStoreTooLargeError,
  WorkspaceDisplayNameValidationError,
  getWorkspaceRegistrationStorePath,
  normalizeWorkspaceDisplayName,
  normalizeWorkspaceOrder,
  workspaceRegistrationId,
  workspaceRegistrationScopeHash,
} from './workspace-registration-store.js';

// The ecs-qwen pool runs several jobs at once; under that contention these
// tests pass alone in milliseconds but blow the 15s ceiling without any
// real hang. Give that pool the raised budget its other suites already use.
//
// 日本語
// ecs-qwen の CI ランナープールは複数ジョブを同時に実行する。その競合下では、これらのテストは単独なら
// 数ミリ秒で通るのに、実際にはハングしていなくても 15 秒の上限を超えてしまう。そのため、このプールには
// 他のテストスイートが既に使っている引き上げた時間予算（60 秒）を与える。
const timeoutMs = process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')
  ? 60_000
  : 15_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

// 【補足】テストごとに作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ取り出した要素を返すので、削除対象の取り出しとリセットを同時に行える。
const cleanup: string[] = [];

// 【補足】ストアのホーム（本来の ~/.qwen 相当）として使う一時ディレクトリを作る。
async function tempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'qwen-workspace-store-'));
  cleanup.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('WorkspaceRegistrationStore', () => {
  // 【補足】UI の並び順（workspaceOrder）は登録一覧（workspaces）とは独立に保存され、別インスタンスから読んでも
  // 復元されること。並び順変更・改名・追加・削除を Promise.all で同時に実行しても、どの変更も失われないこと
  // （ロックによる直列化の確認）。別のプライマリのストアには並び順が漏れないこと（ファイルがプライマリごとに別）。
  it('persists order independently of registration membership and startup order', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.add('/work/second');
    await store.add('/work/third');
    const order = ['/work/third', '/work/primary', '/work/second'];
    await store.setWorkspaceOrder(order);
    const restored = new WorkspaceRegistrationStore('/work/primary', home);
    expect((await restored.read()).workspaceOrder).toEqual(order);
    expect((await restored.read()).workspaces).toEqual([
      '/work/second',
      '/work/third',
    ]);
    await Promise.all([
      restored.setWorkspaceOrder([...order].reverse()),
      store.setDisplayNameByIds(
        [workspaceRegistrationId('/work/second')],
        'Second',
      ),
      store.add('/work/fourth'),
      store.removeById(workspaceRegistrationId('/work/third')),
    ]);
    const snapshot = await restored.read();
    expect(snapshot.workspaceOrder).toEqual([...order].reverse());
    expect(
      snapshot.displayNames?.[workspaceRegistrationId('/work/second')],
    ).toBe('Second');
    expect(snapshot.workspaces).toEqual(['/work/second', '/work/fourth']);
    expect(
      (await new WorkspaceRegistrationStore('/other/primary', home).read())
        .workspaceOrder,
    ).toBeUndefined();
  });

  // 【補足】並び順の検証: null・オブジェクト・相対パス・重複・非文字列・NUL 文字・長すぎるパス・
  // 件数超過（257 件）・疎配列（new Array(2) は要素が穴になる）をすべて拒否すること。
  // 不正値の setWorkspaceOrder はファイルを書き換えない（before と同一）こと、
  // ファイルに不正な並び順が保存されていれば read() が例外になることを確認する。
  it('validates order before writing and rejects invalid stored metadata', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    expect((await store.read()).workspaceOrder).toBeUndefined();
    await store.setWorkspaceOrder(['/work/primary']);
    const before = await fs.readFile(store.filePath, 'utf8');
    for (const value of [
      null,
      {},
      ['relative'],
      ['/a', '/a'],
      [42],
      ['/bad\0path'],
      ['/' + 'x'.repeat(4096)],
      Array(257).fill('/a'),
      new Array<string>(2),
    ]) {
      expect(() => normalizeWorkspaceOrder(value)).toThrow();
    }
    await expect(store.setWorkspaceOrder(['/a', '/a'])).rejects.toThrow();
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(before);
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: [],
        workspaceOrder: ['relative'],
      }),
    );
    await expect(store.read()).rejects.toThrow(/absolute path/);
  });

  // 【補足】上限ちょうど（255 件）の登録を読めること、それ以上の add は上限エラーでファイルを変更しないこと。
  // add の第 3 引数 maxRegisteredWorkspaces はプライマリを含む上限なので、2 を渡すとセカンダリ上限は 1 になる。
  // 上限に達していても改名・削除はでき、1 件消せば再び追加できることも確認する。
  it('reads 255 named records independently of admission and preserves them on rejected add', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    const workspaces = Array.from(
      { length: 255 },
      (_, index) => `/work/${index}`,
    );
    const displayNames = Object.fromEntries(
      workspaces.map((cwd, index) => [
        workspaceRegistrationId(cwd),
        `Workspace ${index}`,
      ]),
    );
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const bytes = JSON.stringify({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces,
      displayNames,
    });
    await fs.writeFile(store.filePath, bytes);
    expect((await store.read()).workspaces).toHaveLength(255);
    await expect(store.add('/work/overflow')).rejects.toThrow(/limit of 255/);
    await expect(store.add('/work/overflow', undefined, 2)).rejects.toThrow(
      /limit of 1/,
    );
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(bytes);
    await store.setDisplayNameByIds(
      [workspaceRegistrationId(workspaces[0]!)],
      'Renamed',
    );
    await store.removeById(workspaceRegistrationId(workspaces[0]!));
    await store.add('/work/replacement', 'Replacement');
    expect((await store.read()).workspaces).toHaveLength(255);
  });

  // 【補足】最悪ケースのサイズ検証。'\ud800'（対になる文字のない単独サロゲート）は JSON.stringify で
  // "\ud800" という 6 バイトのエスケープ表現になるため、最大長（4096 文字）のパス 255 件と最大長（256 文字）の
  // 表示名でファイルが 6MiB 超になる。それでも上限 8MiB 未満に収まり、読み書きが往復（round-trip）できること。
  // ＝ 正当な最大構成が必ずサイズ上限内に収まるよう上限値が設計されていることを保証する。
  it('round-trips maximum-length escaped paths and names within the structural byte budget', async () => {
    const prefix = path.parse(path.resolve('/')).root;
    const primary = prefix + '\ud800'.repeat(4096 - prefix.length);
    const store = new WorkspaceRegistrationStore(primary, await tempHome());
    const workspaces = Array.from(
      { length: 255 },
      (_, index) =>
        prefix +
        index.toString().padStart(3, '0') +
        '\ud800'.repeat(4096 - prefix.length - 3),
    );
    const displayNames = Object.fromEntries(
      workspaces.map((cwd) => [
        workspaceRegistrationId(cwd),
        '\ud800'.repeat(256),
      ]),
    );
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const snapshot = {
      schemaVersion: 1 as const,
      primaryWorkspace: primary,
      workspaces,
      displayNames,
    };
    const bytes = JSON.stringify(snapshot, null, 2) + '\n';
    expect(Buffer.byteLength(bytes)).toBeGreaterThan(6 * 1024 * 1024);
    expect(Buffer.byteLength(bytes)).toBeLessThan(8 * 1024 * 1024);
    await fs.writeFile(store.filePath, bytes);
    expect(await store.read()).toEqual(snapshot);
    const id = workspaceRegistrationId(workspaces[0]!);
    await store.setDisplayNameByIds([id], 'Updated');
    expect((await store.read()).displayNames?.[id]).toBe('Updated');
  });

  // 【補足】ファイルに 256 件（上限超過）保存されていたら、read() も変更操作（removeById）も例外になり、
  // ファイルは変更されないこと（壊れた/不正なデータを勝手に修復しない）。
  it('rejects more than 255 structural records without permitting a mutation', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const bytes = JSON.stringify({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: Array.from({ length: 256 }, (_, index) => `/work/${index}`),
    });
    await fs.writeFile(store.filePath, bytes);
    await expect(store.read()).rejects.toThrow(/exceeds 255 entries/);
    await expect(
      store.removeById(workspaceRegistrationId('/work/0')),
    ).rejects.toThrow(/exceeds 255 entries/);
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(bytes);
  });

  // 【補足】同じファイルを指す 2 つのインスタンスが、残り 1 枠（上限 2 ＝ セカンダリ 1 件）に同時に追加しようとしたとき、
  // 成功するのは片方だけであること（重複・上限判定がロック下の最新データで行われる）。
  // other のホームは filePath（<home>/daemon/workspaces/<hash>.json）から 3 階層上がって同じ home を得ている。
  // Promise.allSettled は Promise.all と違い、失敗があっても全結果（fulfilled / rejected）を返す。
  it('admits only one concurrent writer into the final configured slot', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    const other = new WorkspaceRegistrationStore(
      '/work/primary',
      path.dirname(path.dirname(path.dirname(store.filePath))),
    );
    const results = await Promise.allSettled([
      store.add('/work/a', undefined, 2),
      other.add('/work/b', undefined, 2),
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect((await store.read()).workspaces).toHaveLength(1);
  });

  // 【補足】書き込み前のサイズチェック: read() を vi.spyOn でモックして巨大な表示名（8MiB）を含む
  // スナップショットを返させ、add 後のシリアライズ結果が上限を超えたら TooLargeError でファイルを置き換えないこと。
  it('rejects an oversized serialized update before replacing the file', async () => {
    const store = new WorkspaceRegistrationStore(
      '/work/primary',
      await tempHome(),
    );
    await store.add('/work/existing');
    const before = await fs.readFile(store.filePath);
    const original = await store.read();
    vi.spyOn(store, 'read').mockResolvedValue({
      ...original,
      displayNames: { large: 'x'.repeat(8 * 1024 * 1024) },
    });
    await expect(store.add('/work/new')).rejects.toBeInstanceOf(
      WorkspaceRegistrationStoreTooLargeError,
    );
    expect(await fs.readFile(store.filePath)).toEqual(before);
  });

  // 【補足】ファイル名はプライマリパスの完全な sha256（16 進 64 桁）で、<home>/daemon/workspaces/ 配下に置かれること。
  // ファイルが無ければ例外ではなく空のスナップショットを返すこと（初回起動時の挙動）。
  it('uses a full stable scope hash and returns an empty missing store', async () => {
    const home = await tempHome();
    const hash = workspaceRegistrationScopeHash('/work/primary');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(getWorkspaceRegistrationStorePath('/work/primary', home)).toBe(
      path.join(home, 'daemon', 'workspaces', `${hash}.json`),
    );
    await expect(
      new WorkspaceRegistrationStore('/work/primary', home).read(),
    ).resolves.toEqual({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: [],
    });
  });

  // 【補足】基本操作: 追加（初回 true / 重複 false）、ファイルのパーミッションが 0600（所有者のみ読み書き）であること
  // （Windows は POSIX パーミッションが無いので除外）、登録 ID での削除。
  it('persists, deduplicates, and removes workspace paths', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await expect(store.add('/work/secondary')).resolves.toBe(true);
    await expect(store.add('/work/secondary')).resolves.toBe(false);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary'],
    });
    if (process.platform !== 'win32') {
      expect((await fs.stat(store.filePath)).mode & 0o777).toBe(0o600);
    }
    const id = workspaceRegistrationId('/work/secondary');
    await expect(store.removeById(id)).resolves.toBe(true);
    await expect(store.read()).resolves.toMatchObject({ workspaces: [] });
  });

  // 【補足】表示名機能が入る前の旧形式ファイル（displayNames なし）も問題なく読めること（後方互換性）。
  it('reads legacy snapshots without display names', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: ['/work/secondary'],
      }),
    );

    await expect(store.read()).resolves.toEqual({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: ['/work/secondary'],
    });
  });

  // 【補足】add 時に表示名を保存できること。既に登録済みのパスへの add は false を返し、
  // 別の表示名・省略・空文字を渡しても既存の表示名を変えないこと（改名は setDisplayNameByIds の役割）。
  it('stores a display name when adding a registration', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const id = workspaceRegistrationId('/work/secondary');

    await expect(store.add('/work/secondary', 'Secondary')).resolves.toBe(true);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary'],
      displayNames: { [id]: 'Secondary' },
    });

    await expect(store.add('/work/secondary', 'Renamed')).resolves.toBe(false);
    await expect(store.add('/work/secondary')).resolves.toBe(false);
    await expect(store.add('/work/secondary', '')).resolves.toBe(false);
    await expect(store.read()).resolves.toMatchObject({
      displayNames: { [id]: 'Secondary' },
    });
  });

  // 【補足】登録を削除すると対応する表示名も消えること。表示名が 1 件も無くなれば displayNames キー自体が消える
  // （toEqual で完全一致を確認）。
  it('removes display names with their registrations', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const firstId = workspaceRegistrationId('/work/secondary-a');
    const secondId = workspaceRegistrationId('/work/secondary-b');
    await store.add('/work/secondary-a', 'First');
    await store.add('/work/secondary-b', 'Second');

    await expect(store.removeById(firstId)).resolves.toBe(true);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary-b'],
      displayNames: { [secondId]: 'Second' },
    });
    await expect(store.removeById(secondId)).resolves.toBe(true);
    await expect(store.read()).resolves.toEqual({
      schemaVersion: 1,
      primaryWorkspace: '/work/primary',
      workspaces: [],
    });
  });

  // 【補足】setDisplayNameByIds は複数 ID に同じ名前を設定し、実際に存在した ID の件数を返す（'missing' は数えない）。
  // 名前を省略するとクリアになり、全部消えれば displayNames プロパティ自体が無くなること。
  // 【推測】同じワークスペースが別名パス（エイリアス）で複数登録されている場合に一括で改名するための複数 ID 指定。
  it('sets and clears display names for every matching registration id', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const firstId = workspaceRegistrationId('/work/secondary-a');
    const secondId = workspaceRegistrationId('/work/secondary-b');
    const otherId = workspaceRegistrationId('/work/other');
    await store.add('/work/secondary-a', 'First');
    await store.add('/work/secondary-b', 'Second');
    await store.add('/work/other', 'Other');

    await expect(
      store.setDisplayNameByIds([firstId, secondId, 'missing'], 'Shared'),
    ).resolves.toBe(2);
    await expect(store.read()).resolves.toMatchObject({
      displayNames: {
        [firstId]: 'Shared',
        [secondId]: 'Shared',
        [otherId]: 'Other',
      },
    });

    await expect(store.setDisplayNameByIds([firstId, secondId])).resolves.toBe(
      2,
    );
    await expect(store.read()).resolves.toMatchObject({
      displayNames: { [otherId]: 'Other' },
    });
    await expect(store.setDisplayNameByIds([otherId])).resolves.toBe(1);
    await expect(store.read()).resolves.not.toHaveProperty('displayNames');
    await expect(
      store.setDisplayNameByIds(['missing'], 'Ignored'),
    ).resolves.toBe(0);
    await expect(store.read()).resolves.not.toHaveProperty('displayNames');
  });

  // 【補足】表示名の正規化: 前後の空白は除去し、空白のみなら undefined（表示名なし）。
  // 256 文字までは許可（除去後に 256 文字なら可）、257 文字・改行・NUL・DEL（0x7F）などの制御文字・非文字列は
  // WorkspaceDisplayNameValidationError で拒否する。
  it('normalizes empty display names and rejects invalid values', () => {
    expect(normalizeWorkspaceDisplayName('')).toBeUndefined();
    expect(normalizeWorkspaceDisplayName('   ')).toBeUndefined();
    expect(normalizeWorkspaceDisplayName('  Workspace  ')).toBe('Workspace');
    expect(normalizeWorkspaceDisplayName('\tWorkspace\n')).toBe('Workspace');
    expect(normalizeWorkspaceDisplayName('\t\r\n')).toBeUndefined();
    expect(normalizeWorkspaceDisplayName('x'.repeat(256))).toBe(
      'x'.repeat(256),
    );
    expect(normalizeWorkspaceDisplayName(`${'x'.repeat(256)} `)).toBe(
      'x'.repeat(256),
    );
    for (const invalid of [
      'x'.repeat(257),
      'line\nbreak',
      'nul\0byte',
      `delete${String.fromCharCode(0x7f)}`,
      42,
    ]) {
      expect(() => normalizeWorkspaceDisplayName(invalid)).toThrow(
        WorkspaceDisplayNameValidationError,
      );
    }
  });

  // 【補足】存在しない ID の削除は例外ではなく false を返し、既存の登録に影響しないこと。
  it('returns false when removing a missing workspace id', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await expect(store.add('/work/secondary')).resolves.toBe(true);
    await expect(store.removeById('missing')).resolves.toBe(false);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/secondary'],
    });
  });

  // 【補足】Windows のみ実行（it.skipIf は条件が真ならスキップ）。大文字小文字だけが違うパスは同一とみなして
  // 重複登録しないこと。保存されるのは最初に登録した表記のまま。
  it.skipIf(process.platform !== 'win32')(
    'deduplicates workspace paths case-insensitively on Windows',
    async () => {
      const home = await tempHome();
      const store = new WorkspaceRegistrationStore('C:\\work\\primary', home);
      await expect(store.add('C:\\Work\\Secondary')).resolves.toBe(true);
      await expect(store.add('c:\\work\\secondary')).resolves.toBe(false);
      await expect(store.read()).resolves.toMatchObject({
        workspaces: ['C:\\Work\\Secondary'],
      });
    },
  );

  // 【補足】removeByIds は複数 ID を 1 回の書き込みでまとめて削除し、削除件数を返すこと（存在しない ID は無視）。
  // 空配列なら 0。生パスと正規化済みパスのように、同じワークスペースの複数の登録 ID を一括で消す用途を想定。
  it('removes multiple raw and canonical registration identities atomically', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await store.add('/work/raw-alias-a');
    await store.add('/work/raw-alias-b');
    await store.add('/work/other');

    await expect(
      store.removeByIds([
        workspaceRegistrationId('/work/raw-alias-a'),
        workspaceRegistrationId('/work/raw-alias-b'),
        'missing',
      ]),
    ).resolves.toBe(2);
    await expect(store.read()).resolves.toMatchObject({
      workspaces: ['/work/other'],
    });
    await expect(store.removeByIds([])).resolves.toBe(0);
  });

  // 【補足】プライマリが相対パスならコンストラクタで例外。プライマリ自身をセカンダリとして add すると例外で、
  // その場合はファイルが作られない（ENOENT のまま）ことを確認する。
  it('rejects invalid primary and primary-as-secondary inputs', async () => {
    const home = await tempHome();
    expect(() => new WorkspaceRegistrationStore('relative', home)).toThrow(
      /primaryWorkspace must be an absolute path/,
    );
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await expect(store.add('/work/primary')).rejects.toThrow(
      /Primary workspace cannot be stored/,
    );
    await expect(fs.stat(store.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】別インスタンスからの同時 add が両方とも反映されること（読み込み→変更→書き込みの間に
  // 他方の書き込みで上書きされる「更新の消失（lost update）」が起きない）。
  it('serializes concurrent updates without losing either workspace', async () => {
    const home = await tempHome();
    const first = new WorkspaceRegistrationStore('/work/primary', home);
    const second = new WorkspaceRegistrationStore('/work/primary', home);
    await Promise.all([
      first.add('/work/secondary-a'),
      second.add('/work/secondary-b'),
    ]);
    expect((await first.read()).workspaces.sort()).toEqual([
      '/work/secondary-a',
      '/work/secondary-b',
    ]);
  });

  // 【補足】JSON として壊れたファイルがあれば add は WorkspaceRegistrationStoreError になり、
  // ファイルを空の状態で上書きしない（ユーザーの登録情報を失わない）こと。
  it('refuses a malformed store without overwriting it', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(store.filePath, '{broken', 'utf8');
    await expect(store.add('/work/secondary')).rejects.toBeInstanceOf(
      WorkspaceRegistrationStoreError,
    );
    expect(await fs.readFile(store.filePath, 'utf8')).toBe('{broken');
  });

  // 【補足】ファイル内の primaryWorkspace がこのストアのプライマリと異なる（ハッシュ衝突やファイル取り違え）場合は
  // 例外にしてファイルを上書きしないこと。
  it('refuses a primary-scope mismatch without overwriting it', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const mismatched = JSON.stringify({
      schemaVersion: 1,
      primaryWorkspace: '/work/different-primary',
      workspaces: ['/work/secondary'],
    });
    await fs.writeFile(store.filePath, mismatched, 'utf8');

    await expect(store.add('/work/other')).rejects.toThrow(
      /primary does not match/,
    );
    expect(await fs.readFile(store.filePath, 'utf8')).toBe(mismatched);
  });

  // 【補足】未対応のスキーマバージョン（2）と、重複パスを含むファイルを読み込みで拒否すること。
  it('rejects unknown schema versions and duplicate entries', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 2,
        primaryWorkspace: '/work/primary',
        workspaces: [],
      }),
    );
    await expect(store.read()).rejects.toThrow(/Unsupported.*schema 2/);

    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces: ['/work/secondary', '/work/secondary'],
      }),
    );
    await expect(store.read()).rejects.toThrow(/duplicate paths/);
  });

  // 【補足】it.each によるパラメータ化テスト（JUnit の @ParameterizedTest に相当）。各行は
  // [説明, ファイルに保存する displayNames の値, 期待するエラーメッセージの正規表現]。%s に説明が入る。
  // 保存済み表示名の不正（配列、未登録 ID、空文字、非文字列、257 文字、制御文字）を read() で拒否することを確認する。
  it.each([
    ['a non-object map', [], /displayNames must be an object/],
    [
      'an unknown registration id',
      { missing: 'Name' },
      /unknown registration id/,
    ],
    [
      'an empty stored name',
      { [workspaceRegistrationId('/work/secondary')]: '' },
      /must not be empty/,
    ],
    [
      'a non-string stored name',
      { [workspaceRegistrationId('/work/secondary')]: 42 },
      /must be a string/,
    ],
    [
      'an oversized stored name',
      { [workspaceRegistrationId('/work/secondary')]: 'x'.repeat(257) },
      /exceeds 256 characters/,
    ],
    [
      'a stored name with control characters',
      { [workspaceRegistrationId('/work/secondary')]: 'line\nbreak' },
      /control characters/,
    ],
  ])(
    'rejects displayNames with %s',
    async (_description, displayNames, error) => {
      const home = await tempHome();
      const store = new WorkspaceRegistrationStore('/work/primary', home);
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: ['/work/secondary'],
          displayNames,
        }),
      );

      await expect(store.read()).rejects.toThrow(error);
    },
  );

  // 【補足】設定で上限を下げた場合（プライマリ込み 25 ＝ セカンダリ 24）、既に 24 件あれば追加を拒否し、
  // 既存の登録はそのまま残ること。
  it('rejects additions after reaching an explicitly lowered secondary workspace limit', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const workspaces = Array.from(
      { length: 24 },
      (_, index) => `/work/secondary-${index}`,
    );
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        primaryWorkspace: '/work/primary',
        workspaces,
      }),
    );

    await expect(store.add('/work/overflow', undefined, 25)).rejects.toThrow(
      /limit of 24 reached/,
    );
    await expect(store.read()).resolves.toMatchObject({ workspaces });
  });

  // 【補足】ストアファイルがシンボリックリンクなら読み込みを拒否すること（リンク先の任意ファイルを読み書きさせる攻撃の防止）。
  it('rejects a symlink store', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    const target = path.join(home, 'target.json');
    await fs.writeFile(target, '{}');
    await fs.symlink(target, store.filePath);
    await expect(store.read()).rejects.toThrow(/regular file/);
  });

  // 【補足】ファイルの同一性を検証できない環境（O_NOFOLLOW が無く、かつ inode が 0 になるボリューム）を再現し、
  // 「identity could not be verified」というストアエラーで安全側に失敗することを検証する。
  // モックの手順:
  // 1. vi.resetModules() でモジュールキャッシュを消し、vi.doMock('node:fs') で fs を差し替える
  //    （doMock は vi.mock と違い巻き上げ（hoisting）されないので、テスト内で動的に設定できる）。
  // 2. lstat の結果を Proxy で包み、ino（inode 番号）だけ 0 を返す。constants.O_NOFOLLOW も undefined にする。
  // 3. 差し替え後に動的 import でストアのモジュールを読み込み直す。
  // finally で doUnmock / resetModules して他のテストに影響を残さない。
  it('reports an unverifiable store identity as a store error', async () => {
    const home = await tempHome();
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const modifiedPromises = {
        ...actual.promises,
        lstat: vi.fn(
          async (...args: Parameters<typeof actual.promises.lstat>) => {
            const stats = await actual.promises.lstat(...args);
            return new Proxy(stats, {
              get: (target, property, receiver) =>
                property === 'ino'
                  ? 0
                  : Reflect.get(target, property, receiver),
            });
          },
        ),
      };
      const modified = {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
        promises: modifiedPromises,
      };
      return { ...modified, default: modified };
    });
    try {
      const storeModule = await import('./workspace-registration-store.js');
      const store = new storeModule.WorkspaceRegistrationStore(
        '/work/primary',
        home,
      );
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: [],
        }),
      );

      await expect(store.read()).rejects.toThrow(
        /identity could not be verified/,
      );
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  // 【補足】8MiB + 1 バイトのファイルはサイズ上限超過として読み込みを拒否すること（巨大ファイルでのメモリ枯渇対策）。
  it('rejects an oversized store', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    await fs.mkdir(path.dirname(store.filePath), { recursive: true });
    await fs.writeFile(store.filePath, Buffer.alloc(8 * 1024 * 1024 + 1));
    await expect(store.read()).rejects.toThrow(/exceeds 8388608 bytes/);
  });

  // 【補足】クラッシュしたプロセスが残したロック（proper-lockfile は <file>.lock ディレクトリで表現）を想定。
  // mtime を 20 秒前にして stale（既定 10 秒更新が無い）と判定させ、add が成功し、
  // 完了後にロックディレクトリが消えていることを確認する。
  it('recovers an orphaned stale lock', async () => {
    const home = await tempHome();
    const store = new WorkspaceRegistrationStore('/work/primary', home);
    const lockPath = `${store.filePath}.lock`;
    await fs.mkdir(lockPath, { recursive: true });
    const staleTime = new Date(Date.now() - 20_000);
    await fs.utimes(lockPath, staleTime, staleTime);

    await expect(store.add('/work/secondary')).resolves.toBe(true);
    await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】書き込みは成功したがロック解放（release）に失敗した場合、WorkspaceRegistrationStoreCommittedError
  // （＝変更は反映済み）で報告されること。proper-lockfile をモックし、lock() が「呼ぶと例外を投げる release 関数」を返すようにする。
  // ファイル上では削除が反映済み（workspaces が空、displayNames も消えている）であることを確認する。
  // 呼び出し側（HTTP ルート）は CommittedError を見て「変更は成功した」と扱える。
  it('reports lock release failure after a committed write', async () => {
    const home = await tempHome();
    vi.resetModules();
    vi.doMock('proper-lockfile', () => ({
      default: {
        lock: vi.fn(async () => async () => {
          throw new Error('release failed');
        }),
      },
    }));
    try {
      const storeModule = await import('./workspace-registration-store.js');
      const store = new storeModule.WorkspaceRegistrationStore(
        '/work/primary',
        home,
      );
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: ['/work/secondary'],
          displayNames: {
            [storeModule.workspaceRegistrationId('/work/secondary')]:
              'Secondary',
          },
        }),
      );

      await expect(
        store.removeByIds([
          storeModule.workspaceRegistrationId('/work/secondary'),
        ]),
      ).rejects.toBeInstanceOf(
        storeModule.WorkspaceRegistrationStoreCommittedError,
      );
      expect(
        JSON.parse(await fs.readFile(store.filePath, 'utf8')),
      ).toMatchObject({ workspaces: [] });
      expect(
        JSON.parse(await fs.readFile(store.filePath, 'utf8')),
      ).not.toHaveProperty('displayNames');
    } finally {
      vi.doUnmock('proper-lockfile');
      vi.resetModules();
    }
  });

  // 【補足】書き込みもロック解放も両方失敗した場合、本来の原因である書き込みエラーが投げられ、
  // 解放エラーはその cause（Java の例外チェーンに相当）に添付されること。
  // atomicWriteFile を失敗させるため @qwen-code/qwen-code-core の barrel（パッケージルート）をモックしている。
  it('preserves the write failure when lock release also fails', async () => {
    const home = await tempHome();
    const writeError = new Error('write failed');
    const releaseError = new Error('release failed');
    vi.resetModules();
    vi.doMock('proper-lockfile', () => ({
      default: {
        lock: vi.fn(async () => async () => {
          throw releaseError;
        }),
      },
    }));
    // The read path uses the leaf noFollowOpen export, so this barrel mock
    // remains limited to the deferred write helper under test.
    //
    // 日本語
    // 読み込み経路は末端モジュール（leaf）の noFollowOpen エクスポートを使うため、この barrel（パッケージルート）の
    // モックの影響は、テスト対象である遅延読み込みされる書き込みヘルパー（atomicWriteFile）だけにとどまる。
    vi.doMock('@qwen-code/qwen-code-core', async (importOriginal) => {
      const actual =
        await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
      return {
        ...actual,
        atomicWriteFile: vi.fn().mockRejectedValue(writeError),
      };
    });
    try {
      const storeModule = await import('./workspace-registration-store.js');
      const store = new storeModule.WorkspaceRegistrationStore(
        '/work/primary',
        home,
      );
      await fs.mkdir(path.dirname(store.filePath), { recursive: true });
      await fs.writeFile(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: '/work/primary',
          workspaces: ['/work/secondary'],
        }),
      );

      await expect(
        store.removeByIds([
          storeModule.workspaceRegistrationId('/work/secondary'),
        ]),
      ).rejects.toBe(writeError);
      expect(writeError.cause).toBe(releaseError);
    } finally {
      vi.doUnmock('proper-lockfile');
      vi.doUnmock('@qwen-code/qwen-code-core');
      vi.resetModules();
    }
  });
});
