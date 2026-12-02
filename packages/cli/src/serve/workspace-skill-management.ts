// 【補足】このファイルの役割: qwen serve デーモンがワークスペース（`<workspace>/.qwen/skills`）
// またはグローバル（`~/.qwen/skills`）にスキル（SKILL.md を含むディレクトリ）を
// インストール/削除する処理の本体。インストール元は GitHub URL・ローカルフォルダ・
// base64 の ZIP・事前にディスクへ保存された ZIP（prepared-zip）の 4 種類。
// 処理の基本方針:
// 1. 一時的なステージング（staging）ディレクトリに展開し、パス・サイズ・ファイル数・
//    シンボリックリンク等を厳しく検査する（ZIP Slip やパストラバーサル対策）。
// 2. SKILL.md を解析し、要求されたスキル名と一致するか確認する。
// 3. 既存スキルをバックアップへ rename → ステージングを本番位置へ rename（原子的な差し替え）。
//    失敗したらバックアップから復元し、復元にも失敗したら WorkspaceSkillRecoveryError を投げる。
// 主な呼び出し元: packages/cli/src/serve/workspace-service/index.ts の installWorkspaceSkill、
// packages/cli/src/serve/server.ts、packages/cli/src/serve/routes/workspace-skills.ts、
// packages/cli/src/serve/routes/skill-archive-install.ts（prepared-zip）。
// 引数 assertGenerationOpen は、処理中にワークスペースランタイムの世代が閉じられた
// （ワークスペース削除・再読み込みなど）場合に WorkspaceGenerationClosedError を投げる関数で、
// 各ファイル操作の直前に呼んで古い世代のまま書き込みを続けないようにしている。
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

import type { Config } from '@qwen-code/qwen-code-core';
import { SkillManager } from '@qwen-code/qwen-code-core/skills/skill-manager.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { sanitizeChildEnv } from '@qwen-code/qwen-code-core/utils/sanitize-child-env.js';
import {
  fromBuffer,
  open as openZipFile,
  type Entry,
  type ZipFile,
} from 'yauzl';

// 【補足】インストール先のスコープ。'workspace' は <workspace>/.qwen/skills、'global' は ~/.qwen/skills。
// 文字列リテラルのユニオン型で、Java の enum に相当する使い方。
export type WorkspaceSkillScope = 'workspace' | 'global';

// 【補足】インストール元。`type` フィールドで種類を判別する「判別可能なユニオン型」
// （discriminated union）。`if (source.type === 'github')` の分岐内では TypeScript が
// 自動的に `{ type: 'github'; url: string }` に型を絞り込む（Java のパターンマッチ付き sealed interface に近い）。
export type WorkspaceSkillInstallSource =
  | { type: 'github'; url: string }
  | { type: 'folder'; path: string }
  | { type: 'zip'; contentBase64: string }
  | { type: 'prepared-zip'; path: string };

export interface WorkspaceSkillInstallRequest {
  name: string;
  scope: WorkspaceSkillScope;
  source: WorkspaceSkillInstallSource;
}

export interface WorkspaceSkillMutationResult {
  skillName: string;
  scope: WorkspaceSkillScope;
  installedPath?: string;
  deleted?: boolean;
}

// 【補足】インストールのオプション。
// - signal: 中断シグナル（AbortSignal）。クライアント切断などで処理を打ち切る
// - beforePublish: 検証完了後、本番ディレクトリへの差し替え直前に呼ばれるフック
//   （例外を投げれば公開を中止できる）
// - onCommitted: 差し替え完了直後（バックアップ削除の前）に呼ばれる通知
export interface WorkspaceSkillInstallOptions {
  signal?: AbortSignal;
  beforePublish?: () => void;
  onCommitted?: (result: WorkspaceSkillMutationResult) => void;
}

// Largest raw ZIP that fits in the 10 MiB JSON body:
// 3 * floor((10 * 1024 * 1024 - 330) / 4).
// 10 MiB の JSON リクエストボディに収まる最大の生 ZIP サイズ:
// 3 * floor((10 * 1024 * 1024 - 330) / 4)。
// 【補足】base64 は 3 バイトを 4 文字に変換するので 3/4 を掛けている。330 は JSON の
// 他のフィールド分の余裕。以下の定数群は ZIP 爆弾（zip bomb）や巨大パッケージ対策の上限値。
// MAX_FILE_BYTES 等は従来経路（GitHub/フォルダ/base64 ZIP）、MAX_SKILL_ARCHIVE_* は
// prepared-zip（アーカイブアップロード経路）向け。
export const MAX_ZIP_ARCHIVE_BYTES = 7_864_071;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
export const MAX_FILES = 2000;
export const MAX_SKILL_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const MAX_SKILL_ARCHIVE_EXPANDED_BYTES = 200 * 1024 * 1024;
export const MAX_SKILL_ARCHIVE_ENTRIES = 4096;
export const MAX_SKILL_ARCHIVE_MANIFEST_BYTES = 32 * 1024 * 1024;
const LEGACY_ZIP_LIMITS = {
  fileBytes: MAX_FILE_BYTES,
  packageBytes: MAX_PACKAGE_BYTES,
  files: MAX_FILES,
};
const FILE_ZIP_LIMITS = {
  fileBytes: MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
  packageBytes: MAX_SKILL_ARCHIVE_EXPANDED_BYTES,
  files: MAX_SKILL_ARCHIVE_ENTRIES,
};
const MAX_PATH_LENGTH = 512;
const MAX_PATH_DEPTH = 16;
// GitHub returns at most 1000 entries per Contents API listing and silently
// truncates larger directories, so a page-sized listing is re-read via git.
// GitHub の Contents API は 1 回の一覧で最大 1000 件しか返さず、それより大きい
// ディレクトリは黙って切り詰める。そのため 1 ページ分ちょうどの一覧は git で読み直す。
const GITHUB_CONTENTS_PAGE_LIMIT = 1000;
const PACKAGE_TOO_MANY = 'Skill package has too many files (max 2000)';
const ZIP_TOO_MANY = 'Skill ZIP contains too many files (max 2000)';
export const MAX_WORKSPACE_SKILL_NAME_LENGTH = 256;
// 【補足】コールバック形式の execFile を Promise 版に変換したもの（await できるようにする）。
const execFileAsync = promisify(execFile);

// Live staging and backup directories owned by in-flight installs. The orphan
// sweep in removeInstallArtifacts must reclaim crashed runs without deleting a
// concurrent install that has not committed yet.
//
// 日本語
// 実行中のインストールが所有しているステージング/バックアップディレクトリ。
// removeInstallArtifacts の孤児（orphan）掃除は、クラッシュした実行の残骸は回収しつつ、
// まだコミットしていない並行インストールのものは削除してはならない。
// 【補足】このプロセス内のインストールはこの Set で、別プロセス（別デーモン）のものは
// ディレクトリ名に埋め込んだ pid の生存確認（artifactOwnerIsLive）で保護する。
const liveInstallArtifacts = new Set<string>();

// 【補足】ステージング/バックアップのディレクトリ名に付ける一意なサフィックス「<pid>-<8 桁の乱数>」。
function artifactToken(): string {
  return `${process.pid}-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
}

// Artifact names embed the owning pid so a second daemon can reclaim a crashed
// run without deleting a live peer's staging directory.
// 成果物の名前には所有者の pid を埋め込んでいるので、2 つ目のデーモンは、生きている
// 相手のステージングディレクトリを消さずに、クラッシュした実行の残骸を回収できる。
// 【補足】`process.kill(pid, 0)` はシグナルを送らずにプロセスの存在だけを確かめる Unix の慣用句。
// ESRCH（該当プロセスなし）なら死んでいると判断し、EPERM 等それ以外のエラーは「生きている」側に倒す。
// 自プロセスの pid は false を返す（自プロセス分は liveInstallArtifacts で管理しているため）。
function artifactOwnerIsLive(suffix: string): boolean {
  const match = /^(\d+)-/.exec(suffix);
  if (!match) return false;
  const pid = Number(match[1]);
  if (pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// 【補足】ステージング中のパッケージの集計（ファイル数・合計バイト数・正規化済み相対パス集合）。
// 上限チェックと重複/衝突パスの検出に使う。
interface PackageState {
  count: number;
  totalBytes: number;
  paths: Set<string>;
}

// 【補足】書き込み予定のファイル。normalized は '/' 区切りの相対パス、target はステージング内の絶対パス。
interface StagedFile {
  normalized: string;
  target: string;
}

// 【補足】スキル管理の業務エラー。code はクライアントに返す機械可読なエラーコード、
// statusCode は HTTP ステータス（既定 400）。ルート層でそのまま HTTP 応答に変換される。
// コンストラクタ引数の `readonly code` は「パラメータプロパティ」で、宣言と代入を同時に行う
// TypeScript 独自の省略記法（Java ならフィールド宣言 + this.code = code に相当）。
export class WorkspaceSkillManagementError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'WorkspaceSkillManagementError';
  }
}

// 【補足】インストール失敗後の巻き戻し（旧スキルの復元）にも失敗した場合のエラー。
// retainedPaths に手動復旧用に残したパス（本番位置・バックアップ・ステージング）を持つ。
export class WorkspaceSkillRecoveryError extends WorkspaceSkillManagementError {
  constructor(
    readonly retainedPaths: string[],
    cause: unknown,
  ) {
    super(
      'skill_install_recovery_required',
      'Skill installation could not restore the previous state; recovery materials were retained',
      500,
    );
    this.cause = cause;
  }
}

// 【補足】戻り値型 `never` は「決して正常に戻らない（必ず例外を投げる）」ことを表す。
// これにより呼び出し後のコードで TypeScript が型の絞り込み（例: 値が undefined でない）を行える。
function skillError(code: string, message: string, statusCode = 400): never {
  throw new WorkspaceSkillManagementError(code, message, statusCode);
}

// 【補足】スキル名の検証。前後空白を除き、英数字と `._-` のみ・256 文字以内・`.`/`..` 以外を許す。
// ディレクトリ名としてそのまま使うため、パストラバーサルを防ぐ目的がある。
export function validateWorkspaceSkillName(name: string): string {
  const normalized = name.trim();
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.length > MAX_WORKSPACE_SKILL_NAME_LENGTH ||
    !/^[A-Za-z0-9._-]+$/.test(normalized)
  ) {
    skillError('invalid_skill_name', 'Invalid skill name');
  }
  return normalized;
}

// 【補足】一時ディレクトリ（`.xxx.installing-...` / `.backup-...`）と紛らわしい名前を拒否する。
// こうした名前を許すと、孤児掃除（removeInstallArtifacts）が本物のスキルを消しかねないため。
function rejectInstallArtifactSkillName(name: string): void {
  if (
    /^\..*\.(backup|installing)-[A-Za-z0-9-]+$/.test(name) ||
    /\.(backup|installing)-\d+-\d+$/.test(name)
  ) {
    skillError(
      'invalid_skill_name',
      'Skill name ends with a reserved install-artifact suffix',
    );
  }
}

// 【補足】base64 文字列の形式だけを安価に検査する（Buffer.from は不正文字を黙って無視するため）。
// decodeBase64 は形式検査 → デコード → サイズ上限（413 Payload Too Large）チェックを行う。
function assertBase64Shape(value: string): void {
  if (!value || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    skillError('invalid_skill_source', 'Invalid base64 skill content');
  }
}

function decodeBase64(value: string): Buffer {
  assertBase64Shape(value);
  const content = Buffer.from(value, 'base64');
  if (content.length > MAX_ZIP_ARCHIVE_BYTES) {
    skillError(
      'skill_package_too_large',
      'Skill ZIP exceeds the allowed archive size',
      413,
    );
  }
  return content;
}

// 【補足】ステージング書き込み時に「サーバー側のディスク/権限の問題」とみなす errno の集合。
// これらは利用者の入力の誤りではないので、400 ではなく 500（skill_staging_failed）に変換する。
const STAGING_DISK_ERRNOS = new Set([
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'EACCES',
  'EPERM',
]);

// Errnos a read cannot produce, so a copyFile failure carrying one of these
// is the destination write.
// 読み取りでは発生しえない errno。copyFile の失敗がこれらを持つなら、原因はコピー先への書き込み。
const COPY_STAGING_ERRNOS = new Set(['ENOSPC', 'EDQUOT', 'EROFS']);

// Node reports both `path` (source) and `dest` (target) for every copyFile
// failure, so a permission error is the staging write only while the source
// is still readable.
// Node は copyFile の失敗時に常に `path`（コピー元）と `dest`（コピー先）の両方を報告するため、
// 権限エラーがステージングへの書き込みによるものと判断できるのは、コピー元がまだ読める場合だけ。
const COPY_AMBIGUOUS_ERRNOS = new Set(['EACCES', 'EPERM']);

// 【補足】ディスク系 errno を持つ通常の Error を、500 の WorkspaceSkillManagementError に変換する。
// 既に業務エラーのもの・世代クローズのもの・対象外の errno は undefined（変換しない）を返す。
function stagingWriteError(
  error: unknown,
): WorkspaceSkillManagementError | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error instanceof WorkspaceSkillManagementError) return undefined;
  if (error.name === 'WorkspaceGenerationClosedError') return undefined;
  const { code } = error as NodeJS.ErrnoException;
  if (!code || !STAGING_DISK_ERRNOS.has(code)) return undefined;
  return new WorkspaceSkillManagementError(
    'skill_staging_failed',
    error.message,
    500,
  );
}

// 【補足】ステージングへの書き込み処理を包み、ディスク系エラーを 500 エラーに変換するジェネリック関数。
async function stageWrite<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    throw stagingWriteError(error) ?? error;
  }
}

// 【補足】フォルダ経由インストールで 1 ファイルをステージングへコピーする。失敗原因が
// 「コピー先（サーバー側）」か「コピー元（利用者の指定したフォルダ）」かを区別し、前者だけを 500 にする。
async function copyIntoStaging(source: string, target: string): Promise<void> {
  try {
    await fs.copyFile(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code) throw error;
    if (COPY_STAGING_ERRNOS.has(code)) {
      throw stagingWriteError(error) ?? error;
    }
    if (COPY_AMBIGUOUS_ERRNOS.has(code)) {
      const sourceReadable = await fs.access(source, fs.constants.R_OK).then(
        () => true,
        () => false,
      );
      if (sourceReadable) throw stagingWriteError(error) ?? error;
    }
    throw error;
  }
}

// 【補足】パッケージ内の相対パスを正規化・検証する。`\` を `/` に統一し、先頭の `./` を除去。
// 空・長すぎる（512 文字超）・絶対パス・深すぎる（16 階層超）・空セグメント/`.`/`..` を含むものは拒否。
// ZIP Slip（`../../etc/passwd` のようなエントリでステージング外へ書き込む攻撃）を防ぐ要の関数。
function normalizeRelativePath(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  if (
    !normalized ||
    normalized.length > MAX_PATH_LENGTH ||
    normalized.startsWith('/') ||
    segments.length > MAX_PATH_DEPTH ||
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    skillError('invalid_skill_package', `Invalid skill file path: ${value}`);
  }
  return segments.join('/');
}

// 【補足】macOS が ZIP/フォルダに混入させるメタデータ（__MACOSX、.DS_Store、._ で始まる AppleDouble）
// か判定する。これらは黙ってスキップする。
function isPlatformMetadataPath(value: string): boolean {
  return value
    .replaceAll('\\', '/')
    .split('/')
    .some(
      (segment) =>
        segment === '__MACOSX' ||
        segment === '.DS_Store' ||
        segment.startsWith('._'),
    );
}

// 【補足】ファイルとディレクトリの衝突を検出する。例: 既に `a` がファイルとして登録済みなのに
// `a/b` を書こうとする、または `a/b` 登録済みで `a` をファイルとして書こうとする場合に true。
function pathIsTakenAsFileOrDirectory(
  normalized: string,
  paths: Set<string>,
): boolean {
  const segments = normalized.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    if (paths.has(segments.slice(0, i).join('/'))) return true;
  }
  return [...paths].some((existing) => existing.startsWith(`${normalized}/`));
}

// 【補足】1 ファイルの書き込みを始める前の検証。メタデータなら undefined（スキップ）、
// 重複・衝突・ファイル数上限超過なら例外、問題なければ書き込み先を返す。
// 集計への加算は書き込み成功後に commitStagedFile で行う（2 段階にしているのは、
// 実際に書けたバイト数で合計を更新するため）。
function beginStagedFile(
  staging: string,
  relativePath: string,
  state: PackageState,
  tooManyMessage: string,
  maxFiles = MAX_FILES,
): StagedFile | undefined {
  if (isPlatformMetadataPath(relativePath)) return undefined;
  const normalized = normalizeRelativePath(relativePath);
  if (state.paths.has(normalized)) {
    skillError(
      'invalid_skill_package',
      `Duplicate skill file path: ${normalized}`,
    );
  }
  if (pathIsTakenAsFileOrDirectory(normalized, state.paths)) {
    skillError(
      'invalid_skill_package',
      `Skill package has conflicting file and directory entries: ${normalized}`,
    );
  }
  if (state.count >= maxFiles) {
    skillError('skill_too_many_files', tooManyMessage);
  }
  return {
    normalized,
    target: path.join(staging, ...normalized.split('/')),
  };
}

function commitStagedFile(
  normalized: string,
  bytes: number,
  state: PackageState,
): void {
  state.paths.add(normalized);
  state.count += 1;
  state.totalBytes += bytes;
}

// 【補足】書き込み先の親ディレクトリを作成する。前後で世代が閉じていないことを確認する。
async function prepareTarget(
  target: string,
  assertGenerationOpen?: () => void,
): Promise<void> {
  assertGenerationOpen?.();
  await stageWrite(() => fs.mkdir(path.dirname(target), { recursive: true }));
  assertGenerationOpen?.();
}

// 【補足】GitHub の HTTP ステータスを利用者向けメッセージ付きのエラーに変換する。
// 404 はそのまま 404、それ以外は上流障害として 502（Bad Gateway）にする。
function githubRequestError(
  code: 'github_api_failed' | 'github_skill_download_failed',
  status: number,
  resource: 'Skill path' | 'Skill file',
): WorkspaceSkillManagementError {
  const message =
    status === 404
      ? `GitHub ${resource} was not found; check the repository URL, branch, and path`
      : status === 401
        ? 'GitHub authentication failed; check GH_TOKEN or GITHUB_TOKEN'
        : status === 403
          ? 'GitHub access was denied; the repository may be private or API rate-limited'
          : status === 429
            ? 'GitHub API rate limit exceeded; try again later or configure GH_TOKEN'
            : `GitHub request failed (HTTP ${status})`;
  return new WorkspaceSkillManagementError(
    code,
    message,
    status === 404 ? 404 : 502,
  );
}

// 【補足】GitHub API 用ヘッダー。トークン（GH_TOKEN/GITHUB_TOKEN 由来）があれば Bearer 認証を付ける。
function githubHeaders(githubToken?: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'qwen-code',
    ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
  };
}

// 【補足】GitHub から 1 ファイルをダウンロードしてステージングに書き込む。
// 1. Content-Length が上限を超えると宣言されていれば本文を読まずに中止（body.cancel()）。
// 2. 本文はストリーム（ReadableStream）でチャンクごとに読み、累計サイズを都度チェックする
//    （Content-Length は偽れる/無い場合があるため、実際のバイト数でも検査する）。
// 3. handle.write は一部しか書けないことがあるので、bytesWritten を見てループで書き切る。
// 4. finally でリーダーの解放とファイルハンドルのクローズを必ず行う。
async function writeGitHubFile(
  url: string,
  staged: StagedFile,
  state: PackageState,
  githubToken: string | undefined,
  assertGenerationOpen?: () => void,
): Promise<void> {
  const response = await fetch(url, { headers: githubHeaders(githubToken) });
  if (!response.ok) {
    throw githubRequestError(
      'github_skill_download_failed',
      response.status,
      'Skill file',
    );
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    skillError('skill_package_too_large', 'Skill file is too large', 413);
  }
  if (
    Number.isFinite(declared) &&
    state.totalBytes + declared > MAX_PACKAGE_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    skillError(
      'skill_package_too_large',
      'Skill package exceeds the allowed size',
      413,
    );
  }
  if (!response.body) {
    await prepareTarget(staged.target, assertGenerationOpen);
    await stageWrite(() => fs.writeFile(staged.target, ''));
    commitStagedFile(staged.normalized, 0, state);
    return;
  }
  // 【補足】`Awaited<ReturnType<typeof fs.open>>` は「fs.open の戻り値（Promise）を await した型」
  // = FileHandle を、型名を import せずに導出する書き方。
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    await prepareTarget(staged.target, assertGenerationOpen);
    handle = await stageWrite(() => fs.open(staged.target, 'w'));
  } catch (error) {
    await response.body.cancel().catch(() => undefined);
    throw error;
  }
  const reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (
        size > MAX_FILE_BYTES ||
        state.totalBytes + size > MAX_PACKAGE_BYTES
      ) {
        await reader.cancel().catch(() => undefined);
        skillError(
          'skill_package_too_large',
          size > MAX_FILE_BYTES
            ? 'Skill file is too large'
            : 'Skill package exceeds the allowed size',
          413,
        );
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const result = await stageWrite(() =>
          handle.write(value.subarray(offset)),
        );
        if (result.bytesWritten <= 0) {
          throw new Error('Failed to write Skill file');
        }
        offset += result.bytesWritten;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    await stageWrite(() => handle.close());
  }
  commitStagedFile(staged.normalized, size, state);
}

// 【補足】GitHub Contents API でディレクトリを再帰的にたどり、各ファイルをダウンロードする。
// - 一覧が 1000 件以上なら切り詰めの恐れがあるため github_api_failed を投げ、
//   呼び出し元（downloadGitHubSkill）に git clone 経路へ切り替えさせる。
// - download_url が https://raw.githubusercontent.com 以外を指していたら拒否する
//   （API 応答を信用しすぎず、任意ホストへのリクエスト（SSRF 的な挙動）を防ぐ）。
async function downloadGitHubDirectory(
  owner: string,
  repo: string,
  ref: string,
  directory: string,
  staging: string,
  state: PackageState,
  githubToken?: string,
  assertGenerationOpen?: () => void,
  relativeRoot = '',
  depth = 0,
): Promise<void> {
  if (depth > MAX_PATH_DEPTH)
    skillError('invalid_skill_package', 'GitHub Skill is nested too deeply');
  const encodedDirectory = directory
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${encodedDirectory ? `/${encodedDirectory}` : ''}?ref=${encodeURIComponent(ref)}`;
  const response = await fetch(apiUrl, { headers: githubHeaders(githubToken) });
  if (!response.ok) {
    throw githubRequestError(
      'github_api_failed',
      response.status,
      'Skill path',
    );
  }
  const items = (await response.json()) as unknown;
  if (!Array.isArray(items))
    skillError('invalid_skill_source', 'GitHub URL must point to SKILL.md');
  if (items.length >= GITHUB_CONTENTS_PAGE_LIMIT) {
    throw new WorkspaceSkillManagementError(
      'github_api_failed',
      'GitHub directory listing reached the API page limit; retrying with git',
      502,
    );
  }
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const itemName = typeof record['name'] === 'string' ? record['name'] : '';
    const itemPath = typeof record['path'] === 'string' ? record['path'] : '';
    const itemType = typeof record['type'] === 'string' ? record['type'] : '';
    const relativePath = relativeRoot
      ? `${relativeRoot}/${itemName}`
      : itemName;
    if (isPlatformMetadataPath(relativePath)) continue;
    if (itemType === 'dir') {
      await downloadGitHubDirectory(
        owner,
        repo,
        ref,
        itemPath,
        staging,
        state,
        githubToken,
        assertGenerationOpen,
        relativePath,
        depth + 1,
      );
    } else if (itemType === 'file') {
      const downloadUrl = record['download_url'];
      if (typeof downloadUrl !== 'string') continue;
      const parsedDownloadUrl = new URL(downloadUrl);
      if (
        parsedDownloadUrl.protocol !== 'https:' ||
        parsedDownloadUrl.hostname !== 'raw.githubusercontent.com'
      ) {
        skillError(
          'github_skill_download_failed',
          'GitHub returned an invalid Skill file URL',
          502,
        );
      }
      const staged = beginStagedFile(
        staging,
        relativePath,
        state,
        PACKAGE_TOO_MANY,
      );
      if (!staged) continue;
      await writeGitHubFile(
        downloadUrl,
        staged,
        state,
        githubToken,
        assertGenerationOpen,
      );
    }
  }
}

// 【補足】API で取得できなかった場合のフォールバック。git の部分クローン
// （--depth 1 --filter=blob:none --sparse）で必要なディレクトリだけを一時ディレクトリへ取得し、
// copyFolder でステージングにコピーする。
// - sanitizeChildEnv() で子プロセスに渡す環境変数から Qwen 内部の秘密情報（QWEN_SERVER_TOKEN 等）を除き、
//   GIT_TERMINAL_PROMPT=0 で認証プロンプトによる待ちを防ぐ。タイムアウトも設定する。
// - ref は resolveGitHubSkill で `-` 始まりを拒否済み（git のオプションとして解釈される引数注入対策）。
// - finally で一時クローンを必ず削除する。
async function downloadGitHubDirectoryWithGit(
  owner: string,
  repo: string,
  ref: string,
  directory: string,
  staging: string,
  state: PackageState,
  assertGenerationOpen?: () => void,
): Promise<void> {
  assertGenerationOpen?.();
  const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-git-'));
  try {
    await execFileAsync(
      'git',
      [
        'clone',
        '--depth',
        '1',
        '--filter=blob:none',
        '--sparse',
        '--branch',
        ref,
        `https://github.com/${owner}/${repo}.git`,
        checkout,
      ],
      {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
        env: { ...sanitizeChildEnv(), GIT_TERMINAL_PROMPT: '0' },
      },
    );
    if (directory) {
      await execFileAsync(
        'git',
        ['-C', checkout, 'sparse-checkout', 'set', '--cone', directory],
        {
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env: { ...sanitizeChildEnv(), GIT_TERMINAL_PROMPT: '0' },
        },
      );
    } else {
      await execFileAsync(
        'git',
        ['-C', checkout, 'sparse-checkout', 'disable'],
        {
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env: { ...sanitizeChildEnv(), GIT_TERMINAL_PROMPT: '0' },
        },
      );
    }
    assertGenerationOpen?.();
    await copyFolder(
      path.join(checkout, directory),
      staging,
      state,
      assertGenerationOpen,
    );
  } catch (error) {
    if (error instanceof WorkspaceSkillManagementError) throw error;
    if (
      error instanceof Error &&
      error.name === 'WorkspaceGenerationClosedError'
    ) {
      throw error;
    }
    throw new WorkspaceSkillManagementError(
      'github_skill_download_failed',
      `Failed to download GitHub Skill: ${error instanceof Error ? error.message : String(error)}`,
      502,
    );
  } finally {
    await fs.rm(checkout, { recursive: true, force: true });
  }
}

// 【補足】GitHub URL の解析結果。'raw' は SKILL.md 単体を直接ダウンロード、
// 'tree' は SKILL.md を含むディレクトリ全体を取得する。
type GitHubSkillPlan =
  | { kind: 'raw'; url: string }
  | {
      kind: 'tree';
      owner: string;
      repo: string;
      ref: string;
      directory: string;
    };

// 【補足】GitHub の SKILL.md の URL を検証・解析する。受け付ける形式:
// - https://raw.githubusercontent.com/.../SKILL.md → 'raw'
// - https://github.com/<owner>/<repo>/blob/<ref>/<dir...>/SKILL.md → 'tree'
//   （例: https://github.com/acme/skills/blob/main/review/SKILL.md なら directory='review'）
// owner/repo/ref/ディレクトリは許可文字・長さ・深さを厳しく検査する。
// installWorkspaceSkill の冒頭でも呼ばれ、ステージング作成前に不正 URL を弾く。
function resolveGitHubSkill(sourceUrl: string): GitHubSkillPlan {
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    skillError('invalid_skill_source', 'Invalid GitHub Skill URL');
  }
  if (url.protocol !== 'https:')
    skillError('invalid_skill_source', 'GitHub URL must use HTTPS');
  if (url.hostname === 'raw.githubusercontent.com') {
    if (!url.pathname.endsWith('/SKILL.md')) {
      skillError('invalid_skill_source', 'GitHub URL must point to SKILL.md');
    }
    return { kind: 'raw', url: url.toString() };
  }
  if (url.hostname !== 'github.com') {
    skillError('invalid_skill_source', 'Only GitHub Skill URLs are supported');
  }
  let segments: string[];
  try {
    segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    skillError('invalid_skill_source', 'Invalid GitHub Skill URL');
  }
  if (
    segments.length < 5 ||
    segments[2] !== 'blob' ||
    segments.at(-1) !== 'SKILL.md'
  ) {
    skillError(
      'invalid_skill_source',
      'GitHub URL must point to a repository SKILL.md file',
    );
  }
  // 【補足】配列の分割代入。3 番目（'blob'）は空欄で読み飛ばし、残りを filePath に集める（残余要素）。
  const [owner, repo, , ref, ...filePath] = segments;
  if (
    !owner ||
    !repo ||
    !ref ||
    ref.startsWith('-') ||
    !/^[A-Za-z0-9._/+-]+$/.test(ref) ||
    !/^[A-Za-z0-9._-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(repo)
  ) {
    skillError('invalid_skill_source', 'Invalid GitHub Skill URL');
  }
  const directory = filePath.slice(0, -1).join('/');
  const directorySegments = directory.split('/');
  if (
    directory &&
    (directory.length > MAX_PATH_LENGTH ||
      directory.includes('\\') ||
      directory.startsWith('/') ||
      directorySegments.length > MAX_PATH_DEPTH ||
      directorySegments.some(
        (segment) => !segment || segment === '.' || segment === '..',
      ))
  ) {
    skillError('invalid_skill_source', 'Invalid GitHub Skill URL path');
  }
  return { kind: 'tree', owner, repo, ref, directory };
}

// 【補足】GitHub からのスキル取得の入口。'raw' なら SKILL.md 1 ファイルだけ取得。
// 'tree' なら Contents API で取得し、API 失敗（404 以外の github_api_failed: レート制限・
// 1000 件上限など）のときはステージングと集計をリセットしてから git clone 経路で取り直す。
async function downloadGitHubSkill(
  sourceUrl: string,
  staging: string,
  state: PackageState,
  githubToken?: string,
  assertGenerationOpen?: () => void,
): Promise<void> {
  const plan = resolveGitHubSkill(sourceUrl);
  if (plan.kind === 'raw') {
    const staged = beginStagedFile(
      staging,
      'SKILL.md',
      state,
      PACKAGE_TOO_MANY,
    );
    if (!staged) {
      skillError(
        'invalid_skill_package',
        'Skill package has an invalid file count',
      );
    }
    await writeGitHubFile(
      plan.url,
      staged,
      state,
      githubToken,
      assertGenerationOpen,
    );
    return;
  }
  try {
    await downloadGitHubDirectory(
      plan.owner,
      plan.repo,
      plan.ref,
      plan.directory,
      staging,
      state,
      githubToken,
      assertGenerationOpen,
    );
  } catch (error) {
    if (
      !(error instanceof WorkspaceSkillManagementError) ||
      error.code !== 'github_api_failed' ||
      error.statusCode === 404
    ) {
      throw error;
    }
    for (const entry of await fs.readdir(staging)) {
      assertGenerationOpen?.();
      await fs.rm(path.join(staging, entry), { recursive: true, force: true });
    }
    state.count = 0;
    state.totalBytes = 0;
    state.paths.clear();
    await downloadGitHubDirectoryWithGit(
      plan.owner,
      plan.repo,
      plan.ref,
      plan.directory,
      staging,
      state,
      assertGenerationOpen,
    );
  }
}

// 【補足】yauzl（ZIP 読み取りライブラリ）のコールバック API を Promise に包む。
// 文字列ならファイルパス（prepared-zip）、Buffer ならメモリ上の ZIP（base64 デコード済み）として開く。
// lazyEntries: true は「readEntry() を呼ぶまで次のエントリを読まない」モードで、
// 1 エントリずつ順番に処理（バックプレッシャー制御）するために使う。
function openZip(content: Buffer | string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    const callback = (error: Error | null, zipFile: ZipFile) => {
      if (error) reject(error);
      else resolve(zipFile);
    };
    if (typeof content === 'string') {
      openZipFile(content, { lazyEntries: true }, callback);
    } else {
      fromBuffer(content, { lazyEntries: true }, callback);
    }
  });
}

function openZipStream(zipFile: ZipFile, entry: Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error) reject(error);
      else resolve(stream);
    });
  });
}

// 【補足】ZIP の 1 エントリを展開してファイルに書き込み、実際に書いたバイト数を返す。
// ZIP ヘッダーの uncompressedSize は偽装できるため、Transform ストリーム（guard）で
// 実際に流れたバイト数を数え、ファイル単体/パッケージ全体の上限を超えた時点でエラーにする
// （ZIP 爆弾対策）。exclusive=true のときは 'wx' フラグで既存ファイルの上書きを禁止する。
async function writeZipEntry(
  zipFile: ZipFile,
  entry: Entry,
  target: string,
  totalBytes: number,
  limits: typeof LEGACY_ZIP_LIMITS,
  signal?: AbortSignal,
  exclusive = false,
): Promise<number> {
  const stream = await openZipStream(zipFile, entry);
  // An owned bridge keeps cancellation independent of yauzl's stream teardown.
  // 自前の中継ストリーム（PassThrough）を挟むことで、中断（キャンセル）処理を
  // yauzl 側のストリーム破棄処理から独立させる。
  const source = new PassThrough();
  stream.on('error', (error) => source.destroy(error));
  stream.pipe(source);
  let size = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > limits.fileBytes) {
        callback(
          new WorkspaceSkillManagementError(
            'skill_package_too_large',
            `Skill ZIP entry is too large: ${entry.fileName}`,
            413,
          ),
        );
        return;
      }
      if (totalBytes + size > limits.packageBytes) {
        callback(
          new WorkspaceSkillManagementError(
            'skill_package_too_large',
            'Skill ZIP expands beyond the allowed size',
            413,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await stageWrite(() =>
      pipeline(
        source,
        guard,
        createWriteStream(target, { flags: exclusive ? 'wx' : 'w' }),
        { signal },
      ),
    );
  } finally {
    stream.destroy();
    source.destroy();
  }
  return size;
}

// 【補足】ZIP 全体をステージングに展開する。yauzl のイベント（'entry' / 'end' / 'error'）を
// Promise に変換し、1 エントリずつ「書き込み完了 → readEntry() で次へ」と直列に処理する。
// prepared-zip（nativeArchive）の場合は追加の検査を行う:
// - エントリ数上限（4096）、Unix のファイル種別（mode の上位ビット）が通常ファイル/ディレクトリ以外
//   （シンボリックリンク・デバイス等）なら拒否、ディレクトリエントリも含めたパス衝突検出。
// 共通の検査: シンボリックリンク（0xa000）・暗号化エントリの拒否、宣言サイズの上限チェック。
// finish() は一度だけ実行され、書き込み中のエントリがあればその完了を待ってから resolve/reject する。
async function filesFromZip(
  content: Buffer | string,
  staging: string,
  state: PackageState,
  assertGenerationOpen?: () => void,
  signal?: AbortSignal,
): Promise<void> {
  const nativeArchive = typeof content === 'string';
  const limits = nativeArchive ? FILE_ZIP_LIMITS : LEGACY_ZIP_LIMITS;
  signal?.throwIfAborted();
  const zipFile = await openZip(content);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let writing: Promise<void> | undefined;
    let entries = 0;
    const paths = new Map<string, boolean>();
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      zipFile.close();
      // Closing the reader must not release the lock while a file write is live.
      // ファイル書き込みが進行中の間は、リーダーを閉じたからといってロックを解放してはならない。
      // 【補足】ここでの「ロック」は呼び出し元が保持するインストール処理の排他【推測】。
      // 書き込み中の Promise（writing）が終わるまで resolve/reject を遅らせ、
      // 呼び出し元がステージングを削除している最中にまだ書き込みが走る事態を防ぐ。
      void (writing ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => {
          if (error) reject(error);
          else resolve();
        });
    };
    const onAbort = () => finish(signal?.reason);
    const writeEntry = async (entry: Entry) => {
      signal?.throwIfAborted();
      assertGenerationOpen?.();
      // 【補足】Unix で作られた ZIP は externalFileAttributes の上位 16 ビットに st_mode を持つ。
      // fileType: 0x8000=通常ファイル、0x4000=ディレクトリ、0xa000=シンボリックリンク、0=情報なし。
      // `>>>` は符号なし右シフト（Java と同じ）。
      const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
      const fileType = mode & 0xf000;
      if (nativeArchive) {
        entries += 1;
        if (entries > MAX_SKILL_ARCHIVE_ENTRIES) {
          skillError(
            'skill_too_many_files',
            'Skill ZIP contains too many entries (max 4096)',
          );
        }
        const directory = entry.fileName.endsWith('/') || fileType === 0x4000;
        const normalized = normalizeRelativePath(
          entry.fileName.replace(/\/+$/, ''),
        );
        if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
          skillError(
            'invalid_skill_package',
            'Skill ZIP contains a link or special file',
          );
        }
        if (
          paths.has(normalized) ||
          [...paths].some(
            ([existing, isDirectory]) =>
              (!isDirectory && normalized.startsWith(`${existing}/`)) ||
              (!directory && existing.startsWith(`${normalized}/`)),
          )
        ) {
          skillError(
            'invalid_skill_package',
            `Skill ZIP has conflicting paths: ${normalized}`,
          );
        }
        paths.set(normalized, directory);
      }
      if (fileType === 0xa000) {
        throw new Error('Skill ZIP contains a symbolic link');
      }
      if (entry.generalPurposeBitFlag & 1) {
        throw new Error('Encrypted Skill ZIP entries are not supported');
      }
      if (entry.fileName.endsWith('/') || fileType === 0x4000) return;
      const staged = beginStagedFile(
        staging,
        entry.fileName,
        state,
        ZIP_TOO_MANY,
        limits.files,
      );
      if (!staged) return;
      if (entry.uncompressedSize > limits.fileBytes) {
        skillError(
          'skill_package_too_large',
          'Skill ZIP entry exceeds the allowed size',
          413,
        );
      }
      if (state.totalBytes + entry.uncompressedSize > limits.packageBytes) {
        skillError(
          'skill_package_too_large',
          'Skill ZIP expands beyond the allowed size',
          413,
        );
      }
      await prepareTarget(staged.target, assertGenerationOpen);
      const written = await writeZipEntry(
        zipFile,
        entry,
        staged.target,
        state.totalBytes,
        limits,
        signal,
        nativeArchive,
      );
      commitStagedFile(staged.normalized, written, state);
    };
    zipFile.on('error', finish);
    zipFile.on('entry', (entry: Entry) => {
      if (settled) return;
      writing = writeEntry(entry);
      void writing.then(() => {
        if (!settled) zipFile.readEntry();
      }, finish);
    });
    zipFile.on('end', () => finish());
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    zipFile.readEntry();
  });
}

// 【補足】フォルダ経由インストールの入力パスを検証し、実パス（realpath）を返す。
// 絶対パスであること・それ自体がシンボリックリンクでないこと・ディレクトリであることを要求する。
async function validatedFolderRoot(folderPath: string): Promise<string> {
  if (!path.isAbsolute(folderPath)) {
    skillError('invalid_skill_folder', 'Skill folder path must be absolute');
  }
  if ((await fs.lstat(folderPath)).isSymbolicLink()) {
    skillError(
      'invalid_skill_folder',
      'Skill folder path must not be a symbolic link',
    );
  }
  const root = await fs.realpath(folderPath);
  if (!(await fs.stat(root)).isDirectory()) {
    skillError(
      'invalid_skill_folder',
      'Skill folder path must point to a directory',
    );
  }
  return root;
}

// 【補足】ローカルフォルダを再帰的にステージングへコピーする（git フォールバックでも使用）。
// - 最上位の .git は除外。ステージング自身がフォルダ内にある場合はそれも除外（自己コピー防止）。
// - シンボリックリンクや特殊ファイル（FIFO 等）を含むと拒否（フォルダ外のファイル流出防止）。
// - サイズ上限を事前（lstat）にチェックし、コピー後のサイズが変わっていたら
//   「読み取り中に変更された」として拒否する（TOCTOU: 検査と使用の間の競合への対策）。
async function copyFolder(
  folderPath: string,
  staging: string,
  state: PackageState,
  assertGenerationOpen?: () => void,
): Promise<void> {
  const root = await validatedFolderRoot(folderPath);
  const stagingReal = await fs.realpath(staging);
  const visit = async (directory: string, relativeRoot = '', depth = 0) => {
    if (depth > MAX_PATH_DEPTH)
      skillError('invalid_skill_package', 'Skill folder is nested too deeply');
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (depth === 0 && entry.name === '.git') continue;
      const absolutePath = path.join(directory, entry.name);
      if (path.resolve(absolutePath) === stagingReal) continue;
      const relativePath = relativeRoot
        ? `${relativeRoot}/${entry.name}`
        : entry.name;
      if (entry.isSymbolicLink()) {
        skillError(
          'unsafe_skill_path',
          'Skill folder contains a symbolic link',
        );
      }
      if (entry.isDirectory()) {
        if (isPlatformMetadataPath(relativePath)) continue;
        await visit(absolutePath, relativePath, depth + 1);
        continue;
      }
      if (!entry.isFile())
        skillError('unsafe_skill_path', 'Skill folder contains a special file');
      if (isPlatformMetadataPath(relativePath)) continue;
      const staged = beginStagedFile(
        staging,
        relativePath,
        state,
        PACKAGE_TOO_MANY,
      );
      if (!staged) continue;
      const stats = await fs.lstat(absolutePath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        skillError('unsafe_skill_path', 'Skill folder contains an unsafe file');
      }
      if (stats.size > MAX_FILE_BYTES) {
        skillError(
          'skill_package_too_large',
          `Skill file is too large: ${staged.normalized}`,
          413,
        );
      }
      if (state.totalBytes + stats.size > MAX_PACKAGE_BYTES) {
        skillError(
          'skill_package_too_large',
          'Skill package exceeds the allowed size',
          413,
        );
      }
      await prepareTarget(staged.target, assertGenerationOpen);
      await copyIntoStaging(absolutePath, staged.target);
      const copied = await fs.lstat(staged.target);
      if (copied.size !== stats.size) {
        skillError(
          'invalid_skill_package',
          `Skill file changed while reading: ${staged.normalized}`,
        );
      }
      commitStagedFile(staged.normalized, copied.size, state);
    }
  };
  await visit(root);
}

// 【補足】集計上のファイルがすべてステージングに通常ファイルとして存在するか確認する。
// 展開中に外部からステージングが改ざんされていないことの最終確認。
async function assertStagedFilesPresent(
  staging: string,
  state: PackageState,
): Promise<void> {
  for (const filePath of state.paths) {
    const stats = await fs
      .lstat(path.join(staging, ...filePath.split('/')))
      .catch(() => undefined);
    if (!stats?.isFile()) {
      skillError(
        'skill_staging_failed',
        'Skill staging directory was modified during install',
        500,
      );
    }
  }
}

// 【補足】ステージングの仕上げ。ルート直下に SKILL.md があればそのまま完了。
// 無い場合、全ファイルが単一のトップディレクトリ配下（例: ZIP が `my-skill/SKILL.md` 形式）なら
// その 1 階層を剥がしてルートに持ち上げる:
// 1. トップディレクトリを衝突しない一時名（.qwen-skill-strip[-x...]）に rename
// 2. その子要素をステージング直下へ 1 つずつ rename
// 3. 空になった一時ディレクトリを削除し、集計のパスも付け替える
// それでもルートに SKILL.md が無ければ skill_manifest_missing。
async function finalizeStagedPackage(
  staging: string,
  state: PackageState,
  assertGenerationOpen?: () => void,
): Promise<void> {
  if (state.paths.size === 0) {
    skillError(
      'invalid_skill_package',
      'Skill package has an invalid file count',
    );
  }
  await assertStagedFilesPresent(staging, state);
  if (state.paths.has('SKILL.md')) return;
  const roots = new Set(
    [...state.paths].map((filePath) => filePath.split('/')[0]),
  );
  if (roots.size !== 1) {
    skillError(
      'skill_manifest_missing',
      'Skill package must contain a root SKILL.md',
    );
  }
  const [root] = roots;
  if (!root) {
    skillError(
      'skill_manifest_missing',
      'Skill package must contain a root SKILL.md',
    );
  }
  const rootPath = path.join(staging, root);
  const rootStats = await fs.lstat(rootPath);
  if (!rootStats.isDirectory()) {
    skillError(
      'skill_manifest_missing',
      'Skill package must contain a root SKILL.md',
    );
  }
  const stripped = new Set<string>();
  for (const filePath of state.paths) {
    stripped.add(normalizeRelativePath(filePath.slice(root.length + 1)));
  }
  const children = await fs.readdir(rootPath);
  let holdingName = '.qwen-skill-strip';
  while (children.includes(holdingName)) holdingName = `${holdingName}-x`;
  const holding = path.join(staging, holdingName);
  assertGenerationOpen?.();
  await fs.rename(rootPath, holding);
  for (const child of children) {
    assertGenerationOpen?.();
    await fs.rename(path.join(holding, child), path.join(staging, child));
  }
  await fs.rmdir(holding);
  state.paths.clear();
  for (const filePath of stripped) state.paths.add(filePath);
  if (!state.paths.has('SKILL.md')) {
    skillError(
      'skill_manifest_missing',
      'Skill package must contain a root SKILL.md',
    );
  }
}

// 【補足】インストール元の種類に応じてステージングへ展開し、finalizeStagedPackage で仕上げる。
// 予期しない例外はインストール元ごとのエラーコード（github は 502、それ以外は 400）に包み直す。
// 中断（abort）されていた場合は signal.throwIfAborted() で中断理由をそのまま投げる。
async function stageSkillSource(
  source: WorkspaceSkillInstallSource,
  staging: string,
  githubToken: string | undefined,
  assertGenerationOpen?: () => void,
  signal?: AbortSignal,
): Promise<void> {
  const state: PackageState = { count: 0, totalBytes: 0, paths: new Set() };
  try {
    if (source.type === 'github') {
      await downloadGitHubSkill(
        source.url,
        staging,
        state,
        githubToken,
        assertGenerationOpen,
      );
    } else if (source.type === 'folder') {
      await copyFolder(source.path, staging, state, assertGenerationOpen);
    } else {
      await filesFromZip(
        source.type === 'prepared-zip'
          ? source.path
          : decodeBase64(source.contentBase64),
        staging,
        state,
        assertGenerationOpen,
        signal,
      );
    }
    await finalizeStagedPackage(staging, state, assertGenerationOpen);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof WorkspaceSkillManagementError) throw error;
    if (
      error instanceof Error &&
      error.name === 'WorkspaceGenerationClosedError'
    ) {
      throw error;
    }
    const code =
      source.type === 'github'
        ? 'github_skill_download_failed'
        : source.type === 'folder'
          ? 'invalid_skill_folder'
          : 'invalid_skill_package';
    throw new WorkspaceSkillManagementError(
      code,
      error instanceof Error ? error.message : String(error),
      source.type === 'github' ? 502 : 400,
    );
  }
}

// 【補足】スコープからスキルの親ディレクトリを決める（workspace: <ws>/.qwen/skills、global: ~/.qwen/skills）。
export function workspaceSkillBaseDir(
  workspace: string,
  scope: WorkspaceSkillScope,
): string {
  return scope === 'workspace'
    ? path.join(workspace, '.qwen', 'skills')
    : path.join(Storage.getGlobalQwenDir(), 'skills');
}

// 【補足】過去にクラッシュしたインストールの残骸（ステージングディレクトリ）を掃除する。
// 対象: baseDir 内の `.<skill>.installing-*` と、その親ディレクトリ内の
// `.skills-<skill>.installing-*`。ただし、このプロセスで実行中のもの（liveInstallArtifacts）と、
// 名前の pid がまだ生きている別プロセスのものは削除しない。
// 【補足】バックアップ（`.skills-<skill>.backup-*`）は掃除対象のプレフィックスに含まれていない
// （クラッシュ時に旧スキルを手動復旧できるよう残す意図か【推測】）。
async function removeInstallArtifacts(
  baseDir: string,
  skillName: string,
  assertGenerationOpen?: () => void,
): Promise<void> {
  const workDir = path.dirname(baseDir);
  const workPrefix = `.${path.basename(baseDir)}-${skillName}`;
  const locations = [
    {
      directory: baseDir,
      prefixes: [`.${skillName}.installing-`],
    },
    {
      directory: workDir,
      prefixes: [`${workPrefix}.installing-`],
    },
  ];
  for (const { directory, prefixes } of locations) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => {
          if (liveInstallArtifacts.has(path.join(directory, entry.name))) {
            return false;
          }
          return prefixes.some((prefix) => {
            if (!entry.name.startsWith(prefix)) return false;
            const suffix = entry.name.slice(prefix.length);
            return (
              /^[A-Za-z0-9-]+$/.test(suffix) && !artifactOwnerIsLive(suffix)
            );
          });
        })
        .map(async (entry) => {
          assertGenerationOpen?.();
          await fs.rm(path.join(directory, entry.name), {
            recursive: true,
            force: true,
          });
        }),
    );
  }
}

// 【補足】ディレクトリを（mkdir -p のように）作成するが、既存の祖先にシンボリックリンクや
// ディレクトリ以外があれば拒否する。存在する最も近い祖先まで遡り、欠けている階層を上から順に作る。
// シンボリックリンク経由でスキルが想定外の場所に書き込まれるのを防ぐため。
async function ensureDirectoryWithoutSymlinks(
  directory: string,
  assertGenerationOpen?: () => void,
): Promise<void> {
  const missing: string[] = [];
  let current = directory;
  while (true) {
    try {
      const stats = await fs.lstat(current);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        skillError('unsafe_skill_path', `Unsafe Skill directory: ${current}`);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      missing.push(current);
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
  for (const entry of missing.reverse()) {
    assertGenerationOpen?.();
    await fs.mkdir(entry);
  }
}

/**
 * 【補足】スキルをインストール（既存なら置き換え）する公開関数。
 * @param githubToken GitHub API/ダウンロード用トークン（任意）
 * @param assertGenerationOpen ワークスペース世代が閉じていたら例外を投げる関数（任意）
 * 手順:
 * 1. 中断・世代・スキル名・インストール元の形式を、ディスクに触れる前に検証する。
 * 2. 親ディレクトリをシンボリックリンクなしで確保し、過去の残骸を掃除する。
 *    既存のインストール先がシンボリックリンクやファイルなら拒否する。
 * 3. 親ディレクトリの 1 つ上に、パーミッション 0o700 のステージングディレクトリを作る。
 * 4. stageSkillSource で展開し、SKILL.md を解析してスキル名の一致を確認する
 *    （prepared-zip では SKILL.md 自体のサイズ上限 32MiB も確認）。
 * 5. beforePublish を呼び、既存スキルをバックアップへ rename、ステージングを本番位置へ rename。
 * 6. 失敗時は本番位置/ステージングを削除し、バックアップを元に戻す。戻せなければ
 *    WorkspaceSkillRecoveryError（AggregateError で元のエラーと復旧エラーをまとめる）。
 * 7. 成功時は onCommitted を呼び、バックアップを削除して結果を返す。
 * 同一ファイルシステム内の rename は原子的なので、利用者から見て中途半端な状態が見えにくい。
 */
export async function installWorkspaceSkill(
  workspace: string,
  request: WorkspaceSkillInstallRequest,
  githubToken?: string,
  assertGenerationOpen?: () => void,
  options: WorkspaceSkillInstallOptions = {},
): Promise<WorkspaceSkillMutationResult> {
  options.signal?.throwIfAborted();
  assertGenerationOpen?.();
  const skillName = validateWorkspaceSkillName(request.name);
  rejectInstallArtifactSkillName(skillName);
  if (
    request.source.type === 'folder' &&
    !path.isAbsolute(request.source.path)
  ) {
    skillError('invalid_skill_folder', 'Skill folder path must be absolute');
  }
  if (request.source.type === 'github') resolveGitHubSkill(request.source.url);
  if (request.source.type === 'zip') {
    assertBase64Shape(request.source.contentBase64);
  }
  const baseDir = workspaceSkillBaseDir(workspace, request.scope);
  assertGenerationOpen?.();
  await ensureDirectoryWithoutSymlinks(baseDir, assertGenerationOpen);
  assertGenerationOpen?.();
  await removeInstallArtifacts(baseDir, skillName, assertGenerationOpen);
  const destination = path.join(baseDir, skillName);
  const existing = await fs.lstat(destination).catch(() => undefined);
  if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
    skillError('unsafe_skill_path', 'Refusing to replace an unsafe Skill path');
  }
  const workDir = path.dirname(baseDir);
  const workPrefix = `.${path.basename(baseDir)}-${skillName}`;
  assertGenerationOpen?.();
  const staging = path.join(
    workDir,
    `${workPrefix}.installing-${artifactToken()}`,
  );
  liveInstallArtifacts.add(staging);
  try {
    await fs.mkdir(staging, { mode: 0o700 });
  } catch (error) {
    liveInstallArtifacts.delete(staging);
    throw error;
  }
  const backup = path.join(workDir, `${workPrefix}.backup-${artifactToken()}`);
  let movedExisting = false;
  let committedStaging = false;
  try {
    await stageSkillSource(
      request.source,
      staging,
      githubToken,
      assertGenerationOpen,
      options.signal,
    );
    const skillFile = path.join(staging, 'SKILL.md');
    options.signal?.throwIfAborted();
    if (
      request.source.type === 'prepared-zip' &&
      (await fs.stat(skillFile)).size > MAX_SKILL_ARCHIVE_MANIFEST_BYTES
    ) {
      skillError(
        'skill_package_too_large',
        'Root SKILL.md exceeds 32 MiB',
        413,
      );
    }
    // 【補足】parseSkillContent は Config を使わないため、空オブジェクトを `as Config` で渡して
    // SKILL.md のフロントマター（name 等）だけを解析している。
    let parsed: ReturnType<SkillManager['parseSkillContent']>;
    try {
      parsed = new SkillManager({} as Config).parseSkillContent(
        await fs.readFile(skillFile, 'utf8'),
        skillFile,
        request.scope === 'workspace' ? 'project' : 'user',
      );
    } catch (error) {
      throw new WorkspaceSkillManagementError(
        'invalid_skill_manifest',
        error instanceof Error ? error.message : String(error),
      );
    }
    if (parsed.name !== skillName) {
      skillError(
        'skill_name_mismatch',
        `Skill name "${parsed.name}" does not match requested name "${skillName}"`,
      );
    }
    options.signal?.throwIfAborted();
    assertGenerationOpen?.();
    options.beforePublish?.();
    if (existing) {
      assertGenerationOpen?.();
      liveInstallArtifacts.add(backup);
      await fs.rename(destination, backup);
      movedExisting = true;
    }
    assertGenerationOpen?.();
    await fs.rename(staging, destination);
    committedStaging = true;
    assertGenerationOpen?.();
  } catch (error) {
    // 【補足】巻き戻し処理。差し替え済みなら新しい本番ディレクトリを、未完了ならステージングを削除し、
    // 旧スキルを退避していればバックアップから復元する。復元に成功すれば削除失敗は問題にしない。
    let recoveryError: unknown;
    try {
      await fs.rm(committedStaging ? destination : staging, {
        recursive: true,
        force: true,
      });
    } catch (cleanupError) {
      if (committedStaging) recoveryError = cleanupError;
    }
    if (movedExisting) {
      try {
        await fs.rename(backup, destination);
        recoveryError = undefined;
      } catch (restoreError) {
        recoveryError = restoreError;
      }
    }
    if (recoveryError !== undefined) {
      throw new WorkspaceSkillRecoveryError(
        [destination, ...(movedExisting ? [backup] : []), staging],
        new AggregateError([error, recoveryError]),
      );
    }
    throw error;
  } finally {
    liveInstallArtifacts.delete(staging);
    liveInstallArtifacts.delete(backup);
  }
  const result = {
    skillName,
    scope: request.scope,
    installedPath: path.join(destination, 'SKILL.md'),
  };
  options.onCommitted?.(result);
  if (movedExisting) {
    await fs
      .rm(backup, { recursive: true, force: true })
      .catch(() => undefined);
  }
  return result;
}

/**
 * 【補足】インストール済みスキルを削除する公開関数。
 * @param installedPath 削除対象の SKILL.md のパス（workspace-service/index.ts の deleteWorkspaceSkill が、
 *   デーモン側で列挙したスキル一覧から取り出して渡す値。クライアントが直接指定するものではない）
 * 安全のため次をすべて満たす場合のみ削除する:
 * - installedPath が `<skillDir>/SKILL.md` の形で、skillDir の親が SkillManager の
 *   管理ディレクトリ（スコープに応じた project/user のスキルディレクトリ）の 1 つであり、
 *   ディレクトリ名がスキル名と一致する（不一致は 409 skill_not_managed）
 * - skillDir と SKILL.md がシンボリックリンクではなく、実パスでも親ディレクトリ直下にある
 * - SKILL.md のフロントマターの name がスキル名と一致する
 */
export async function deleteWorkspaceSkill(
  workspace: string,
  scope: WorkspaceSkillScope,
  skillNameInput: string,
  installedPath: string,
  assertGenerationOpen?: () => void,
): Promise<WorkspaceSkillMutationResult> {
  assertGenerationOpen?.();
  const skillName = validateWorkspaceSkillName(skillNameInput);
  const skillDir = path.resolve(path.dirname(installedPath));
  const skillFile = path.resolve(installedPath);
  const allowedBaseDirs = new SkillManager({
    getProjectRoot: () => workspace,
  } as Config)
    .getSkillsBaseDirs(scope === 'workspace' ? 'project' : 'user')
    .map((directory) => path.resolve(directory));
  const baseDir = path.dirname(skillDir);
  if (
    skillFile !== path.join(skillDir, 'SKILL.md') ||
    !allowedBaseDirs.includes(baseDir) ||
    path.basename(skillDir) !== skillName
  ) {
    skillError(
      'skill_not_managed',
      'Skill is not managed in the requested scope',
      409,
    );
  }
  const baseRealPath = await fs.realpath(baseDir);
  const skillDirStats = await fs.lstat(skillDir);
  const skillFileStats = await fs.lstat(skillFile);
  if (
    skillDirStats.isSymbolicLink() ||
    !skillDirStats.isDirectory() ||
    skillFileStats.isSymbolicLink() ||
    !skillFileStats.isFile()
  ) {
    skillError('unsafe_skill_path', 'Refusing to delete an unsafe Skill path');
  }
  const skillDirRealPath = await fs.realpath(skillDir);
  if (path.dirname(skillDirRealPath) !== baseRealPath) {
    skillError('unsafe_skill_path', 'Refusing to delete an unsafe Skill path');
  }
  const parsed = new SkillManager({} as Config).parseSkillContent(
    await fs.readFile(skillFile, 'utf8'),
    skillFile,
    scope === 'workspace' ? 'project' : 'user',
  );
  if (parsed.name !== skillName) {
    skillError(
      'skill_name_mismatch',
      'Skill name does not match its installed directory',
    );
  }
  assertGenerationOpen?.();
  await fs.rm(skillDir, { recursive: true, force: true });
  return { skillName, scope, deleted: true };
}
