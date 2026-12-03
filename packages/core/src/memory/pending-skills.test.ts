/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: pending-skills.ts（自動生成スキルの保留・承認・却下）の単体テスト。
// 実ファイルシステム上の一時ディレクトリ（os.tmpdir() 配下）に `.qwen/skills/auto-skill-*` を作り、
// stageSkillDirs() で保留ルート（getPendingSkillsRoot）へ退避されること、
// acceptPendingSkill() でスキルルートへ戻ること、rejectPendingSkill() で削除されることを確認する。
// モックは使わず、fs の実際の移動・削除結果（fs.access の成否）で検証している。
// 本体の呼び出し元は packages/core/src/memory/manager.ts（スキルレビュー完了処理と承認/却下 API）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  stageSkillDirs,
  acceptPendingSkill,
  rejectPendingSkill,
} from './pending-skills.js';
import { getPendingSkillsRoot } from '../skills/skill-paths.js';

// 【補足】テスト用ヘルパー: `<root>/.qwen/skills/auto-skill-<name>/SKILL.md` を frontmatter 付きで作り、
// その SKILL.md の絶対パスを返す。スキルレビューエージェントが書き出した「新規スキル」を模している。
async function makeSkill(root: string, name: string, body = 'hi') {
  const dir = path.join(root, '.qwen', 'skills', `auto-skill-${name}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: does ${name}\nsource: auto-skill\n---\n${body}\n`,
    'utf-8',
  );
  return path.join(dir, 'SKILL.md');
}

describe('pendingSkills', () => {
  // 【補足】テストごとに新しい一時ディレクトリをプロジェクトルートとして使い、終了時に丸ごと削除する。
  // テスト間でファイルが残って結果が干渉しないようにするため。
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pending-skills-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】基本動作: 新規スキルのディレクトリが保留ルートへ移動し、name / description が
  // frontmatter から読まれ、元の場所には SKILL.md が無くなることを確認する。
  // 承認前のスキルが通常のスキル読み込みで拾われないための前提となる挙動。
  it('moves auto-skill dirs out of skills root into pending root', async () => {
    const file = await makeSkill(root, 'alpha');
    const pending = await stageSkillDirs([file], root);
    expect(pending).toHaveLength(1);
    expect(pending[0].name).toBe('auto-skill-alpha');
    expect(pending[0].description).toBe('does alpha');
    await expect(fs.access(file)).rejects.toThrow();
    await expect(
      fs.access(pending[0].stagedManifestPath),
    ).resolves.toBeUndefined();
    expect(
      pending[0].stagedManifestPath.startsWith(getPendingSkillsRoot(root)),
    ).toBe(true);
  });

  // 【補足】第 3 引数 preExistingDirNames に含まれる（＝以前から存在し承認済みの）スキルは、
  // エージェントがその場で編集しただけなので退避しないことを確認する。
  it('does NOT stage a pre-existing skill the agent edited in place', async () => {
    const file = await makeSkill(root, 'epsilon');
    const pending = await stageSkillDirs(
      [file],
      root,
      new Set(['auto-skill-epsilon']),
    );
    expect(pending).toHaveLength(0);
    // The already-confirmed skill stays live in the skills root, untouched —
    // a later Discard can never delete it.
    //
    // 日本語
    // 承認済みのスキルはスキルルートに有効なまま手つかずで残る。
    // そのため、後でユーザーが「破棄（Discard）」を選んでも削除されることはない。
    await expect(fs.access(file)).resolves.toBeUndefined();
  });

  // 【補足】新規スキルと既存スキルの編集が同じ実行で混在するケース。新規だけが退避されることを確認する。
  it('stages new skills while leaving pre-existing edited ones in place', async () => {
    const newFile = await makeSkill(root, 'new-one');
    const editedFile = await makeSkill(root, 'old-one');
    const pending = await stageSkillDirs(
      [newFile, editedFile],
      root,
      new Set(['auto-skill-old-one']),
    );
    expect(pending.map((p) => p.name)).toEqual(['auto-skill-new-one']);
    await expect(fs.access(editedFile)).resolves.toBeUndefined(); // stays live （有効なまま残る）
    await expect(fs.access(newFile)).rejects.toThrow(); // moved to pending （保留ルートへ移動済み）
  });

  // 【補足】frontmatter の `description:` が空のとき、正規表現が改行を越えて次行（`source: auto-skill`）を
  // 値として誤って取り込まないことを確認する回帰テスト（pending-skills.ts の parseDescription()）。
  it('parses an empty description as empty, not the next YAML line', async () => {
    const dir = path.join(root, '.qwen', 'skills', 'auto-skill-empty');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'SKILL.md'),
      '---\ndescription:\nsource: auto-skill\n---\nbody\n',
      'utf-8',
    );
    const pending = await stageSkillDirs([path.join(dir, 'SKILL.md')], root);
    expect(pending[0].description).toBe('');
  });

  // 【補足】YAML の引用符付き値 `"A skill for X"` から前後の引用符が除かれることを確認する。
  // 除かないと CLI の確認ダイアログに `"` がそのまま表示されてしまう。
  it('strips surrounding quotes from a quoted description', async () => {
    const dir = path.join(root, '.qwen', 'skills', 'auto-skill-quoted');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'SKILL.md'),
      '---\ndescription: "A skill for X"\nsource: auto-skill\n---\nbody\n',
      'utf-8',
    );
    const pending = await stageSkillDirs([path.join(dir, 'SKILL.md')], root);
    expect(pending[0].description).toBe('A skill for X');
  });

  // 【補足】第 4 引数 taskId で退避先が `<pendingRoot>/<taskId>/<dirName>` に分かれることを確認する。
  // 1 回目の承認待ちが残っている間に別タスクが同名スキルを作っても、互いに上書きしないための仕組み。
  it('namespaces staged dirs by taskId so same-named batches do not collide', async () => {
    const fileA = await makeSkill(root, 'dup');
    const [pa] = await stageSkillDirs([fileA], root, new Set(), 'task-A');
    // A later run creates a same-named skill while the first is still deferred.
    // （1 回目がまだ承認待ち（保留中）の間に、後の実行が同じ名前のスキルを作る。）
    const fileB = await makeSkill(root, 'dup');
    const [pb] = await stageSkillDirs([fileB], root, new Set(), 'task-B');
    expect(pa.stagedManifestPath).not.toBe(pb.stagedManifestPath);
    // Both staged copies survive — batch B did not clobber batch A.
    // （退避された 2 つのコピーはどちらも残っている。バッチ B がバッチ A を上書きしていない。）
    await expect(fs.access(pa.stagedManifestPath)).resolves.toBeUndefined();
    await expect(fs.access(pb.stagedManifestPath)).resolves.toBeUndefined();
  });

  // 【補足】承認（accept）で保留ディレクトリがスキルルートへ戻り、保留側からは消えることを確認する。
  it('accept moves a staged dir back into skills root', async () => {
    const file = await makeSkill(root, 'beta');
    const [p] = await stageSkillDirs([file], root);
    await acceptPendingSkill(p);
    await expect(fs.access(p.finalManifestPath)).resolves.toBeUndefined();
    await expect(fs.access(p.stagedManifestPath)).rejects.toThrow();
  });

  // 【補足】承認の冪等性（idempotency）: 2 回承認しても例外にならないことを確認する。
  // 例えばダイアログ操作の重複やリトライで同じ承認が再実行されても安全であるため。
  it('accept is a no-op when the skill is already in the skills root', async () => {
    const file = await makeSkill(root, 'delta');
    const [p] = await stageSkillDirs([file], root);
    await acceptPendingSkill(p); // promote it （正式なスキルとして昇格させる）
    // Re-accepting (staged dir gone, but skill already live) is harmless.
    // （再承認（保留ディレクトリは既に無いが、スキルは既に有効）しても害はない。）
    await expect(acceptPendingSkill(p)).resolves.toBeUndefined();
    await expect(fs.access(p.finalManifestPath)).resolves.toBeUndefined();
  });

  // 【補足】保留ディレクトリも正式なスキルも存在しない状態での承認は例外になることを確認する。
  // 「承認したのにスキルが無い」というデータ消失を黙って成功扱いにしないための検証。
  it('accept throws when staged dir is gone and skill is not in skills root', async () => {
    const file = await makeSkill(root, 'delta2');
    const [p] = await stageSkillDirs([file], root);
    await rejectPendingSkill(p); // staged dir removed, never promoted （保留ディレクトリは削除され、昇格もしていない）
    // Data-loss case: surface it instead of silently dropping the skill from
    // pendingSkills metadata.
    //
    // 日本語
    // データ消失のケース。pendingSkills メタデータからスキルを黙って取り除くのではなく、
    // エラーとして表面化させる。
    await expect(acceptPendingSkill(p)).rejects.toThrow();
  });

  // 【補足】却下（reject）は保留ディレクトリだけを削除し、スキルルートには何も作らないことを確認する。
  it('reject deletes the staged dir and never touches skills root', async () => {
    const file = await makeSkill(root, 'gamma');
    const [p] = await stageSkillDirs([file], root);
    await rejectPendingSkill(p);
    await expect(fs.access(p.stagedManifestPath)).rejects.toThrow();
    await expect(fs.access(p.finalManifestPath)).rejects.toThrow();
  });

  // 【補足】エージェントが触ったとされるパスのスキルディレクトリが実在しない場合は、
  // 例外にせず単に無視（退避対象 0 件）することを確認する。
  it('ignores touched paths whose skill dir no longer exists (edited existing skill)', async () => {
    const pending = await stageSkillDirs(
      [path.join(root, '.qwen', 'skills', 'auto-skill-x', 'SKILL.md')],
      root,
    );
    expect(pending).toHaveLength(0);
  });
});
