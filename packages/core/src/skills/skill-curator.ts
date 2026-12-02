/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { QWEN_DIR } from '../config/storage.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import {
  getArchivedSkillsRoot,
  getProjectSkillsRoot,
  SKILL_FILE_NAME,
} from './skill-paths.js';
import type { SkillConfig } from './types.js';
import { SKILL_NAME_PATTERN, validateSkillName } from './types.js';

// 【補足】このファイルの役割: 「自動生成スキル（auto-skill）」のライフサイクルを管理するキュレーター。
// auto-skill とは、エージェントが作業から学習して自動生成するプロジェクトスキル
// （スキルレビューエージェント packages/core/src/memory/skillReviewAgentPlanner.ts が
// `.qwen/skills/auto-skill-<name>/SKILL.md` に作る。
// フロントマターに `source: auto-skill` を持つ）。使われなくなったものを次の流れで整理する:
//   active（使用中）→ 30 日無活動で stale（古い）→ 90 日無活動で archived（`.qwen/archived-skills/` へ移動）
// ピン留め（pinned）されたスキルは自動整理の対象外。状態は `.qwen/skill-curator.json` に保存する。
// 主な呼び出し元:
// - packages/core/src/config/config.ts: 起動時に maybeRunAutoSkillCurator()（7 日ごとに自動実行）
// - packages/core/src/tools/skill.ts: スキル使用時に recordAutoSkillUsage()（活動時刻と回数を記録）
// - packages/cli/src/ui/commands/curator-command.ts: `/curator` コマンド（状態表示・手動実行・復元）
// セキュリティ: `.qwen/` 配下はクローンしたリポジトリから悪意ある内容（シンボリックリンク、FIFO、巨大ファイル、
// 制御文字を含む名前）が入り得るため、O_NOFOLLOW での読み込みやサイズ上限などの防御が多い。
// 並行実行: 複数の CLI プロセスが同時に動き得るので、proper-lockfile によるファイルロックで状態更新を直列化する。

// 【補足】自動実行の間隔（7 日）、stale にするまでの無活動期間（30 日）、アーカイブするまでの無活動期間（90 日）。
export const AUTO_SKILL_CURATOR_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const AUTO_SKILL_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const AUTO_SKILL_ARCHIVE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;

const debugLogger = createDebugLogger('SKILL_CURATOR');

const AUTO_SKILL_PREFIX = 'auto-skill-';
const CURATOR_STATE_VERSION = 1;
const CURATOR_STATE_FILE = 'skill-curator.json';
const CURATOR_LOCK_FILE = 'skill-curator.lock';
// A real state file is a few KB even with hundreds of skills. Cap the read so
// a crafted oversized regular file cannot drive an unbounded JSON parse.
// 本物の状態ファイルは、スキルが数百あっても数 KB 程度。読み込みに上限を設け、細工された巨大な
// 通常ファイルによって際限のない JSON 解析が起きないようにする。
const MAX_STATE_FILE_BYTES = 1024 * 1024;
// A managed SKILL.md is a small frontmatter + body. Cap the read so a crafted
// or symlinked manifest (e.g. a git-mode-120000 link to /dev/zero) cannot drive
// an unbounded read; the ceiling is well above any real manifest.
// 管理対象の SKILL.md は小さなフロントマター + 本文。読み込みに上限を設け、細工されたマニフェストや
// シンボリックリンクのマニフェスト（例: /dev/zero を指す git mode 120000 のリンク）で際限のない読み込みが
// 起きないようにする。上限は実在するどのマニフェストよりも十分大きい。
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

// O_NOFOLLOW refuses a symlink atomically at open (ELOOP) — closing the
// lstat→read TOCTOU window a bare readFile leaves open — and O_NONBLOCK keeps a
// FIFO from hanging the open (the fstat guard then rejects it as non-regular).
// Both constants are omitted on platforms that lack them (Windows), where they
// reduce to plain O_RDONLY. Resolved lazily rather than at module load so the
// node:fs constants are not touched at import time — tests that mock node:fs
// without a `constants` export install a proxy that throws on access.
// 日本語
// O_NOFOLLOW は open の時点でシンボリックリンクを不可分（atomic）に拒否する（ELOOP）— 素の readFile が
// 残す「lstat → 読み込み」間の TOCTOU（検査時と使用時のずれ）の隙を閉じる。O_NONBLOCK は FIFO で open が
// 固まらないようにする（その後の fstat のガードが通常ファイルでないとして拒否する）。どちらの定数も、
// それを持たないプラットフォーム（Windows）では省かれ、単なる O_RDONLY になる。モジュール読み込み時ではなく
// 遅延して解決するのは、import 時に node:fs の constants に触れないようにするため — `constants` を
// エクスポートしない node:fs モックを使うテストでは、アクセスすると例外を投げるプロキシが入っている。
function noFollowReadFlags(): number {
  return (
    (fsConstants.O_RDONLY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  );
}

/**
 * Read an entire regular file with O_NOFOLLOW and a size bound taken from an
 * fstat on the open descriptor. Unlike an `lstat` guard followed by a separate
 * `readFile`, this cannot be raced: a symlink swapped in after any earlier stat
 * is refused atomically at open, and the size is re-checked on the same fd that
 * is read, so a target such as /dev/zero cannot drive an unbounded read.
 *
 * 日本語
 * O_NOFOLLOW で通常ファイル全体を読み、サイズ上限は開いたディスクリプターに対する fstat から取る。
 * `lstat` のガードの後に別途 `readFile` する方式と違い、競合（レース）に負けない: 先行する stat の後で
 * シンボリックリンクに差し替えられても open の時点で不可分に拒否され、サイズも実際に読む同じ fd で
 * 再確認するので、/dev/zero のような対象で際限のない読み込みが起きることはない。
 * 【補足】`import('node:fs').Stats` は型だけを参照するインライン import 型（実行時の import は発生しない）。
 */
async function readRegularFileNoFollow(
  filePath: string,
  maxBytes: number,
): Promise<{ content: string; stat: import('node:fs').Stats }> {
  const handle = await fs.open(filePath, noFollowReadFlags());
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(
        `Auto-skill curator refuses unsafe path ${filePath} (not a regular file).`,
      );
    }
    if (stat.size > maxBytes) {
      throw new Error(`Auto-skill curator file too large at ${filePath}.`);
    }
    const content = await handle.readFile('utf8');
    return { content, stat };
  } finally {
    await handle.close().catch(() => {});
  }
}

// 【補足】自動スキルの状態。active → stale → archived と遷移し、使用や復元で active に戻る。
type AutoSkillState = 'active' | 'stale' | 'archived';

// 【補足】状態ファイルに保存する 1 スキル分の記録。日時はすべて ISO 8601 文字列。
// lastActivityAt は無活動期間の計算の基準、useCount は使用回数、pinned は自動整理から除外するフラグ。
interface AutoSkillRecord {
  skillName: string;
  firstSeenAt: string;
  lastActivityAt: string;
  lastUsedAt?: string;
  useCount: number;
  state: AutoSkillState;
  pinned: boolean;
  archivedAt?: string;
}

// 【補足】`.qwen/skill-curator.json` の全体構造。skills のキーはディレクトリ名（auto-skill-<name>）。
interface AutoSkillCuratorState {
  version: 1;
  lastRunAt?: string;
  skills: Record<string, AutoSkillRecord>;
}

// 【補足】ディスク上で見つかった管理対象スキル 1 件の情報（スキャン結果）。modifiedAt は SKILL.md の mtime。
interface ManagedAutoSkill {
  directoryName: string;
  skillName: string;
  directoryPath: string;
  manifestPath: string;
  modifiedAt: string;
}

// 【補足】以下 3 つは `/curator` コマンド（curator-command.ts）などへ返す公開用の結果型。
export interface AutoSkillCuratorEntry {
  directoryName: string;
  skillName: string;
  state: AutoSkillState;
  lastActivityAt: string;
  useCount: number;
  pinned: boolean;
}

export interface AutoSkillCuratorStatus {
  lastRunAt?: string;
  active: AutoSkillCuratorEntry[];
  stale: AutoSkillCuratorEntry[];
  archived: AutoSkillCuratorEntry[];
}

export interface AutoSkillCuratorRunResult {
  dryRun: boolean;
  checked: number;
  seeded: string[];
  markedStale: string[];
  reactivated: string[];
  archived: string[];
  skippedCollisions: string[];
  skippedErrors: string[];
}

// 【補足】自動実行（maybeRunAutoSkillCurator）の結果。判別可能ユニオンで、status により中身が変わる:
// 'seeded' = 初回なので基準時刻を記録しただけ、'not_due' = 前回から 7 日経っていない、'ran' = 実行した。
export type AutoSkillCuratorAutomaticResult =
  | { status: 'seeded'; checked: number }
  | { status: 'not_due' }
  | { status: 'ran'; result: AutoSkillCuratorRunResult };

interface CuratorPaths {
  qwenRoot: string;
  skillsRoot: string;
  archiveRoot: string;
  statePath: string;
  lockPath: string;
}

// 【補足】proper-lockfile の設定。ロック取得に失敗したら指数バックオフ（25ms〜500ms、ランダム化あり）で
// 最大 8 回再試行する。10 秒更新されないロックは stale（持ち主のプロセスが死んだ）とみなして奪える。
// realpath: false はロック対象ファイルの実在を要求しないため（lockPath 自体は作らない。withCuratorLock 参照）。
const LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  retries: {
    retries: 8,
    minTimeout: 25,
    maxTimeout: 500,
    factor: 2,
    randomize: true,
  },
  stale: 10_000,
  onCompromised: (err) => {
    debugLogger.warn('skill curator lock compromised:', err);
  },
};

function getCuratorPaths(projectRoot: string): CuratorPaths {
  const qwenRoot = path.join(projectRoot, QWEN_DIR);
  return {
    qwenRoot,
    skillsRoot: getProjectSkillsRoot(projectRoot),
    archiveRoot: getArchivedSkillsRoot(projectRoot),
    statePath: path.join(qwenRoot, CURATOR_STATE_FILE),
    lockPath: path.join(qwenRoot, CURATOR_LOCK_FILE),
  };
}

// 【補足】Object.create(null) はプロトタイプを持たない素のオブジェクト。ディレクトリ名をキーにする辞書で、
// `__proto__` や `constructor` といった名前が Object.prototype と衝突しないようにする（プロトタイプ汚染対策）。
function emptyState(): AutoSkillCuratorState {
  return { version: CURATOR_STATE_VERSION, skills: Object.create(null) };
}

function isMissing(error: unknown): boolean {
  return (
    error != null &&
    typeof error === 'object' &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function requireTimestamp(value: unknown, field: string): string {
  if (parseTimestamp(value) === undefined) {
    throw new Error(`Invalid auto-skill curator state: ${field} is invalid.`);
  }
  return value as string;
}

// 【補足】JSON.parse した値（unknown 型）を 1 項目ずつ検証して AutoSkillCuratorState に変換する。
// 形が不正なら例外を投げる（壊れた状態ファイルを黙って受け入れない）。`...(条件 ? {...} : {})` は
// 任意項目を「値があるときだけ」オブジェクトに含める書き方。
function parseState(raw: unknown, statePath: string): AutoSkillCuratorState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid auto-skill curator state at ${statePath}.`);
  }
  const input = raw as Record<string, unknown>;
  if (input['version'] !== CURATOR_STATE_VERSION) {
    throw new Error(
      `Unsupported auto-skill curator state version at ${statePath}.`,
    );
  }
  const rawSkills = input['skills'];
  if (!rawSkills || typeof rawSkills !== 'object' || Array.isArray(rawSkills)) {
    throw new Error(`Invalid auto-skill curator state at ${statePath}.`);
  }

  const skills = Object.create(null) as Record<string, AutoSkillRecord>;
  for (const [directoryName, value] of Object.entries(rawSkills)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(
        `Invalid auto-skill curator record for ${directoryName}.`,
      );
    }
    const record = value as Record<string, unknown>;
    const state = record['state'];
    if (state !== 'active' && state !== 'stale' && state !== 'archived') {
      throw new Error(
        `Invalid auto-skill curator record for ${directoryName}.`,
      );
    }
    const skillName = record['skillName'];
    const useCount = record['useCount'];
    const pinned = record['pinned'];
    if (
      typeof skillName !== 'string' ||
      !Number.isInteger(useCount) ||
      (useCount as number) < 0 ||
      (pinned !== undefined && typeof pinned !== 'boolean')
    ) {
      throw new Error(
        `Invalid auto-skill curator record for ${directoryName}.`,
      );
    }
    skills[directoryName] = {
      skillName,
      firstSeenAt: requireTimestamp(
        record['firstSeenAt'],
        `${directoryName}.firstSeenAt`,
      ),
      lastActivityAt: requireTimestamp(
        record['lastActivityAt'],
        `${directoryName}.lastActivityAt`,
      ),
      useCount: useCount as number,
      state,
      pinned: pinned ?? false,
      ...(record['lastUsedAt'] !== undefined
        ? {
            lastUsedAt: requireTimestamp(
              record['lastUsedAt'],
              `${directoryName}.lastUsedAt`,
            ),
          }
        : {}),
      ...(record['archivedAt'] !== undefined
        ? {
            archivedAt: requireTimestamp(
              record['archivedAt'],
              `${directoryName}.archivedAt`,
            ),
          }
        : {}),
    };
  }

  return {
    version: CURATOR_STATE_VERSION,
    skills,
    ...(input['lastRunAt'] !== undefined
      ? { lastRunAt: requireTimestamp(input['lastRunAt'], 'lastRunAt') }
      : {}),
  };
}

// 【補足】状態ファイルを安全に読む。無ければ空の状態を返す。危険なパスやサイズ超過では例外を投げる（フェイルクローズ）。
async function readState(statePath: string): Promise<AutoSkillCuratorState> {
  let stat: import('node:fs').Stats;
  try {
    stat = await fs.lstat(statePath);
  } catch (error) {
    if (isMissing(error)) return emptyState();
    throw error;
  }
  // Mirror the noFollow/lstat guards every write already uses: a state file
  // that is a symlink (committable via git mode 120000, e.g. pointing at
  // /dev/zero or a path outside .qwen/) or a FIFO would otherwise be followed,
  // driving an unbounded read (OOM) or blocking the CLI boot indefinitely.
  // 日本語
  // 書き込み側がすでに使っている noFollow/lstat のガードと同じことを読み込みでも行う: 状態ファイルが
  // シンボリックリンク（git mode 120000 でコミット可能。例えば /dev/zero や .qwen/ の外を指す）や FIFO だと、
  // そのままでは追従してしまい、際限のない読み込み（メモリ不足）や CLI 起動の無期限ブロックを招く。
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Auto-skill curator refuses unsafe path ${statePath}.`);
  }
  if (stat.size > MAX_STATE_FILE_BYTES) {
    throw new Error(`Invalid auto-skill curator state at ${statePath}.`);
  }
  let content: string;
  try {
    // Read with O_NOFOLLOW rather than a bare readFile: the lstat above only
    // proves the path was safe at that instant, so a symlink (or a growing
    // file) swapped in before the read would otherwise be followed. The
    // O_NOFOLLOW open refuses that atomically and the fstat re-bounds the size.
    // 日本語
    // 素の readFile ではなく O_NOFOLLOW で読む: 上の lstat はその瞬間にパスが安全だったことを示すだけなので、
    // 読み込み前に差し替えられたシンボリックリンク（や伸びたファイル）にはそのままだと追従してしまう。
    // O_NOFOLLOW の open はそれを不可分に拒否し、fstat がサイズを改めて制限する。
    // 【補足】`({ content } = await ...)` は既存の変数への分割代入。文頭の `{` がブロックと解釈されないよう括弧で囲む。
    ({ content } = await readRegularFileNoFollow(
      statePath,
      MAX_STATE_FILE_BYTES,
    ));
  } catch (error) {
    if (isMissing(error)) return emptyState();
    // The file passed the lstat guard, but the read can still fail because it
    // raced into a symlink / non-regular file, grew past the cap, or hit a
    // transient I/O error such as EMFILE, EACCES, or EIO. Fail closed either
    // way, while retaining the original failure for diagnosis.
    // 日本語
    // ファイルは lstat のガードを通過したが、読み込みはまだ失敗し得る: シンボリックリンクや通常ファイル以外に
    // 差し替えられた、上限を超えて伸びた、あるいは EMFILE、EACCES、EIO のような一時的な I/O エラー。
    // いずれの場合もフェイルクローズ（安全側で失敗）にし、元の失敗は診断用に保持する（Error の cause）。
    throw new Error(`Auto-skill curator refuses unsafe path ${statePath}.`, {
      cause: error,
    });
  }
  try {
    return parseState(JSON.parse(content), statePath);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid auto-skill curator state at ${statePath}.`);
    }
    throw error;
  }
}

// 【補足】SKILL.md のフロントマターから、自動生成スキルの名前を取り出す。`source: auto-skill` でない
// （ユーザーが手で書いた）スキルや、名前が不正なものは undefined を返し、キュレーターの管理対象から外す。
function parseAutoSkillName(content: string): string | undefined {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
    content,
  );
  if (!match) return undefined;
  const frontmatter = parseYaml(match[1]);
  if (frontmatter['source'] !== 'auto-skill') return undefined;
  const name = frontmatter['name'];
  if (typeof name !== 'string') return undefined;
  try {
    validateSkillName(name);
  } catch {
    return undefined;
  }
  return name;
}

// 【補足】管理対象のディレクトリ名か判定する: `auto-skill-` で始まり、パス区切りを含まず、許可文字だけから成る。
function isManagedDirectoryName(directoryName: string): boolean {
  return (
    directoryName.startsWith(AUTO_SKILL_PREFIX) &&
    path.basename(directoryName) === directoryName &&
    // Restrict to the skill-name charset (letters, digits, _ : . -). A managed
    // directory is always `auto-skill-<name>` where `<name>` passes
    // validateSkillName and the prefix chars are within the same set, so this
    // never rejects a legitimately generated directory. It does reject names
    // carrying ANSI/control bytes, whose `directoryName` is later printed
    // verbatim by the non-interactive `/curator` output (which, unlike the TUI,
    // does not run escapeAnsiCtrlCodes) — closing a terminal control-sequence
    // injection via a crafted directory committed to a cloned repo.
    // 日本語
    // スキル名の文字集合（英字、数字、_ : . -）に制限する。管理対象のディレクトリは常に `auto-skill-<name>`
    // で、`<name>` は validateSkillName を通過し、接頭辞の文字も同じ集合に含まれるので、正当に生成された
    // ディレクトリを拒否することはない。一方、ANSI/制御バイトを含む名前は拒否する。その `directoryName` は
    // 後で非対話の `/curator` 出力にそのまま表示され、（TUI と違って）escapeAnsiCtrlCodes を通さないため、
    // クローンしたリポジトリにコミットされた細工ディレクトリによる端末制御シーケンスの注入を防ぐ。
    SKILL_NAME_PATTERN.test(directoryName)
  );
}

// 【補足】root/directoryName が管理対象の自動スキルなら情報を返し、そうでなければ（不在・危険・形式不正のいずれも）
// undefined を返す。例外は投げない（catch で握りつぶす）。
async function readManagedSkill(
  root: string,
  directoryName: string,
): Promise<ManagedAutoSkill | undefined> {
  if (!isManagedDirectoryName(directoryName)) return undefined;
  const directoryPath = path.join(root, directoryName);
  const manifestPath = path.join(directoryPath, SKILL_FILE_NAME);
  try {
    const directoryStat = await fs.lstat(directoryPath);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      return undefined;
    }
    // Read the manifest with O_NOFOLLOW instead of the previous
    // `Promise.all([lstat, readFile])`, where the readFile ran concurrently
    // with the lstat guard: a symlinked SKILL.md (git mode 120000, survives a
    // clone) pointing at /dev/zero would begin an unbounded read before the
    // lstat could reject it. The O_NOFOLLOW open refuses the symlink atomically
    // and the fstat bounds the read, so a crafted manifest cannot OOM the scan.
    // 日本語
    // 以前の `Promise.all([lstat, readFile])` ではなく O_NOFOLLOW でマニフェストを読む。以前の方式では
    // readFile が lstat のガードと並行して走っていたため、/dev/zero を指すシンボリックリンクの SKILL.md
    // （git mode 120000 でクローン後も残る）が、lstat が拒否する前に際限のない読み込みを始めてしまった。
    // O_NOFOLLOW の open はシンボリックリンクを不可分に拒否し、fstat が読み込みを制限するので、
    // 細工されたマニフェストでスキャンがメモリ不足になることはない。
    const { content, stat: manifestStat } = await readRegularFileNoFollow(
      manifestPath,
      MAX_MANIFEST_BYTES,
    );
    const skillName = parseAutoSkillName(content);
    if (!skillName) return undefined;
    return {
      directoryName,
      skillName,
      directoryPath,
      manifestPath,
      modifiedAt: manifestStat.mtime.toISOString(),
    };
  } catch {
    return undefined;
  }
}

// 【補足】root 直下の管理対象スキルを並列（Promise.all）に読み、ディレクトリ名順に並べて返す。
// root 自体がシンボリックリンクなら拒否（例外）、存在しなければ空配列。
// `(skill): skill is ManagedAutoSkill => ...` は型ガード（type predicate）で、filter 後の配列の型から
// undefined を取り除く。
async function scanManagedSkills(root: string): Promise<ManagedAutoSkill[]> {
  let entries: Array<import('node:fs').Dirent>;
  try {
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error(`Auto-skill curator refuses unsafe path ${root}.`);
    }
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }

  const skills = await Promise.all(
    entries
      .filter(
        (entry) => entry.isDirectory() && isManagedDirectoryName(entry.name),
      )
      .map((entry) => readManagedSkill(root, entry.name)),
  );
  return skills
    .filter((skill): skill is ManagedAutoSkill => skill !== undefined)
    .sort((a, b) => a.directoryName.localeCompare(b.directoryName));
}

// 【補足】以下 2 つは、ディレクトリを（必要なら）作成し、それがシンボリックリンクでない本物のディレクトリかを確認する。
async function ensureSafeQwenRoot(paths: CuratorPaths): Promise<void> {
  await fs.mkdir(paths.qwenRoot, { recursive: true });
  const stat = await fs.lstat(paths.qwenRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(
      `Auto-skill curator refuses unsafe path ${paths.qwenRoot}.`,
    );
  }
}

async function ensureSafeDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Auto-skill curator refuses unsafe path ${directory}.`);
  }
}

// 【補足】プロジェクト単位のファイルロックを取って operation を実行し、終わったら必ず解放する。
// ジェネリクス <T> は operation の戻り値の型をそのまま返すため（Java の <T> T withLock(...) と同様）。
async function withCuratorLock<T>(
  projectRoot: string,
  operation: (paths: CuratorPaths) => Promise<T>,
): Promise<T> {
  const paths = getCuratorPaths(projectRoot);
  await ensureSafeQwenRoot(paths);
  // proper-lockfile acquires `${lockPath}.lock` with an atomic mkdir. Do not
  // create or validate `lockPath` itself: it is not the lock and would leave a
  // permanent placeholder file behind after every curator operation.
  // 日本語
  // proper-lockfile は不可分な mkdir で `${lockPath}.lock` を取得する。`lockPath` 自体は作成も検証もしない:
  // それはロックではなく、作るとキュレーター操作のたびに永続的なプレースホルダーファイルが残ってしまう。
  const release = await lockfile.lock(paths.lockPath, LOCK_OPTIONS);
  try {
    return await operation(paths);
  } finally {
    try {
      await release();
    } catch {
      // The state mutation already completed; stale-lock cleanup is non-fatal.
      // 状態の変更はすでに完了している。古いロックの後片付けに失敗しても致命的ではない。
    }
  }
}

// 【補足】状態から該当スキルの記録を取り出す。無ければ firstSeenAt を基準時刻として新規作成し、state に登録する
// （引数の state を直接書き換える副作用あり）。既存の記録はスキル名だけ最新に更新する。
function recordForSkill(
  state: AutoSkillCuratorState,
  skill: ManagedAutoSkill,
  firstSeenAt: string = skill.modifiedAt,
): AutoSkillRecord {
  const existing = state.skills[skill.directoryName];
  if (existing) {
    existing.skillName = skill.skillName;
    return existing;
  }
  const record: AutoSkillRecord = {
    skillName: skill.skillName,
    firstSeenAt,
    lastActivityAt: firstSeenAt,
    useCount: 0,
    state: 'active',
    pinned: false,
  };
  state.skills[skill.directoryName] = record;
  return record;
}

// 【補足】最後の活動時刻（ミリ秒）を、SKILL.md の mtime・初回発見・最終活動・最終使用の最大値として求める。
// mtime が未来の時刻（時計のずれや細工）なら無視し、無活動期間が不当に短くならないようにする。
function lastActivityMs(
  skill: ManagedAutoSkill,
  record: AutoSkillRecord,
  nowMs: number,
): number {
  const mtimeMs = parseTimestamp(skill.modifiedAt) ?? 0;
  return Math.max(
    mtimeMs <= nowMs ? mtimeMs : 0,
    parseTimestamp(record.firstSeenAt) ?? 0,
    parseTimestamp(record.lastActivityAt) ?? 0,
    parseTimestamp(record.lastUsedAt) ?? 0,
  );
}

function entryFor(
  skill: ManagedAutoSkill,
  record: AutoSkillRecord,
  state: AutoSkillState,
  nowMs: number,
): AutoSkillCuratorEntry {
  return {
    directoryName: skill.directoryName,
    skillName: skill.skillName,
    state,
    lastActivityAt: new Date(
      lastActivityMs(skill, record, nowMs),
    ).toISOString(),
    useCount: record.useCount,
    pinned: record.pinned,
  };
}

// 【補足】アーカイブ移動（rename）を逆順に元へ戻す。状態ファイルの書き込みに失敗したときに、
// ディスク上の配置と状態ファイルの内容が食い違わないようにするための補償処理。
async function rollbackMoves(
  moved: Array<{ source: string; destination: string }>,
): Promise<string[]> {
  const errors: string[] = [];
  for (const move of [...moved].reverse()) {
    try {
      await fs.rename(move.destination, move.source);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return errors;
}

// 【補足】ロック取得済みの前提で、キュレーションを 1 回実行する本体。
// 手順:
// 1. 管理対象スキルをスキャンし、記録の無いものは seeded（新規登録）として今回は何もしない
// 2. ピン留めは飛ばす
// 3. 無活動期間が 90 日以上 → 再読み込みして改めて確認（スキャン後に更新された可能性）し、
//    それでも 90 日以上なら `.qwen/archived-skills/` へ rename（移動先に同名があれば衝突としてスキップ）
// 4. 30 日以上 → stale、30 日未満 → active に戻す
// 5. どちらのルートにもディレクトリが無い記録を削除（状態ファイルの肥大化防止）
// 6. 状態ファイルをアトミックに書き込む。途中で例外が出たら、移動したディレクトリを元に戻す
async function runLocked(
  paths: CuratorPaths,
  state: AutoSkillCuratorState,
  now: Date,
): Promise<AutoSkillCuratorRunResult> {
  const skills = await scanManagedSkills(paths.skillsRoot);
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const result: AutoSkillCuratorRunResult = {
    dryRun: false,
    checked: skills.length,
    seeded: [],
    markedStale: [],
    reactivated: [],
    archived: [],
    skippedCollisions: [],
    skippedErrors: [],
  };
  const moved: Array<{ source: string; destination: string }> = [];

  try {
    for (const scanned of skills) {
      const existing = state.skills[scanned.directoryName];
      const record = recordForSkill(state, scanned, nowIso);
      if (!existing) {
        result.seeded.push(scanned.directoryName);
        continue;
      }
      if (record.pinned) continue;
      const inactivityMs = nowMs - lastActivityMs(scanned, record, nowMs);
      if (inactivityMs >= AUTO_SKILL_ARCHIVE_AFTER_MS) {
        const current = await readManagedSkill(
          paths.skillsRoot,
          scanned.directoryName,
        );
        if (!current) continue;
        const currentInactivityMs =
          nowMs - lastActivityMs(current, record, nowMs);
        if (currentInactivityMs < AUTO_SKILL_ARCHIVE_AFTER_MS) {
          if (currentInactivityMs >= AUTO_SKILL_STALE_AFTER_MS) {
            if (record.state !== 'stale') {
              record.state = 'stale';
              delete record.archivedAt;
              result.markedStale.push(scanned.directoryName);
            }
          } else if (record.state !== 'active') {
            record.state = 'active';
            delete record.archivedAt;
            result.reactivated.push(scanned.directoryName);
          }
          continue;
        }
        await ensureSafeDirectory(paths.archiveRoot);
        const destination = path.join(paths.archiveRoot, scanned.directoryName);
        try {
          await fs.lstat(destination);
          result.skippedCollisions.push(scanned.directoryName);
          continue;
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        try {
          await fs.rename(current.directoryPath, destination);
        } catch {
          result.skippedErrors.push(scanned.directoryName);
          continue;
        }
        moved.push({ source: current.directoryPath, destination });
        record.state = 'archived';
        record.archivedAt = nowIso;
        result.archived.push(scanned.directoryName);
      } else if (inactivityMs >= AUTO_SKILL_STALE_AFTER_MS) {
        if (record.state !== 'stale') {
          record.state = 'stale';
          delete record.archivedAt;
          result.markedStale.push(scanned.directoryName);
        }
      } else if (record.state !== 'active') {
        record.state = 'active';
        delete record.archivedAt;
        result.reactivated.push(scanned.directoryName);
      }
    }
    // Prune records whose directory exists in neither root so the state
    // file does not grow without bound in long-lived projects. Check raw
    // directory presence (not eligibility) so an ineligible-but-present
    // directory keeps its record.
    // 日本語
    // どちらのルートにもディレクトリが存在しない記録を削除し、長く使われるプロジェクトで状態ファイルが
    // 際限なく大きくならないようにする。（管理対象としての適格性ではなく）ディレクトリが生で存在するかを
    // 確認するので、適格でなくても存在するディレクトリは記録を保持する。
    const listDirs = async (root: string): Promise<Set<string>> => {
      try {
        const entries = await fs.readdir(root, { withFileTypes: true });
        return new Set(
          entries.filter((e) => e.isDirectory()).map((e) => e.name),
        );
      } catch {
        return new Set();
      }
    };
    const [liveDirs, archiveDirs] = await Promise.all([
      listDirs(paths.skillsRoot),
      listDirs(paths.archiveRoot),
    ]);
    for (const dirName of Object.keys(state.skills)) {
      if (!liveDirs.has(dirName) && !archiveDirs.has(dirName)) {
        delete state.skills[dirName];
      }
    }
    state.lastRunAt = nowIso;
    await atomicWriteJSON(paths.statePath, state, {
      mode: 0o600,
      noFollow: true,
    });
    return result;
  } catch (error) {
    const rollbackErrors = await rollbackMoves(moved);
    if (rollbackErrors.length > 0) {
      throw new Error(`Rollback failed: ${rollbackErrors.join('; ')}`, {
        cause: error,
      });
    }
    throw error;
  }
}

// 【補足】dry-run（試行）用。ロックも書き込みもせず、runLocked と同じ判定で「何が起きるか」だけを返す。
// recordForSkill は読み込んだ state（メモリ上のコピー）を書き換えるが保存はしないので、ディスクへの副作用はない。
// 細かな違い: runLocked はアーカイブ直前にスキルを再読み込みして再判定するが、こちらは再判定しない。
async function previewRun(
  projectRoot: string,
  now: Date,
): Promise<AutoSkillCuratorRunResult> {
  const paths = getCuratorPaths(projectRoot);
  const [state, skills] = await Promise.all([
    readState(paths.statePath),
    scanManagedSkills(paths.skillsRoot),
  ]);
  const result: AutoSkillCuratorRunResult = {
    dryRun: true,
    checked: skills.length,
    seeded: [],
    markedStale: [],
    reactivated: [],
    archived: [],
    skippedCollisions: [],
    skippedErrors: [],
  };
  const nowMs = now.getTime();
  for (const skill of skills) {
    const existing = state.skills[skill.directoryName];
    if (!existing) {
      result.seeded.push(skill.directoryName);
      continue;
    }
    const record = recordForSkill(state, skill);
    if (record.pinned) continue;
    const inactivityMs = nowMs - lastActivityMs(skill, record, nowMs);
    if (inactivityMs >= AUTO_SKILL_ARCHIVE_AFTER_MS) {
      try {
        await fs.lstat(path.join(paths.archiveRoot, skill.directoryName));
        result.skippedCollisions.push(skill.directoryName);
      } catch (error) {
        if (!isMissing(error)) throw error;
        result.archived.push(skill.directoryName);
      }
    } else if (
      inactivityMs >= AUTO_SKILL_STALE_AFTER_MS &&
      record.state !== 'stale'
    ) {
      result.markedStale.push(skill.directoryName);
    } else if (
      inactivityMs < AUTO_SKILL_STALE_AFTER_MS &&
      record.state !== 'active'
    ) {
      result.reactivated.push(skill.directoryName);
    }
  }
  return result;
}

// 【補足】手動実行の入口（`/curator` コマンドから呼ばれる）。dryRun なら previewRun、そうでなければロックを取って実行する。
// options.now はテストで現在時刻を固定するための注入口。
export async function runAutoSkillCurator(
  projectRoot: string,
  options: { dryRun?: boolean; now?: Date } = {},
): Promise<AutoSkillCuratorRunResult> {
  const now = options.now ?? new Date();
  if (options.dryRun) return previewRun(projectRoot, now);
  return withCuratorLock(projectRoot, async (paths) =>
    runLocked(paths, await readState(paths.statePath), now),
  );
}

// 【補足】起動時の自動実行の入口（config.ts の初期化処理から、auto-skill 有効かつ信頼済みフォルダーの場合に呼ばれる）。
// 前回実行から 7 日未満なら何もしない。初回（lastRunAt なし）は既存スキルを基準時刻「今」で登録するだけで、
// アーカイブは行わない（初めて見たスキルに猶予を与えるため）。
export async function maybeRunAutoSkillCurator(
  projectRoot: string,
  now: Date = new Date(),
): Promise<AutoSkillCuratorAutomaticResult> {
  const paths = getCuratorPaths(projectRoot);
  // Fast path: readState is safe unlocked (atomic-rename writes prevent torn
  // reads), so most boots return not_due without paying for the lock.
  // 日本語
  // 高速経路: readState はロックなしでも安全（アトミックな rename による書き込みなので、書きかけの内容を
  // 読むことはない）。そのため大半の起動はロックのコストを払わずに not_due を返す。
  // 【補足】`!`（非 null アサーション）は「ここでは undefined にならない」とコンパイラに伝える。parseState で
  // lastRunAt の形式は検証済みなので parseTimestamp は数値を返す。
  const unlocked = await readState(paths.statePath);
  if (unlocked.lastRunAt) {
    const lastRunMs = parseTimestamp(unlocked.lastRunAt)!;
    if (now.getTime() - lastRunMs < AUTO_SKILL_CURATOR_INTERVAL_MS) {
      return { status: 'not_due' };
    }
  }
  return withCuratorLock(projectRoot, async (lockedPaths) => {
    const state = await readState(lockedPaths.statePath);
    if (!state.lastRunAt) {
      const nowIso = now.toISOString();
      const skills = await scanManagedSkills(lockedPaths.skillsRoot);
      if (skills.length === 0 && Object.keys(state.skills).length === 0) {
        return { status: 'seeded', checked: 0 };
      }
      for (const skill of skills) {
        const existing = state.skills[skill.directoryName];
        state.skills[skill.directoryName] = {
          skillName: skill.skillName,
          // Preserve an existing baseline the way useCount/pinned/lastUsedAt are
          // preserved below: if recordAutoSkillUsage already created a record
          // before this first curator run, overwriting firstSeenAt/
          // lastActivityAt with `now` would reset the inactivity clock and delay
          // the stale transition. A brand-new skill still gets a fresh `now`
          // baseline (never the old manifest mtime), keeping first-sight grace.
          // 日本語
          // 既存の基準値は、下で useCount/pinned/lastUsedAt を保持しているのと同じように保持する:
          // この初回キュレーター実行の前に recordAutoSkillUsage がすでに記録を作っていた場合、
          // firstSeenAt/lastActivityAt を `now` で上書きすると無活動の計時がリセットされ、stale への遷移が
          // 遅れてしまう。まったく新しいスキルには（古いマニフェストの mtime ではなく）新しい `now` を基準にし、
          // 初めて見たときの猶予を保つ。
          firstSeenAt: existing?.firstSeenAt ?? nowIso,
          lastActivityAt: existing?.lastActivityAt ?? nowIso,
          useCount: existing?.useCount ?? 0,
          state: 'active',
          pinned: existing?.pinned ?? false,
          ...(existing?.lastUsedAt ? { lastUsedAt: existing.lastUsedAt } : {}),
        };
      }
      state.lastRunAt = nowIso;
      await atomicWriteJSON(lockedPaths.statePath, state, {
        mode: 0o600,
        noFollow: true,
      });
      return { status: 'seeded', checked: skills.length };
    }
    // Re-check under lock: another process may have run while we waited.
    // ロックの下で再確認する: ロックを待っている間に別のプロセスが実行したかもしれない（ダブルチェック）。
    const lastRunMs = parseTimestamp(state.lastRunAt)!;
    if (now.getTime() - lastRunMs < AUTO_SKILL_CURATOR_INTERVAL_MS) {
      return { status: 'not_due' };
    }
    return {
      status: 'ran',
      result: await runLocked(lockedPaths, state, now),
    };
  });
}

// 【補足】スキルが使われたことを記録する（packages/core/src/tools/skill.ts から、失敗しても無視する形で呼ばれる）。
// project レベルで、かつ `.qwen/skills/` 直下の管理対象ディレクトリの SKILL.md である場合だけ記録し、true を返す。
// ロック取得前と取得後の 2 回チェックするのは、ロック不要なケース（大半の非自動スキル）を安く弾くためと、
// 待っている間の変化に備えるため。使用されると状態は active に戻る。
export async function recordAutoSkillUsage(
  projectRoot: string,
  skill: Pick<SkillConfig, 'filePath' | 'name' | 'level'>,
  now: Date = new Date(),
): Promise<boolean> {
  if (skill.level !== 'project') return false;
  const paths = getCuratorPaths(projectRoot);
  const resolvedManifestPath = path.resolve(skill.filePath);
  const directoryPath = path.dirname(resolvedManifestPath);
  if (path.dirname(directoryPath) !== path.resolve(paths.skillsRoot)) {
    return false;
  }
  const directoryName = path.basename(directoryPath);
  const candidate = await readManagedSkill(paths.skillsRoot, directoryName);
  if (!candidate || candidate.manifestPath !== resolvedManifestPath) {
    return false;
  }
  return withCuratorLock(projectRoot, async (lockedPaths) => {
    const managed = await readManagedSkill(
      lockedPaths.skillsRoot,
      directoryName,
    );
    if (!managed || managed.manifestPath !== resolvedManifestPath) {
      return false;
    }
    const state = await readState(lockedPaths.statePath);
    const nowIso = now.toISOString();
    const record = recordForSkill(state, managed, nowIso);
    record.lastActivityAt = nowIso;
    record.lastUsedAt = nowIso;
    record.useCount += 1;
    record.state = 'active';
    delete record.archivedAt;
    await atomicWriteJSON(lockedPaths.statePath, state, {
      mode: 0o600,
      noFollow: true,
    });
    return true;
  });
}

// 【補足】ピン留めの設定/解除。ピン留めされたスキルは自動の stale/archive の対象外になる。
export async function setAutoSkillPinned(
  projectRoot: string,
  directoryName: string,
  pinned: boolean,
  now: Date = new Date(),
): Promise<void> {
  if (!isManagedDirectoryName(directoryName)) {
    throw new Error(
      `Managed auto-skill not found: ${JSON.stringify(directoryName)}.`,
    );
  }
  await withCuratorLock(projectRoot, async (paths) => {
    const managed = await readManagedSkill(paths.skillsRoot, directoryName);
    if (!managed) {
      throw new Error(`Managed auto-skill not found: ${directoryName}.`);
    }
    const state = await readState(paths.statePath);
    const record = recordForSkill(state, managed, now.toISOString());
    record.pinned = pinned;
    await atomicWriteJSON(paths.statePath, state, {
      mode: 0o600,
      noFollow: true,
    });
  });
}

// 【補足】`/curator` の状態表示用。ロックなしで読み、現在時刻から見た「実効状態」で active/stale/archived に分類する。
// ピン留めされていれば、記録上 stale でない限り active 扱い。アーカイブ側と同名のライブスキルがあればライブ側を優先する。
// 状態ファイルへの書き込みは行わない（recordForSkill によるメモリ上の変更は捨てられる）。
export async function getAutoSkillCuratorStatus(
  projectRoot: string,
  now: Date = new Date(),
): Promise<AutoSkillCuratorStatus> {
  const paths = getCuratorPaths(projectRoot);
  const [state, liveSkills, archivedSkills] = await Promise.all([
    readState(paths.statePath),
    scanManagedSkills(paths.skillsRoot),
    scanManagedSkills(paths.archiveRoot),
  ]);
  const status: AutoSkillCuratorStatus = {
    lastRunAt: state.lastRunAt,
    active: [],
    stale: [],
    archived: [],
  };
  const nowMs = now.getTime();
  for (const skill of liveSkills) {
    const record = recordForSkill(state, skill, now.toISOString());
    const inactivityMs = nowMs - lastActivityMs(skill, record, nowMs);
    const effectiveState: AutoSkillState = record.pinned
      ? record.state === 'stale'
        ? 'stale'
        : 'active'
      : inactivityMs >= AUTO_SKILL_STALE_AFTER_MS
        ? 'stale'
        : 'active';
    status[effectiveState].push(entryFor(skill, record, effectiveState, nowMs));
  }
  const liveNames = new Set(liveSkills.map((s) => s.directoryName));
  for (const skill of archivedSkills) {
    if (liveNames.has(skill.directoryName)) continue;
    const record = recordForSkill(state, skill);
    status.archived.push(entryFor(skill, record, 'archived', nowMs));
  }
  return status;
}

// 【補足】アーカイブ済みスキルを `.qwen/skills/` に戻す（`/curator` コマンドから呼ばれる）。
// 手順: 名前とアーカイブルートの安全性を確認 → 対象を読み込み → 戻し先に同名が無いことを確認 →
// 状態を active に更新 → rename で移動 → 状態ファイルを書き込み（失敗したら rename を元に戻す）。
export async function restoreArchivedAutoSkill(
  projectRoot: string,
  directoryName: string,
  now: Date = new Date(),
): Promise<void> {
  await withCuratorLock(projectRoot, async (paths) => {
    if (!isManagedDirectoryName(directoryName)) {
      throw new Error(
        `Archived auto-skill not found: ${JSON.stringify(directoryName)}.`,
      );
    }
    const archiveRootStat = await fs.lstat(paths.archiveRoot).catch((error) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!archiveRootStat) {
      throw new Error(`Archived auto-skill not found: ${directoryName}.`);
    }
    if (!archiveRootStat.isDirectory() || archiveRootStat.isSymbolicLink()) {
      throw new Error(
        `Auto-skill curator refuses unsafe path ${paths.archiveRoot}.`,
      );
    }
    const archived = await readManagedSkill(paths.archiveRoot, directoryName);
    if (!archived) {
      // readManagedSkill returns undefined both when the directory is absent
      // and when it exists but is not an eligible archived skill (e.g. a
      // hand-edited manifest that lost its frontmatter). Distinguish the two so
      // a plainly-present directory is not reported as missing.
      // 日本語
      // readManagedSkill は、ディレクトリが存在しない場合と、存在するがアーカイブ済みスキルとして適格でない場合
      // （例: 手で編集してフロントマターを失ったマニフェスト）の両方で undefined を返す。両者を区別し、
      // 明らかに存在するディレクトリを「見つからない」と報告しないようにする。
      let directoryExists = true;
      try {
        await fs.lstat(path.join(paths.archiveRoot, directoryName));
      } catch (error) {
        if (!isMissing(error)) throw error;
        directoryExists = false;
      }
      throw new Error(
        directoryExists
          ? `Archived auto-skill ${directoryName} is not an eligible managed skill.`
          : `Archived auto-skill not found: ${directoryName}.`,
      );
    }
    const destination = path.join(paths.skillsRoot, directoryName);
    try {
      await fs.lstat(destination);
      throw new Error(
        `Cannot restore ${directoryName}: an active directory already exists.`,
      );
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await ensureSafeDirectory(paths.skillsRoot);
    const state = await readState(paths.statePath);
    const record = recordForSkill(state, archived);
    record.state = 'active';
    record.lastActivityAt = now.toISOString();
    delete record.archivedAt;

    await fs.rename(archived.directoryPath, destination);
    try {
      await atomicWriteJSON(paths.statePath, state, {
        mode: 0o600,
        noFollow: true,
      });
    } catch (error) {
      try {
        await fs.rename(destination, archived.directoryPath);
      } catch (rollbackError) {
        throw new Error(
          `Rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          { cause: error },
        );
      }
      throw error;
    }
  });
}
