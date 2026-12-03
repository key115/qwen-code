/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-organization-service.ts の SessionOrganizationService の単体テスト。
// セッション一覧の「整理情報」（ユーザー定義グループの名前・色・並び順、セッションのグループ所属、
// 色タグ、ピン留め）を `session-organization.v1.json` サイドカーに保存するサービスを検証する。
// 主な観点:
//   1. グループの作成・更新・削除と入力検証（重複名、不正文字、色、件数上限 200）
//   2. ピン留め・色タグ・グループ所属が互いに独立して保存されること
//   3. 壊れた/将来版のストアを読むときは空として扱い警告は 1 回だけ、ただし上書きはしない（データ保護）
//   4. isSessionPinnedStrict() は「壊れている」と「ピン留めされていない」を区別する（worktree 削除判定用）
// 環境変数 QWEN_RUNTIME_DIR を一時ディレクトリに向け、実ファイルで検証する（モックなし）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GROUP_COLOR_OPTIONS,
  SessionOrganizationService,
} from './session-organization-service.js';
import type {
  CreateSessionGroupInput,
  UpdateSessionOrganizationInput,
} from './session-organization-service.js';

describe('SessionOrganizationService', () => {
  // 【補足】テスト共通の状態。warnings にはサービスが報告した警告文が溜まり、内容と回数を検証する。
  let previousRuntimeDir: string | undefined;
  let runtimeDir: string;
  let service: SessionOrganizationService;
  let warnings: string[];

  // 【補足】固定のワークスペースパス、セッション ID 2 つ（UUID）、保存用の固定タイムスタンプ T。
  const cwd = '/workspace/project';
  const sessionIdA = '550e8400-e29b-41d4-a716-446655440000';
  const sessionIdB = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
  const T = '2026-01-01T00:00:00.000Z';

  // 【補足】以下はテストを短く書くための小さなヘルパー群（アロー関数の定数）:
  //   newService: 警告を warnings に集める新しいサービスインスタンス（再起動の再現にも使う）
  //   group / updateOrg: グループ作成・セッション整理情報更新の省略形
  //   sessionEntry: スナップショットから特定セッションの整理情報を取り出す
  //   storedGroup: ストアファイルに直接書くグループ JSON の形
  /** A service over the same store that reports into `warnings`. （同じストアを対象とし、警告を `warnings` に報告するサービスを作る。） */
  const newService = () =>
    new SessionOrganizationService(cwd, (warning) => {
      warnings.push(warning);
    });
  const group = (name: string, color: CreateSessionGroupInput['color']) =>
    service.createGroup({ name, color });
  const updateOrg = (id: string, input: UpdateSessionOrganizationInput) =>
    service.updateSessionOrganization(id, input);
  const sessionEntry = async (id: string) =>
    (await service.readSnapshot()).sessions.get(id);
  const storedGroup = (id: string, name: string, color: string, order = 0) => ({
    id,
    name,
    color,
    order,
    createdAt: T,
    updatedAt: T,
  });

  // 【補足】ストアファイルに任意の文字列を直接書く（壊れた JSON 等を用意するため）。
  // seedStore はスキーマ版・グループ・セッションを指定して正しい形の JSON を書く。
  async function writeStore(content: string): Promise<void> {
    await fs.mkdir(path.dirname(service.getStorePath()), { recursive: true });
    await fs.writeFile(service.getStorePath(), content, 'utf8');
  }
  const seedStore = (
    groups: unknown[],
    sessions: Record<string, unknown>,
    schemaVersion = 1,
  ) => writeStore(JSON.stringify({ schemaVersion, groups, sessions }));

  // 【補足】QWEN_RUNTIME_DIR を退避してから一時ディレクトリに差し替え、afterEach で元に戻す。
  // process.env はプロセス全体で共有されるため、戻さないと他のテストに影響する。
  beforeEach(async () => {
    previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-org-'));
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    warnings = [];
    service = newService();
  });

  afterEach(async () => {
    if (previousRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
    }
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】初期状態ではユーザーグループが 0 件で、選択可能な色の一覧（固定）が返ること。
  it('starts with no user groups and exposes fixed color options', async () => {
    const catalog = await service.listGroups();

    expect(catalog.groups).toEqual([]);
    expect(catalog.colorOptions).toEqual(GROUP_COLOR_OPTIONS);
  });

  // 【補足】名前の前後空白は trim され、order は 0 から振られる。大文字小文字だけ違う名前は
  // 'group_name_conflict' で拒否され、更新では名前・色・並び順をまとめて変更できることを確認する。
  it('creates, updates, and rejects duplicate group names case-insensitively', async () => {
    const created = await group(' Frontend ', 'blue');

    expect(created).toEqual(
      expect.objectContaining({ name: 'Frontend', color: 'blue', order: 0 }),
    );

    await expect(group('frontend', 'green')).rejects.toMatchObject({
      code: 'group_name_conflict',
    });

    const renamed = await service.updateGroup(created.id, {
      name: 'UI',
      color: 'purple',
      order: 5,
    });

    expect(renamed).toEqual(
      expect.objectContaining({
        id: created.id,
        name: 'UI',
        color: 'purple',
        order: 5,
      }),
    );
  });

  // 【補足】グループ（セッション単位の色タグではない）には #RRGGBB 形式の任意色が使え、
  // trim と小文字化で正規化されること、再起動（新しいインスタンス）後も保存値が読めることを確認する。
  // `as never` は型定義上の色リテラル以外を渡すためのキャスト。
  it('accepts and normalizes custom hex colors for named groups', async () => {
    const created = await group('Custom', ' #12ABef ' as never);
    expect(created.color).toBe('#12abef');

    const updated = await service.updateGroup(created.id, {
      color: ' #FEDCBA ' as never,
    });
    expect(updated.color).toBe('#fedcba');

    const catalog = await service.listGroups();
    expect(catalog.groups[0]?.color).toBe('#fedcba');
    expect(catalog.colorOptions).toEqual(GROUP_COLOR_OPTIONS);

    const restarted = new SessionOrganizationService(cwd);
    expect((await restarted.listGroups()).groups[0]?.color).toBe('#fedcba');
  });

  // 【補足】名前に制御文字（タブ・DEL）、ゼロ幅スペース、右から左への上書き文字（RLO、表示を偽装できる）
  // を含むと拒否されること、未定義の色名や 3 桁の短縮 16 進色も拒否されることを確認する。
  it('rejects invalid group names and colors', async () => {
    for (const name of ['Bad\tName', 'Bad\u007fName', '​', 'Bad‮Name']) {
      await expect(group(name, 'blue')).rejects.toMatchObject({
        code: 'invalid_group_name',
        field: 'name',
      });
    }
    for (const [name, color] of [
      ['Feature', 'pink'],
      ['Short Hex', '#abc'],
    ]) {
      await expect(group(name, color as never)).rejects.toMatchObject({
        code: 'invalid_group_color',
        field: 'color',
      });
    }
  });

  // 【補足】新しいグループの order は「現在の最大値 + 1」。削除で欠番が出ても重複しないことを確認する。
  it('assigns new group order after the current maximum order', async () => {
    const first = await group('First', 'red');
    const second = await group('Second', 'green');
    await service.updateGroup(second.id, { order: 10 });
    await service.deleteGroup(first.id);

    const third = await group('Third', 'blue');

    expect(third.order).toBe(11);
  });

  // 【補足】最大値 + 1 が Number.MAX_SAFE_INTEGER を超えないよう上限で頭打ちになること
  // （超えると JavaScript の数値が整数として正確に表せなくなるため）。
  it('clamps new group order at the maximum safe integer', async () => {
    const first = await group('First', 'red');
    await service.updateGroup(first.id, { order: Number.MAX_SAFE_INTEGER });

    const second = await group('Second', 'green');

    expect(second.order).toBe(Number.MAX_SAFE_INTEGER);
  });

  // 【補足】グループ数の上限 200 に達したストアでは、新規作成が 'group_limit_reached' で拒否される。
  it('rejects creating more than 200 groups', async () => {
    await seedStore(
      Array.from({ length: 200 }, (_, index) =>
        storedGroup(`group-${index}`, `Group ${index}`, 'blue', index),
      ),
      {},
    );

    await expect(group('Overflow', 'red')).rejects.toMatchObject({
      code: 'group_limit_reached',
    });
  });

  // 【補足】将来のバージョンで追加された未知の色（'teal'）を持つグループは消さずに 'blue' で代用し、
  // セッションの所属も保つ。警告は同じ内容なら新しいインスタンスから読んでも 1 回だけ（重複警告を抑止）。
  it('keeps groups with unsupported stored colors by falling back and warning once', async () => {
    await seedStore([storedGroup('group-future', 'Future', 'teal')], {
      [sessionIdA]: { groupId: 'group-future', updatedAt: T },
    });

    await expect(service.listGroups()).resolves.toEqual({
      groups: [
        expect.objectContaining({
          id: 'group-future',
          name: 'Future',
          color: 'blue',
        }),
      ],
      colorOptions: GROUP_COLOR_OPTIONS,
    });
    expect(await sessionEntry(sessionIdA)).toEqual(
      expect.objectContaining({ groupId: 'group-future' }),
    );
    await newService().listGroups();

    expect(warnings).toEqual([
      'Session group "Future" (id: group-future) uses unsupported color "teal"; using "blue"',
    ]);
  });

  // 【補足】ストア上で大文字小文字違いの重複名があれば、後のもの（group-b）を捨てて警告する。
  it('warns when dropping duplicate group names from the sidecar', async () => {
    await seedStore(
      [
        storedGroup('group-a', 'Work', 'red'),
        storedGroup('group-b', 'work', 'blue', 1),
      ],
      {},
    );

    await expect(service.listGroups()).resolves.toEqual({
      groups: [expect.objectContaining({ id: 'group-a', name: 'Work' })],
      colorOptions: GROUP_COLOR_OPTIONS,
    });
    expect(warnings).toEqual([
      'Dropped duplicate session group by name: "work" (id: group-b)',
    ]);
  });

  // 【補足】ピン留めとグループ所属を同時に設定でき、ピン留め時刻 pinnedAt が記録されること。
  it('pins sessions and assigns them to a single custom group', async () => {
    const release = await group('Release', 'red');

    const org = await updateOrg(sessionIdA, {
      isPinned: true,
      groupId: release.id,
    });

    expect(org).toEqual(
      expect.objectContaining({ groupId: release.id, isPinned: true }),
    );
    expect(org.pinnedAt).toEqual(expect.any(String));
    expect(await sessionEntry(sessionIdA)).toEqual(
      expect.objectContaining({ groupId: release.id, isPinned: true }),
    );
  });

  // 【補足】ピン留め解除で pinnedAt が消え、グループは未所属（null）のままであること。
  it('unpins a session and clears pinnedAt', async () => {
    await updateOrg(sessionIdA, { isPinned: true });

    const org = await updateOrg(sessionIdA, { isPinned: false });

    expect(org).toEqual(
      expect.objectContaining({ groupId: null, isPinned: false }),
    );
    expect(org.pinnedAt).toBeUndefined();
    expect(await sessionEntry(sessionIdA)).toEqual(
      expect.objectContaining({ isPinned: false }),
    );
  });

  // 【補足】空の更新 {} は何も変えない。updatedAt も更新されずファイル内容がバイト単位で同じであることを、
  // 5ms 待ってから（時刻が変わりうる状況で）確認している。
  it('treats an empty session organization update as a no-op', async () => {
    const pinned = await updateOrg(sessionIdA, { isPinned: true });
    const storeBefore = await fs.readFile(service.getStorePath(), 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const org = await updateOrg(sessionIdA, {});

    expect(org).toEqual(pinned);
    await expect(fs.readFile(service.getStorePath(), 'utf8')).resolves.toBe(
      storeBefore,
    );
  });

  // 【補足】存在しないグループの更新や、存在しないグループへの割り当ては 'group_not_found' で拒否する。
  it('rejects unknown group updates and assignments', async () => {
    await expect(
      service.updateGroup('missing-group', { name: 'Missing' }),
    ).rejects.toMatchObject({ code: 'group_not_found', field: 'groupId' });

    await expect(
      updateOrg(sessionIdA, { groupId: 'missing-group' }),
    ).rejects.toMatchObject({ code: 'group_not_found', field: 'groupId' });
  });

  // 【補足】グループを削除すると、所属していたセッションの groupId は null になるが、
  // ピン留め状態は失われないこと（削除が他の整理情報を巻き込まないこと）を確認する。
  it('deleting a group clears session references without losing pinned state', async () => {
    const research = await group('Research', 'yellow');
    await updateOrg(sessionIdA, { isPinned: true, groupId: research.id });
    await updateOrg(sessionIdB, { groupId: research.id });

    await service.deleteGroup(research.id);

    const snapshot = await service.readSnapshot();
    expect(snapshot.groups).toEqual([]);
    expect(snapshot.sessions.get(sessionIdA)).toEqual(
      expect.objectContaining({ groupId: null, isPinned: true }),
    );
    expect(snapshot.sessions.get(sessionIdB)).toEqual(
      expect.objectContaining({ groupId: null, isPinned: false }),
    );
  });

  // 【補足】セッション単位の「クイック色タグ」を設定・解除（null）できること。
  it('assigns and clears a quick color grouping tag', async () => {
    const assigned = await updateOrg(sessionIdA, { color: 'green' });
    expect(assigned).toEqual(
      expect.objectContaining({ color: 'green', groupId: null }),
    );
    expect(await sessionEntry(sessionIdA)).toEqual(
      expect.objectContaining({ color: 'green' }),
    );

    const cleared = await updateOrg(sessionIdA, { color: null });
    expect(cleared.color).toBeNull();
    expect((await sessionEntry(sessionIdA))?.color).toBeNull();
  });

  // 【補足】セッションの色タグは固定パレットのみ。16 進色や前後に空白のある名前は拒否される
  // （グループ色とは許可範囲が異なる点に注意）。
  it('rejects unsupported session colors', async () => {
    for (const color of ['pink', '#12abef', ' blue ']) {
      await expect(
        updateOrg(sessionIdA, { color: color as never }),
      ).rejects.toMatchObject({ code: 'invalid_group_color', field: 'color' });
    }
  });

  it('keeps color, group, and pin independent in the store', async () => {
    const docs = await group('Docs', 'blue');
    // 日本語
    // Core は与えられたフィールドだけを正確に記録し、もう一方のグループ化の軸を自動でクリアすることはない
    // （「色タグかグループのどちらか一方」という規則は UI 側が明示的に強制する）。
    // Core records exactly the fields provided; it never auto-clears the other
    // grouping dimension (the UI enforces the single-choice rule explicitly).
    await updateOrg(sessionIdA, { groupId: docs.id });
    const withColor = await updateOrg(sessionIdA, {
      color: 'red',
      isPinned: true,
    });
    expect(withColor).toEqual(
      expect.objectContaining({
        color: 'red',
        groupId: docs.id,
        isPinned: true,
      }),
    );
  });

  // 【補足】ストア上の未知のセッション色は null に正規化される（グループ色と違い代用色は使わない）。
  it('normalizes unknown stored session colors to null', async () => {
    await seedStore([], {
      [sessionIdA]: { groupId: null, color: 'teal', updatedAt: T },
    });

    expect(await sessionEntry(sessionIdA)).toEqual(
      expect.objectContaining({ color: null }),
    );
  });

  // 【補足】存在しないグループを参照するセッションは groupId: null として読まれ、警告は 1 回だけ出る。
  it('warns once when reading orphaned group references', async () => {
    await seedStore([], {
      [sessionIdA]: { groupId: 'missing-group', updatedAt: T },
    });

    expect(await sessionEntry(sessionIdA)).toEqual(
      expect.objectContaining({ groupId: null, isPinned: false }),
    );
    await service.readSnapshot();
    await newService().readSnapshot();

    expect(warnings).toEqual([
      `Dropped orphaned session group reference: session ${sessionIdA} references missing group missing-group`,
    ]);
  });

  // 【補足】オブジェクトでない壊れたセッションエントリは読み飛ばし、警告は 1 回だけ出る。
  it('warns once when reading malformed session entries', async () => {
    await seedStore([], { [sessionIdA]: 'bad-entry' });

    const snapshot = await service.readSnapshot();
    expect(snapshot.sessions.has(sessionIdA)).toBe(false);
    await newService().readSnapshot();

    expect(warnings).toEqual([
      `Dropped malformed session organization entry: ${sessionIdA}`,
    ]);
  });

  // 【補足】isSessionPinnedStrict(): ストアファイルが無い・空でも「ピン留めなし（false）」とし、
  // ピン留め・解除の状態を正しく返すことを確認する。
  it('reads pin state strictly without treating a missing store as corrupt', async () => {
    await expect(service.isSessionPinnedStrict(sessionIdA)).resolves.toBe(
      false,
    );
    await seedStore([], {});
    await expect(service.isSessionPinnedStrict(sessionIdA)).resolves.toBe(
      false,
    );
    await updateOrg(sessionIdA, { isPinned: true });
    await expect(service.isSessionPinnedStrict(sessionIdA)).resolves.toBe(true);
    await expect(service.isSessionPinnedStrict(sessionIdB)).resolves.toBe(
      false,
    );
    await updateOrg(sessionIdA, { isPinned: false });
    await expect(service.isSessionPinnedStrict(sessionIdA)).resolves.toBe(
      false,
    );
  });

  // 【補足】ストアが壊れている（sessions 欠落、不正エントリ、未対応スキーマ版、不正 JSON）ときは
  // false ではなく例外を投げること。「壊れて読めない」を「ピン留めされていない」と誤解すると、
  // worktree-retention.ts がピン留めされたセッションの作業ツリーを削除してしまう恐れがあるため。
  it('does not treat damaged pin state as an unpinned session', async () => {
    await writeStore(JSON.stringify({ schemaVersion: 1, groups: [] }));
    await expect(service.isSessionPinnedStrict(sessionIdA)).rejects.toThrow(
      'session organization store sessions is not an object',
    );

    await seedStore([], { [sessionIdA]: { pinnedAt: null } });
    await expect(service.isSessionPinnedStrict(sessionIdA)).rejects.toThrow(
      `invalid session organization entry: ${sessionIdA}`,
    );

    await seedStore([], { [sessionIdA]: { pinnedAt: T } }, 2);
    await expect(service.isSessionPinnedStrict(sessionIdA)).rejects.toThrow(
      'store schema is unsupported',
    );

    await writeStore('{not-json');
    await expect(service.isSessionPinnedStrict(sessionIdA)).rejects.toThrow();
  });

  // 【補足】壊れたストアは読込では空として扱い（一覧表示を止めない）、警告は 1 回だけ出す。
  // 一方で書き込み（グループ作成）は 'session_organization_store_unreadable' で拒否し、
  // ユーザーのデータを上書きで失わないよう元のファイル内容を保つ。
  it('treats a malformed sidecar as empty for reads and refuses to overwrite it', async () => {
    await writeStore('{not-json');

    await expect(service.listGroups()).resolves.toEqual({
      groups: [],
      colorOptions: GROUP_COLOR_OPTIONS,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Failed to read session organization store');
    await service.listGroups();
    expect(warnings).toHaveLength(1);

    await expect(group('Fixed', 'orange')).rejects.toMatchObject({
      code: 'session_organization_store_unreadable',
    });
    await expect(group('Fixed Again', 'orange')).rejects.toThrow(
      'Delete the file to reset session organization',
    );

    await expect(fs.readFile(service.getStorePath(), 'utf8')).resolves.toBe(
      '{not-json',
    );
  });

  // 【補足】未対応のスキーマ版を読んだ際の警告に、検出した版と期待する版が含まれること。
  it('includes schema version details in unreadable store warnings', async () => {
    await seedStore([], {}, 2);

    await expect(service.listGroups()).resolves.toEqual({
      groups: [],
      colorOptions: GROUP_COLOR_OPTIONS,
    });

    expect(warnings).toEqual([
      expect.stringContaining(
        'store schema is unsupported (found schemaVersion 2, expected 1)',
      ),
    ]);
  });

  // 【補足】セッション削除時に、そのセッションの整理情報エントリがストアから消えること。
  it('removes a session organization entry from the sidecar', async () => {
    const cleanup = await group('Cleanup', 'purple');
    await updateOrg(sessionIdA, { isPinned: true, groupId: cleanup.id });

    await service.removeSession(sessionIdA);

    const snapshot = await service.readSnapshot();
    expect(snapshot.sessions.has(sessionIdA)).toBe(false);
  });

  // 【補足】assertCanCommit コールバック（ランタイムの世代＝generation がまだ有効かを確認するフック）が
  // 例外を投げた場合、その例外で reject され、エントリは削除されないことを確認する。
  // 停止中・入れ替え済みのランタイムが古い判断でストアを書き換えるのを防ぐため。
  it('checks the runtime generation before removing an organization entry', async () => {
    await updateOrg(sessionIdA, { isPinned: true });
    const generationClosed = new Error('generation closed');

    await expect(
      service.removeSession(sessionIdA, {
        assertCanCommit: () => {
          throw generationClosed;
        },
      }),
    ).rejects.toBe(generationClosed);
    expect((await service.readSnapshot()).sessions.has(sessionIdA)).toBe(true);
  });

  // 【補足】複数セッションを 1 回の呼び出しで削除でき、ID の重複指定も問題にならないこと。
  it('removes multiple session organization entries in one call', async () => {
    const cleanup = await group('Cleanup', 'purple');
    await updateOrg(sessionIdA, { isPinned: true, groupId: cleanup.id });
    await updateOrg(sessionIdB, { isPinned: true, groupId: cleanup.id });

    await service.removeSessions([sessionIdA, sessionIdB, sessionIdA]);

    const snapshot = await service.readSnapshot();
    expect(snapshot.sessions.has(sessionIdA)).toBe(false);
    expect(snapshot.sessions.has(sessionIdB)).toBe(false);
  });
});
