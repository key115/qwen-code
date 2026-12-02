/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP 拡張メソッド経由のスキル（SKILL.md を中心とするエージェント用の手順書パッケージ）
// 管理操作を実装する。acpAgent.ts の拡張メソッド処理から次のように呼ばれる:
// - 'qwen/skills/install'    → installManagedSkill(): URL からスキルをダウンロードしてグローバルにインストール
// - 'qwen/skills/delete'     → deleteManagedSkill(): グローバルスキルを削除
// - 'qwen/skills/setEnabled' → setManagedSkillEnabled(): フロントマターの disable-model-invocation を付け外しして有効／無効を切替
// 外部（クライアント）からの入力でファイルシステムを書き換えるため、slug のパストラバーサル対策、
// 書き込み・削除先の範囲検証、原子的（atomic）なインストールなど、防御的なチェックが多い。
// ダウンロード処理自体は skill-source-download.ts の downloadSkill() に委ねる。
// なお SSH ワークスペースでは 'qwen/skills/' 系は ssh-workspace-guards.ts で拒否される。
import { Storage, type Config } from '@qwen-code/qwen-code-core';
import { RequestError } from '@agentclientprotocol/sdk';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { downloadSkill } from './skill-source-download.js';

// 【補足】未検証の値をプレーンオブジェクトとして扱う。オブジェクトでなければ空オブジェクトにする。
function toRecord(value: unknown): Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// 【補足】任意の文字列パラメータを読む。未指定・null・空白のみなら undefined、文字列以外なら invalidParams エラー。
// 前後の空白は取り除く。
function readOptionalString(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw RequestError.invalidParams(
      undefined,
      `Invalid ${fieldName}: expected string`,
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// 【補足】必須の文字列パラメータを読む。空なら invalidParams エラー。
function readRequiredString(value: unknown, fieldName: string): string {
  const stringValue = readOptionalString(value, fieldName);
  if (!stringValue) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid or missing ${fieldName}`,
    );
  }
  return stringValue;
}

// 【補足】以下はパラメータ検証後の要求オブジェクトの型。インストール・削除はグローバル（ユーザー単位）のみ、
// 有効／無効の切替はグローバルとプロジェクトの両方に対応する。
type QwenSkillInstallRequest = {
  id: string;
  slug: string;
  name: string;
  description?: string;
  sourceUrl: string;
  scope: 'global';
};

type QwenSkillDeleteRequest = {
  slug: string;
  scope: 'global';
};

type QwenSkillSetEnabledRequest = {
  slug: string;
  enabled: boolean;
  scope: 'global' | 'project';
};

// 【補足】読み出したスキルファイルの情報（スキルのディレクトリ、SKILL.md のパス、その内容）。
type QwenManagedSkillFile = {
  skillDir: string;
  skillFile: string;
  content: string;
};

// 【補足】プロジェクトスキルを探す設定ディレクトリ（<プロジェクト>/.qwen/skills と <プロジェクト>/.agents/skills）。
const PROJECT_SKILL_DIRS = ['.qwen', '.agents'] as const;
const SKILLS_DIR = 'skills';

// Skill slugs are used to build filesystem paths under `<globalQwenDir>/skills`.
// The character allowlist below already excludes `/` and `\`, but `.` and `..`
// would still slip through and let `path.join` traverse out of the skills dir
// (e.g. slug `..` resolves to the global config dir). Reject them explicitly.
//
// 日本語
// スキルの slug は `<globalQwenDir>/skills` 配下のファイルシステムパスを組み立てるのに使われる。
// 下の許可文字リストで `/` と `\` はすでに除外されるが、`.` と `..` はすり抜けてしまい、`path.join` で
// skills ディレクトリの外へ辿れてしまう（例: slug `..` はグローバル設定ディレクトリに解決される）。
// そのため明示的に拒否する（パストラバーサル（path traversal）対策）。
function validateSkillSlug(slug: string): void {
  if (
    !slug ||
    slug === '.' ||
    slug === '..' ||
    slug.includes('/') ||
    slug.includes(path.sep) ||
    !/^[a-zA-Z0-9._-]+$/.test(slug)
  ) {
    throw RequestError.invalidParams(undefined, 'Invalid skill.slug');
  }
}

// 【補足】インストール処理が一時的に作る `<slug>.installing-<pid>-<時刻>` / `<slug>.backup-<pid>-<時刻>` と
// 同じ形の slug を拒否する。こうした名前を許すと、別スキルのインストール途中の一時ディレクトリと衝突・
// 混同する恐れがあるため。
function rejectInstallArtifactSlug(slug: string): void {
  if (/\.(backup|installing)-\d+-\d+$/.test(slug)) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid skill.slug: name ends with a reserved install-artifact suffix',
    );
  }
}

// 【補足】インストール要求のパラメータを検証して読み取る。パラメータは `{ skill: {...} }` 形式と
// トップレベルに直接置く形式の両方を受け付ける。id と name は省略時に slug を使う。
function readSkillInstallRequest(
  params: Record<string, unknown>,
): QwenSkillInstallRequest {
  const skillParams = toRecord(params['skill']);
  const input = Object.keys(skillParams).length > 0 ? skillParams : params;
  const slug = readRequiredString(input['slug'], 'skill.slug');
  validateSkillSlug(slug);
  rejectInstallArtifactSlug(slug);

  const scope = readOptionalString(input['scope'], 'skill.scope') ?? 'global';
  if (scope !== 'global') {
    throw RequestError.invalidParams(
      undefined,
      'Only global skill installation is supported',
    );
  }

  const description = readOptionalString(
    input['description'],
    'skill.description',
  );
  return {
    id: readOptionalString(input['id'], 'skill.id') ?? slug,
    slug,
    name: readOptionalString(input['name'], 'skill.name') ?? slug,
    ...(description ? { description } : {}),
    sourceUrl: readRequiredString(input['sourceUrl'], 'skill.sourceUrl'),
    scope,
  };
}

// 【補足】削除要求のパラメータを検証して読み取る（グローバルのみ）。
function readSkillSlugRequest(
  params: Record<string, unknown>,
): QwenSkillDeleteRequest {
  const skillParams = toRecord(params['skill']);
  const input = Object.keys(skillParams).length > 0 ? skillParams : params;
  const slug = readRequiredString(input['slug'], 'skill.slug');
  validateSkillSlug(slug);

  const scope = readOptionalString(input['scope'], 'skill.scope') ?? 'global';
  if (scope !== 'global') {
    throw RequestError.invalidParams(
      undefined,
      'Only global skill management is supported',
    );
  }

  return { slug, scope };
}

// 【補足】有効／無効切替要求のパラメータを検証して読み取る。enabled は boolean 必須。
function readSkillSetEnabledRequest(
  params: Record<string, unknown>,
): QwenSkillSetEnabledRequest {
  const skillParams = toRecord(params['skill']);
  const input = Object.keys(skillParams).length > 0 ? skillParams : params;
  const slug = readRequiredString(input['slug'], 'skill.slug');
  validateSkillSlug(slug);

  const scope = readOptionalString(input['scope'], 'skill.scope') ?? 'global';
  if (scope !== 'global' && scope !== 'project') {
    throw RequestError.invalidParams(
      undefined,
      'Only global or project skill management is supported',
    );
  }

  if (typeof input['enabled'] !== 'boolean') {
    throw RequestError.invalidParams(
      undefined,
      'Invalid skill.enabled: expected boolean',
    );
  }
  return {
    slug,
    scope,
    enabled: input['enabled'],
  };
}

// 【補足】SKILL.md を YAML フロントマター（先頭の `---` で囲まれた部分）と本文に分割する。
// 先頭の BOM（\uFEFF）を除去し、改行を LF に正規化してから正規表現で切り出す。フロントマターが無ければエラー。
function splitSkillMarkdown(content: string): {
  frontmatter: string;
  body: string;
} {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid skill file: missing YAML frontmatter',
    );
  }
  return {
    frontmatter: match[1],
    body: match[2],
  };
}

// 【補足】フロントマターの `disable-model-invocation: true` 行を付け外しして、スキルの有効／無効を切り替える。
// - 有効化: 該当行があれば削除する。
// - 無効化: 該当行があれば `true` に書き換え、無ければフロントマター末尾（末尾の空行より前）に追加する。
function setSkillFrontmatterEnabled(content: string, enabled: boolean): string {
  const { frontmatter, body } = splitSkillMarkdown(content);

  // Surgically add/remove only the top-level `disable-model-invocation:` line
  // instead of round-tripping the whole frontmatter through a YAML
  // parse/stringify. The minimal core YAML serializer drops comments and
  // flattens nested structures (e.g. `hooks:`), so reserializing here would
  // corrupt hooks-bearing skills and strip user comments. Working on the raw
  // text leaves every other byte untouched.
  //
  // 日本語
  // フロントマター全体を YAML として parse / stringify で往復させるのではなく、トップレベルの
  // `disable-model-invocation:` 行だけを外科的に追加・削除する。core の最小限の YAML シリアライザーは
  // コメントを捨て、入れ子構造（例: `hooks:`）を平坦化してしまうので、ここで再シリアライズすると
  // hooks を持つスキルが壊れ、ユーザーのコメントも消える。生テキストを直接操作すれば、他のバイトは一切変わらない。
  const lines = frontmatter.split('\n');
  const disabledLineIndex = lines.findIndex((line) =>
    /^disable-model-invocation\s*:/.test(line),
  );

  if (enabled) {
    if (disabledLineIndex !== -1) {
      lines.splice(disabledLineIndex, 1);
    }
  } else if (disabledLineIndex !== -1) {
    lines[disabledLineIndex] = 'disable-model-invocation: true';
  } else {
    let insertIndex = lines.length;
    while (insertIndex > 0 && lines[insertIndex - 1].trim() === '') {
      insertIndex -= 1;
    }
    lines.splice(insertIndex, 0, 'disable-model-invocation: true');
  }

  const nextFrontmatter = lines.join('\n');
  return `---\n${nextFrontmatter}\n---\n${body}`;
}

// 【補足】ダウンロードしたファイルの相対パスを、スキルディレクトリ配下の絶対パスに解決する。
// 解決結果がディレクトリの外（例: `../../etc/passwd`）になる場合はエラー（Zip Slip 型のパストラバーサル対策）。
function resolveSkillInstallPath(
  skillDir: string,
  relativePath: string,
): string {
  const root = path.resolve(skillDir);
  const target = path.resolve(skillDir, relativePath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw RequestError.invalidParams(
      undefined,
      `Invalid skill file path: ${relativePath}`,
    );
  }
  return target;
}

// Builds the per-skill directory and asserts (defense-in-depth, on top of
// validateSkillSlug) that it stays strictly under the managed skills root, so a
// crafted slug can never make install/delete operate on `<globalQwenDir>` itself.
//
// 日本語
// スキルごとのディレクトリパスを組み立て、それが管理対象の skills ルートの厳密に配下にあることを確認する
// （validateSkillSlug に加えた多層防御（defense-in-depth））。細工した slug によって、インストール・削除が
// `<globalQwenDir>` そのものに対して行われることは決してない。
function resolveManagedSkillDir(skillsBaseDir: string, slug: string): string {
  const root = path.resolve(skillsBaseDir);
  const skillDir = path.resolve(skillsBaseDir, slug);
  if (!skillDir.startsWith(root + path.sep)) {
    throw RequestError.invalidParams(undefined, 'Invalid skill.slug');
  }
  return skillDir;
}

// 【補足】以下 3 つが外部公開の入口（acpAgent.ts の拡張メソッド処理から呼ばれる）。
// パラメータ検証 → 実処理の順で、戻り値はそのまま拡張メソッドの応答（JSON）になる。
export async function installManagedSkill(
  config: Config,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return installSkillFromUrl(config, readSkillInstallRequest(params));
}

export async function deleteManagedSkill(
  config: Config,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return deleteGlobalSkill(config, readSkillSlugRequest(params));
}

export async function setManagedSkillEnabled(
  config: Config,
  params: Record<string, unknown>,
  cwd?: string,
): Promise<Record<string, unknown>> {
  return setGlobalSkillEnabled(config, readSkillSetEnabledRequest(params), cwd);
}

// 【補足】URL からスキルをダウンロードし、`<globalQwenDir>/skills/<slug>/` にインストールする。処理の流れ:
// 1. SkillManager が無ければエラー。
// 2. downloadSkill() でファイル群を取得し、SKILL.md を解析してスキル名が slug と一致するか確認する
//    （一致しないスキルを別名で入れることを防ぐ）。
// 3. 一時ディレクトリ（staging）に全ファイルを書き出し、旧ディレクトリを backup へ退避 → staging を本来の名前に
//    rename → backup を削除、という順で入れ替える。失敗時は backup を戻す。
// 4. SkillManager のキャッシュを更新して結果を返す。
async function installSkillFromUrl(
  config: Config,
  request: QwenSkillInstallRequest,
): Promise<Record<string, unknown>> {
  const skillManager = config.getSkillManager();
  if (!skillManager) {
    throw RequestError.invalidParams(
      undefined,
      'SkillManager is not available',
    );
  }

  const download = await downloadSkill(request.sourceUrl);
  const skillsBaseDir = path.join(Storage.getGlobalQwenDir(), 'skills');
  const skillDir = resolveManagedSkillDir(skillsBaseDir, request.slug);
  const skillFile = path.join(skillDir, 'SKILL.md');
  const parsed = skillManager.parseSkillContent(
    download.skillContent,
    skillFile,
    'user',
  );
  if (parsed.name !== request.slug) {
    throw RequestError.invalidParams(
      undefined,
      `Skill name "${parsed.name}" does not match requested slug "${request.slug}"`,
    );
  }

  // Install atomically: stage all files in a sibling temp directory, then
  // swap it in with a rollback-capable rename sequence. A mid-write failure
  // (disk full, permission error) therefore leaves the previously installed
  // skill intact instead of deleting it up front and ending up with a partial
  // install. The rename-based swap also drops orphaned files from older
  // versions, preserving the behavior of the previous rm-based approach.
  //
  // 日本語
  // 原子的にインストールする: すべてのファイルを隣の一時ディレクトリに用意（stage）してから、
  // ロールバック可能な rename の連続で入れ替える。そのため書き込み途中の失敗（ディスク満杯、権限エラー）が
  // 起きても、最初に旧スキルを消してしまい中途半端なインストールが残るのではなく、既存のスキルはそのまま残る。
  // rename による入れ替えは旧バージョンの孤立ファイルも取り除くので、以前の rm ベースの方式の挙動も保たれる。
  const stagingDir = `${skillDir}.installing-${process.pid}-${Date.now()}`;
  try {
    await fs.rm(stagingDir, { recursive: true, force: true });
    for (const file of download.files) {
      const targetPath = resolveSkillInstallPath(stagingDir, file.relativePath);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, file.content);
    }
    // Rollback-capable swap: backup the old directory, rename staging in,
    // then remove the backup. On rename failure, restore the backup.
    // 日本語: ロールバック可能な入れ替え。旧ディレクトリを退避し、staging を rename で配置してから退避分を消す。
    // rename に失敗したら退避分を元に戻す。
    const backupDir = `${skillDir}.backup-${process.pid}-${Date.now()}`;
    let backedUp = false;
    try {
      try {
        await fs.rename(skillDir, backupDir);
        backedUp = true;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        // Old directory doesn't exist, no backup needed.
        // 日本語: 旧ディレクトリが存在しない（新規インストール）ので退避は不要。
      }
      await fs.rename(stagingDir, skillDir);
    } catch (error) {
      if (backedUp) {
        await fs.rename(backupDir, skillDir).catch(() => {});
      }
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    if (backedUp) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (error) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  await skillManager.refreshCache();

  return {
    id: request.id,
    slug: parsed.name,
    installed: true,
    installedPath: skillFile,
    sourceUrl: request.sourceUrl,
  };
}

// 【補足】グローバルスキルを削除する。SKILL.md を読み、名前が slug と一致することを確認してから
// ディレクトリごと再帰削除し、キャッシュを更新する。
async function deleteGlobalSkill(
  config: Config,
  request: QwenSkillDeleteRequest,
): Promise<Record<string, unknown>> {
  const skillManager = config.getSkillManager();
  if (!skillManager) {
    throw RequestError.invalidParams(
      undefined,
      'SkillManager is not available',
    );
  }

  const { skillDir, skillFile, content } = await readManagedSkillFile(
    request.slug,
    'global',
    skillManager,
  );
  const parsed = skillManager.parseSkillContent(content, skillFile, 'user');
  if (parsed.name !== request.slug) {
    throw RequestError.invalidParams(
      undefined,
      `Skill name "${parsed.name}" does not match requested slug "${request.slug}"`,
    );
  }

  // Guard the recursive delete: readManagedSkillFile's generic fallback can
  // resolve skillDir from listSkills() to an arbitrary path. Only ever remove
  // the directory that directly contains the SKILL.md we just validated, and
  // never a filesystem root or the global Qwen dir itself, so a malformed
  // skill entry can't trigger a destructive rm of a shared/parent directory.
  //
  // 日本語
  // 再帰削除をガードする。readManagedSkillFile の汎用フォールバックは、listSkills() から skillDir を
  // 任意のパスに解決し得る。削除してよいのは、いま検証した SKILL.md を直接含むディレクトリだけであり、
  // ファイルシステムのルートやグローバル Qwen ディレクトリ自体は決して削除しない。こうすることで、
  // 不正なスキルエントリが共有ディレクトリや親ディレクトリの破壊的な rm を引き起こすことはない。
  const resolvedSkillDir = path.resolve(skillDir);
  const resolvedSkillFile = path.resolve(skillFile);
  const globalDir = path.resolve(Storage.getGlobalQwenDir());
  const isDedicatedSkillDir =
    resolvedSkillFile === path.join(resolvedSkillDir, 'SKILL.md');
  if (
    !isDedicatedSkillDir ||
    resolvedSkillDir === path.parse(resolvedSkillDir).root ||
    resolvedSkillDir === globalDir
  ) {
    throw RequestError.invalidParams(
      undefined,
      `Refusing to delete unexpected skill directory: ${skillDir}`,
    );
  }

  await fs.rm(skillDir, { recursive: true, force: true });
  await skillManager.refreshCache();
  return {
    slug: request.slug,
    deleted: true,
  };
}

// 【補足】slug とスコープから SKILL.md を探して読む。探す順序:
// 1. global: `<globalQwenDir>/skills/<slug>/SKILL.md`
// 2. project かつ cwd 指定あり: cwd 配下の .qwen/skills、.agents/skills
// 3. どちらでも見つからなければ SkillManager.listSkills() の結果から名前で探す（汎用フォールバック）。
//    この経路では任意のパスが返り得るため、呼び出し側で追加の安全確認をしている。
// `NonNullable<ReturnType<Config['getSkillManager']>>` は「getSkillManager の戻り値型から null/undefined を除いた型」。
async function readManagedSkillFile(
  slug: string,
  scope: QwenSkillSetEnabledRequest['scope'],
  skillManager: NonNullable<ReturnType<Config['getSkillManager']>>,
  cwd?: string,
): Promise<QwenManagedSkillFile> {
  if (scope === 'global') {
    const qwenSkillDir = resolveManagedSkillDir(
      path.join(Storage.getGlobalQwenDir(), 'skills'),
      slug,
    );
    const qwenSkillFile = path.join(qwenSkillDir, 'SKILL.md');
    const qwenContent = await fs
      .readFile(qwenSkillFile, 'utf8')
      .catch(() => undefined);
    if (qwenContent !== undefined) {
      return {
        skillDir: qwenSkillDir,
        skillFile: qwenSkillFile,
        content: qwenContent,
      };
    }
  }

  if (scope === 'project' && cwd?.trim()) {
    const projectSkill = await findProjectSkillFileFromCwd(
      slug,
      cwd,
      skillManager,
    );
    if (projectSkill) return projectSkill;
  }

  const level = scope === 'project' ? 'project' : 'user';
  const skill = (await skillManager.listSkills({ level })).find(
    (candidate) => candidate.name === slug,
  );
  const skillFile = skill?.filePath;
  if (!skillFile) {
    throw RequestError.invalidParams(
      undefined,
      `${scope === 'project' ? 'Project' : 'Global'} skill not found: ${slug}`,
    );
  }

  const content = await fs.readFile(skillFile, 'utf8').catch(() => {
    throw RequestError.invalidParams(
      undefined,
      `${scope === 'project' ? 'Project' : 'Global'} skill not found: ${slug}`,
    );
  });
  return {
    skillDir: path.dirname(skillFile),
    skillFile,
    content,
  };
}

// 【補足】cwd をプロジェクトルートとみなし、PROJECT_SKILL_DIRS の順に skills ディレクトリを読み込んで
// 名前が slug のスキルを探す。最初に見つかったものを返す。
async function findProjectSkillFileFromCwd(
  slug: string,
  cwd: string,
  skillManager: NonNullable<ReturnType<Config['getSkillManager']>>,
): Promise<QwenManagedSkillFile | undefined> {
  const projectRoot = path.resolve(cwd);
  for (const configDir of PROJECT_SKILL_DIRS) {
    const baseDir = path.join(projectRoot, configDir, SKILLS_DIR);
    const skills = await skillManager.loadSkillsFromDir(baseDir, 'project');
    const skill = skills.find((candidate) => candidate.name === slug);
    const skillFile = skill?.filePath;
    if (!skillFile) continue;

    const content = await fs.readFile(skillFile, 'utf8').catch(() => {
      throw RequestError.invalidParams(
        undefined,
        `Project skill not found: ${slug}`,
      );
    });
    return {
      skillDir: path.dirname(skillFile),
      skillFile,
      content,
    };
  }
  return undefined;
}

// 【補足】スキルの有効／無効を切り替える（関数名は Global だが project スコープにも対応する）。
// 1. SKILL.md を読み、名前が slug と一致するか確認する。
// 2. フロントマターを書き換え、書き換え後の内容が解析できることを確認する（壊れた内容を書かないための検証。
//    parseSkillContent は不正なら例外を投げる）。
// 3. 書き込み先が SKILL.md であることを確認してから上書きし、キャッシュを更新する。
async function setGlobalSkillEnabled(
  config: Config,
  request: QwenSkillSetEnabledRequest,
  cwd?: string,
): Promise<Record<string, unknown>> {
  const skillManager = config.getSkillManager();
  if (!skillManager) {
    throw RequestError.invalidParams(
      undefined,
      'SkillManager is not available',
    );
  }

  const { skillFile, content } = await readManagedSkillFile(
    request.slug,
    request.scope,
    skillManager,
    cwd,
  );
  const level = request.scope === 'project' ? 'project' : 'user';
  const parsed = skillManager.parseSkillContent(content, skillFile, level);
  if (parsed.name !== request.slug) {
    throw RequestError.invalidParams(
      undefined,
      `Skill name "${parsed.name}" does not match requested slug "${request.slug}"`,
    );
  }

  const nextContent = setSkillFrontmatterEnabled(content, request.enabled);
  skillManager.parseSkillContent(nextContent, skillFile, level);
  // Defense-in-depth (consistent with deleteGlobalSkill): readManagedSkillFile's
  // generic fallback can resolve skillFile from listSkills() to an arbitrary
  // path. We only ever write back to the SKILL.md manifest we just read and
  // whose parsed name matched the slug, so refuse to write anything else.
  //
  // 日本語
  // 多層防御（deleteGlobalSkill と同じ方針）: readManagedSkillFile の汎用フォールバックは、listSkills() から
  // skillFile を任意のパスに解決し得る。書き戻してよいのは、いま読み込み、解析した名前が slug と一致した
  // SKILL.md マニフェストだけなので、それ以外への書き込みは拒否する。
  if (path.basename(skillFile) !== 'SKILL.md') {
    throw RequestError.invalidParams(
      undefined,
      `Refusing to write to unexpected skill file: ${skillFile}`,
    );
  }
  await fs.writeFile(skillFile, nextContent, 'utf8');
  await skillManager.refreshCache();
  return {
    slug: request.slug,
    enabled: request.enabled,
    installedPath: skillFile,
  };
}
