/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-skill-source.ts の ManagedRuntimeSkillSources と
// parseManagedRuntimeSkillControl のユニットテスト。
// ManagedRuntimeSkillSources は、セッションのワークスペース内にあるプロジェクト Skill
// （.qwen/skills/<名前>/SKILL.md や .agents/skills/... ）を列挙し（candidates）、
// 指定 Skill を tar.gz のスナップショットにまとめ（snapshot）、それを 256KiB 単位のチャンクで
// base64 にして返す（archive）制御操作を提供する。
// 本番では packages/cli/src/serve/managed-extension-runtime.ts がインスタンスを生成して使う。
// ここでは実ファイルシステム上の一時ディレクトリを使い、列挙・スナップショット・チャンク配信・
// 所有権チェック（admits）・期限切れ・入力検証が仕様どおりかを確かめる。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedRuntimeSkillSources,
  parseManagedRuntimeSkillControl,
  type ManagedRuntimeSkillCandidate,
} from './managed-runtime-skill-source.js';

// 【補足】各テストで共有する可変状態。beforeEach で毎回作り直す。
// - temporary: テストごとの一時ディレクトリ（mkdtemp で作成）
// - root: セッションのワークスペースとして扱うディレクトリ
// - sources: テスト対象のインスタンス
// - active: false にするとワークスペースの所有権チェック（admits）が常に拒否になる
// - denied: このパス接頭辞で始まるファイルを admits で拒否する（別セッションの所有を模擬）
let temporary: string;
let root: string;
let sources: ManagedRuntimeSkillSources;
let active: boolean;
let denied: string | undefined;
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-skills-test-'));
  root = path.join(temporary, 'workspace');
  await fs.mkdir(root);
  active = true;
  denied = undefined;
  // 【補足】第 1 引数はスナップショットのキャッシュ置き場、第 2 引数はセッション ID から
  // ワークスペース情報（directory / origin / admits）を解決する非同期関数。
  // admits はファイルがこのセッションの管理下にあるかを判定するコールバックで、
  // テストでは active と denied を通じて結果を切り替えられるようにしている。
  sources = new ManagedRuntimeSkillSources(
    path.join(temporary, 'cache'),
    async () => ({
      directory: root,
      origin: {
        workspaceId: 'workspace',
        workspaceGeneration: '1',
        cwdRelative: '.',
      },
      admits: async (file) =>
        active && (denied === undefined || !file.startsWith(denied)),
    }),
  );
});
// 【補足】vi.restoreAllMocks() で Date.now のスパイ等を元に戻し、
// sources.close() でタイマーとキャッシュを片付けてから一時ディレクトリを削除する。
afterEach(async () => {
  vi.restoreAllMocks();
  await sources.close();
  await fs.rm(temporary, { recursive: true, force: true });
});
// 【補足】以下はテスト用ヘルパー。
// file(): ワークスペース（root）からの相対パスにファイルを作る。mode で実行権限なども指定可能。
async function file(relative: string, body: string | Buffer, mode?: number) {
  const name = path.join(root, relative);
  await fs.mkdir(path.dirname(name), { recursive: true });
  await fs.writeFile(name, body, { mode });
}
// 【補足】skill(): `<provider>/skills/<directory>/SKILL.md` を YAML フロントマター付きで作る。
// provider は '.qwen' や '.agents' などの設定ディレクトリ名。extra はフロントマターへの追加行。
async function skill(
  provider: string,
  directory: string,
  name = directory,
  extra = '',
) {
  await file(
    `${provider}/skills/${directory}/SKILL.md`,
    `---\nname: ${name}\ndescription: Inspect files\n${extra}---\nInspect resources.`,
  );
}
// 【補足】candidates(): 'extension-skill-candidates' 操作で Skill 候補一覧を取得する。
// operationId は操作ごとの一意 ID（randomUUID）。
async function candidates() {
  return (
    await sources.control('session', {
      kind: 'extension-skill-candidates',
      operationId: randomUUID(),
    })
  )['candidates'] as ManagedRuntimeSkillCandidate[];
}
// 【補足】snapshot(): 'extension-skill-snapshot' 操作で候補の tar.gz スナップショットを準備させる。
// 同じ operationId を渡すと冪等な再試行（同じ結果が返る）になることを後続テストで確かめる。
async function snapshot(
  candidate: ManagedRuntimeSkillCandidate,
  operationId = randomUUID(),
) {
  return {
    operationId,
    result: await sources.control('session', {
      kind: 'extension-skill-snapshot',
      operationId,
      path: candidate.path,
      digest: candidate.digest,
    }),
  };
}

// 【補足】プロジェクト Skill の列挙・スナップショット・チャンク配信の振る舞いを検証するテスト群。
describe('Runtime project Skill snapshots', () => {
  // 【補足】name が長すぎる（300 文字）、description が長すぎる（5000 文字）、
  // description に NUL 文字を含む、という不正なフロントマターの Skill があっても、
  // 一覧全体は失敗せず、その候補だけが compatible: false（説明は空）として隔離されることを検証する。
  // 正常な Skill まで巻き添えで使えなくならないことが目的。
  // it.each は Java の JUnit のパラメータ化テストに相当する。
  it.each([
    ['name', 'x'.repeat(300)],
    ['description', 'x'.repeat(5000)],
    ['description', 'before\0after'],
  ])('isolates a candidate with an invalid %s', async (field, value) => {
    await skill('.qwen', 'valid');
    await file(
      '.qwen/skills/invalid/SKILL.md',
      `---\nname: ${field === 'name' ? value : 'invalid'}\ndescription: ${field === 'description' ? value : 'Inspect files'}\n---\nInspect resources.`,
    );
    const found = await candidates();
    expect(found).toHaveLength(2);
    expect(found.find((entry) => entry.path.endsWith('/valid'))).toMatchObject({
      compatible: true,
    });
    expect(
      found.find((entry) => entry.path.endsWith('/invalid')),
    ).toMatchObject({
      name: 'invalid',
      description: '',
      compatible: false,
    });
  });

  // 【補足】9 個の Skill を連続でスナップショット化できること（同時準備数の上限に
  // 引っかからず、順次ならいくらでも処理できること）と、同じチャンクを再要求しても
  // 同一の内容が返る（ダウンロード再試行が可能）ことを検証する。
  // 最後に、最初の operationId で再度 snapshot すると前回と同じ結果が返る（冪等性）ことも確認する。
  it('prepares nine consecutive snapshots and preserves downloaded chunk retries', async () => {
    for (let i = 0; i < 9; i++) await skill('.qwen', 'skill' + i);
    const listed = await candidates();
    expect(listed).toHaveLength(9);
    let first: Awaited<ReturnType<typeof snapshot>> | undefined;
    for (const candidate of listed) {
      const prepared = await snapshot(candidate);
      if (!first) first = prepared;
      const bytes = await sources.control('session', {
        kind: 'extension-skill-archive',
        operationId: prepared.operationId,
        preparationId: String(prepared.result['preparationId']),
        offset: 0,
      });
      expect(Buffer.from(String(bytes['base64']), 'base64').length).toBe(
        bytes['totalBytes'],
      );
      expect(
        await sources.control('session', {
          kind: 'extension-skill-archive',
          operationId: prepared.operationId,
          preparationId: String(prepared.result['preparationId']),
          offset: 0,
        }),
      ).toEqual(bytes);
    }
    expect((await snapshot(listed[0], first!.operationId)).result).toEqual(
      first!.result,
    );
  });

  // 【補足】スナップショット準備中に close()（リタイア）された場合の競合状態を検証する。
  // admits の 2 回目のルート確認（最終所有権チェック）で処理を止め、その間に close() してから再開させる。
  // 期待結果: スナップショットは公開されず 'unavailable' で失敗し、キャッシュディレクトリにも何も残らない。
  // release/reached は Promise の resolve 関数を外に取り出したもので、テストから処理の進行を
  // 手動で制御するための典型的な手法。
  it('does not publish a snapshot that finishes its ownership check after retirement', async () => {
    await skill('.qwen', 'review');
    const candidate = (await candidates())[0];
    await sources.close();
    let release!: () => void;
    let reached!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const atFinalCheck = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let rootChecks = 0;
    const real = await fs.realpath(root);
    sources = new ManagedRuntimeSkillSources(
      path.join(temporary, 'retiring-cache'),
      async () => ({
        directory: root,
        admits: async (file) => {
          if (file === real && ++rootChecks === 2) {
            reached();
            await blocked;
          }
          return true;
        },
      }),
    );
    const pending = snapshot(candidate);
    await atFinalCheck;
    await sources.close();
    release();
    await expect(pending).rejects.toThrow('unavailable');
    expect(await fs.readdir(path.join(temporary, 'retiring-cache'))).toEqual(
      [],
    );
  });
  // 【補足】プロバイダーの優先順位を検証する。.qwen と .agents に同名 'review' の Skill があれば
  // .qwen 側が有効（shadowed: false）、.agents 側が隠される（shadowed: true）。
  // また allowed-tools のような未対応フロントマターを持つ Skill は compatible: false になり、
  // プロジェクトの Skill ルート外（user-skills/）のファイルは発見されないこと、
  // digest がすべて SHA-256 の 16 進 64 文字であることも確かめる。
  it('uses project provider precedence and reports unsupported frontmatter', async () => {
    await skill('.qwen', 'review');
    await skill('.agents', 'other', 'review');
    await skill('.qwen', 'dynamic', 'dynamic', 'allowed-tools: Read\n');
    await file('user-skills/not-discovered/SKILL.md', 'outside project roots');
    const found = await candidates();
    expect(found).toHaveLength(3);
    expect(
      found.find((entry) => entry.path === '.qwen/skills/review'),
    ).toMatchObject({ compatible: true, shadowed: false });
    expect(
      found.find((entry) => entry.path === '.agents/skills/other'),
    ).toMatchObject({ compatible: true, shadowed: true });
    expect(found.find((entry) => entry.name === 'dynamic')).toMatchObject({
      compatible: false,
    });
    expect(found.every((entry) => /^[a-f0-9]{64}$/.test(entry.digest))).toBe(
      true,
    );
  });

  // 【補足】スナップショットのチャンク配信の性質を総合的に検証する。
  // 1. 同じ operationId での再要求は同じ結果（冪等）、異なる digest を渡すと 'conflict' で拒否
  // 2. 600KB のバイナリを含むため、チャンクは 1 個 256KiB 以下で複数個に分割される
  // 3. 全チャンクを連結した SHA-256 が sourceDigest と一致する
  // 4. 展開すると .env（秘密情報）は含まれず、実行権限 0o755 は保持され、
  //    出所情報 .qwen-managed-skill-origin.json（workspaceId / path / digest）が生成されている
  // 5. 別セッション（other-session）からは同じ preparationId でも取得できない（セッションに束縛）
  it('serves immutable scope-bound chunks with matching digest and generated origin', async () => {
    await skill('.qwen', 'review');
    await file('.qwen/skills/review/assets/random.bin', randomBytes(600_000));
    await file(
      '.qwen/skills/review/scripts/check.sh',
      '#!/bin/sh\necho safe',
      0o755,
    );
    await file('.qwen/skills/review/.env', 'private=do-not-copy');
    const candidate = (await candidates())[0];
    const { operationId, result } = await snapshot(candidate);
    expect((await snapshot(candidate, operationId)).result).toEqual(result);
    await expect(
      sources.control('session', {
        kind: 'extension-skill-snapshot',
        operationId,
        path: candidate.path,
        digest: '0'.repeat(64),
      }),
    ).rejects.toThrow('conflict');
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < Number(result['byteLength']); ) {
      const chunk = await sources.control('session', {
        kind: 'extension-skill-archive',
        operationId,
        preparationId: String(result['preparationId']),
        offset,
      });
      const bytes = Buffer.from(String(chunk['base64']), 'base64');
      expect(bytes.length).toBeGreaterThan(0);
      expect(bytes.length).toBeLessThanOrEqual(256 * 1024);
      chunks.push(bytes);
      offset += bytes.length;
    }
    expect(chunks.length).toBeGreaterThan(1);
    const bytes = Buffer.concat(chunks);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      result['sourceDigest'],
    );
    const archive = path.join(temporary, 'skill.tar.gz');
    await fs.writeFile(archive, bytes);
    const extracted = path.join(temporary, 'extracted');
    await fs.mkdir(extracted);
    await tar.x({ file: archive, cwd: extracted });
    expect(await fs.readdir(extracted)).not.toContain('.env');
    expect(
      (await fs.stat(path.join(extracted, 'scripts/check.sh'))).mode & 0o777,
    ).toBe(0o755);
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(extracted, '.qwen-managed-skill-origin.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({
      workspaceId: 'workspace',
      path: candidate.path,
      digest: candidate.digest,
    });
    await expect(
      sources.control('other-session', {
        kind: 'extension-skill-archive',
        operationId,
        preparationId: String(result['preparationId']),
        offset: 0,
      }),
    ).rejects.toThrow('unavailable');
  });

  // 【補足】候補を列挙した後に Skill の内容が変わった場合、スナップショットが 'source_changed' で
  // 拒否されること（列挙時の digest と一致しない）を検証する。
  // さらに所有権チェックが失敗する（active=false）と列挙自体が 'unavailable' になることも確かめる。
  it('rejects source changes after discovery and unavailable owners', async () => {
    await skill('.qwen', 'review');
    const candidate = (await candidates())[0];
    await file('.qwen/skills/review/changed.txt', 'new resource');
    await expect(snapshot(candidate)).rejects.toThrow('source_changed');
    active = false;
    await expect(candidates()).rejects.toThrow('unavailable');
  });

  // 【補足】セキュリティ検証: Skill ディレクトリ内のシンボリックリンク（/etc/passwd を指す）は
  // ワークスペース外への脱出になり得るため拒否される。また別セッションが所有するファイル
  // （denied で拒否される）を含む場合も 'unavailable' で拒否されることを確認する。
  it('refuses links and another Session file ownership', async () => {
    await skill('.qwen', 'review');
    await fs.symlink(
      '/etc/passwd',
      path.join(root, '.qwen/skills/review/escape'),
    );
    await expect(candidates()).rejects.toThrow('unavailable');
    await fs.rm(path.join(root, '.qwen/skills/review/escape'));
    denied = await fs.realpath(path.join(root, '.qwen/skills/review'));
    await expect(candidates()).rejects.toThrow('unavailable');
  });

  // 【補足】スナップショットの有効期限（15 分）を過ぎたチャンク要求が 'unavailable' になることを、
  // Date.now をスパイで 16 分先に進めて検証する。
  // 加えて parseManagedRuntimeSkillControl が、'..' を含むパス（ディレクトリ脱出）や
  // 未知のフィールド（source）を含む操作を例外で拒否することも確かめる。
  it('expires chunks and rejects changed operation shapes', async () => {
    await skill('.qwen', 'review');
    const { operationId, result } = await snapshot((await candidates())[0]);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    await expect(
      sources.control('session', {
        kind: 'extension-skill-archive',
        operationId,
        preparationId: String(result['preparationId']),
        offset: 0,
      }),
    ).rejects.toThrow('unavailable');
    expect(() =>
      parseManagedRuntimeSkillControl({
        kind: 'extension-skill-snapshot',
        operationId,
        path: '.qwen/skills/../escape',
        digest: 'a'.repeat(64),
      }),
    ).toThrow();
    expect(() =>
      parseManagedRuntimeSkillControl({
        kind: 'extension-skill-candidates',
        operationId,
        source: '/etc',
      }),
    ).toThrow();
  });
});
