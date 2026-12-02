/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH 接続先ノード上で Managed Runtime を立ち上げ・観測・退役させる
// 「ブートストラップ」プロトコルの実装。制御プレーンが SSH 経由で `qwen managed-runtime-bootstrap`
// （packages/cli/src/cli.ts）を実行し、stdin に JSON 要求を 1 つ渡し、stdout から JSON 応答を 1 行受け取る。
// 主な操作（executeSshBootstrap() の operation）:
//   - probe: ノードの環境（OS・Node.js・qwen のバージョン）とストレージの身元を調べる。
//            files 指定時はワークスペースファイルの読み取り/アップロードを行う
//   - register-storage: ストレージのルートに所有者専用のマーカーファイルを書き、ホストに結び付ける
//   - ensure: ワーカーの起動意図（intent.json）を記録し、必要ならワーカープロセスを 1 回だけ起動する
//   - observe: 状態ディレクトリ内の証拠ファイルからワーカーの状態（INTENT/STARTING/READY/...）を判定する
//   - stop: ワーカーを退役させ、クリーンな終了の証明（clean.json）を残す
// 状態はすべて所有者専用（0o600/0o700）の JSON ファイルとして永続化し、作成は「一時ファイル → link」で
// 原子的かつ一度きりにすることで、SSH 切断や再試行があっても二重起動や矛盾が起きないようにしている。
// 関連: managed-runtime-ssh-worker.ts（起動されたワーカー側。ここの関数群を import して使う）。

import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getCliVersion } from '../utils/version.js';
import {
  readWorkspaceFiles,
  WorkspaceFileError,
  sessionWorkspaceFileScope,
  workspaceFilePath,
  type SessionWorkspaceFileScope,
} from './managed-workspace-files.js';
import {
  inspectWorkspaceUpload,
  workspaceUploadRequest,
  workspaceUploadResult,
  writeWorkspaceUpload,
  type WorkspaceUploadResult,
} from './managed-workspace-upload.js';
import {
  createManagedContextAttestationResponse,
  isManagedContextReady,
  parseManagedContextBoot,
  type ManagedContextBoot,
  type ManagedContextReady,
} from './managed-context-envelope.js';

// 【補足】MARKER: ストレージのルートに置くマーカーファイル名。MAX_BYTES: 状態ファイル・通常要求の上限。
// MAX_UPLOAD_REQUEST_BYTES: アップロード要求の上限。ID/UUID: 識別子の形式。
// hostId: ホスト識別子のプロセス内キャッシュ（machine-id から HMAC で導出）。
// SSH_RETIRE_PATH: 起動済みワーカーへ退役を依頼する HTTP パス。
const MARKER = '.qwen-managed-storage.json';
const MAX_BYTES = 64 * 1024;
const MAX_UPLOAD_REQUEST_BYTES = 12 * 1024 * 1024;
const ID = /^[a-zA-Z0-9_.:-]{1,512}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let hostId: string | undefined;
export const SSH_RETIRE_PATH = '/internal/managed-runtime/v3/retire';

// 【補足】ストレージ（ワークスペースのルートディレクトリ）の物理的な身元。ホスト ID・デバイス番号・
// inode・作成時刻の組で「同じホストの同じディレクトリ」であることを識別する（パスだけでは
// 削除→再作成やマウント差し替えを検出できないため）。
export interface SshStorageIdentity {
  readonly root: string;
  readonly hostId: string;
  readonly device: string;
  readonly inode: string;
  readonly birthTime: string;
}

// 【補足】ストレージに書くマーカーの内容。身元に加え、テナント・ストレージ ID・登録 ID を結び付ける。
export interface SshStorageMarker extends SshStorageIdentity {
  readonly version: 2;
  readonly tenantId: string;
  readonly storageId: string;
  readonly registrationId: string;
}

// 【補足】ensure で記録する起動意図（intent.json）。どのリソース・バインディングに対して、
// どの boot でどのワーカーエントリーを起動するかを表す。
export interface SshRuntimeRecord {
  readonly version: 1;
  readonly nodeId: string;
  readonly stateDirectory: string;
  readonly resourceId: string;
  readonly bindingId: string;
  readonly bindingGeneration: number;
  readonly boot: ManagedContextBoot;
  readonly identity: SshStorageIdentity;
  readonly marker: SshStorageMarker;
  readonly workerEntry: string;
  readonly expectedQwenVersion: string;
}

// 【補足】ワーカーがクリーンに退役したことの証明（clean.json）。version 2 は拡張機能の
// 実行モード（cgroup によるプロセスツリー単位か、プロセスグループ単位か）を含む。
export interface SshRuntimeCleanProof {
  readonly version: 1 | 2;
  readonly executionMode?: 'linux-cgroup' | 'developer-process-group';
  readonly scope?: 'process_tree' | 'process_group';
  readonly resourceId: string;
  readonly bindingId: string;
  readonly bindingGeneration: number;
  readonly provisionRequestId: string;
  readonly runtimeInstanceId: string;
  readonly runtimeIncarnation: string;
  readonly leaseId: string;
  readonly epoch: number;
  readonly retirementId: string;
  readonly retiredAt: string;
}

// 【補足】ブートストラップのエラー。code は応答 JSON の error.code に、retryable は再試行可否になる。
export class SshBootstrapError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

// 【補足】以下は入力検証ヘルパー。refuse(): 身元衝突エラーを投げる（戻り値型 never ＝ 戻らない）。
// object()/text(): 型と非空・NUL なしを確認。absolute(): 絶対かつ正規化済みのパスのみ許可。
// within(): candidate が root 配下（root 自身を含む）か。exact(): キー集合が完全一致するか。
function refuse(message: string): never {
  throw new SshBootstrapError('ssh_runtime_identity_conflict', message);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return refuse('Runtime bootstrap document is invalid.');
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\0'))
    return refuse('Runtime bootstrap text is invalid.');
  return value;
}

function absolute(value: unknown): string {
  const directory = text(value);
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory)
    return refuse('Runtime path must be absolute and normalized.');
  return directory;
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function exact(
  value: Record<string, unknown>,
  fields: readonly string[],
): void {
  if (
    Object.keys(value).length !== fields.length ||
    fields.some((field) => !(field in value))
  )
    refuse('Runtime bootstrap document has unexpected fields.');
}

// 【補足】所有者専用の JSON ファイルを読む。シンボリックリンクでない通常ファイルで、
// サイズ上限内、グループ/他者の権限ビットなし、所有者が自プロセスの uid であることを確認する。
export async function readSshPrivateJson(file: string): Promise<unknown> {
  const stat = await fs.lstat(file);
  if (
    !stat.isFile() ||
    stat.size > MAX_BYTES ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    refuse('Runtime state file is not owner-private.');
  return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
}

// 【補足】親ディレクトリを fsync し、ファイル作成（ディレクトリエントリー）をディスクに確定させる。
async function syncParentDirectory(file: string): Promise<void> {
  const directory = await fs.open(path.dirname(file), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

// 【補足】一度だけ書ける JSON の書き込み。既に存在する場合は内容が同一なら成功（冪等）、
// 異なれば「以前の操作と矛盾」として拒否する。
export async function writeSshPrivateJson(
  file: string,
  value: unknown,
): Promise<void> {
  if (
    !(await createSshPrivateJson(file, value)) &&
    !isDeepStrictEqual(await readSshPrivateJson(file), value)
  )
    refuse('Runtime state conflicts with an earlier operation.');
}

// 【補足】原子的な排他作成。手順:
//   1. 同じディレクトリに一意な一時ファイルを 'wx'（既存なら失敗）・0o600 で作成し、書き込んで fsync
//   2. fs.link() で本来の名前にハードリンク。既に存在すれば EEXIST になり created=false
//   3. 一時ファイルを削除し、親ディレクトリを fsync
// rename と違い link は既存ファイルを上書きしないので、「最初の 1 回だけ勝つ」が保証される。
// 戻り値: 自分が作成したなら true。
async function createSshPrivateJson(
  file: string,
  value: unknown,
): Promise<boolean> {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomUUID()}.tmp`,
  );
  const handle = await fs.open(temporary, 'wx', 0o600);
  let created = true;
  try {
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.link(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      created = false;
    }
  } finally {
    await fs.unlink(temporary);
  }
  await syncParentDirectory(file);
  return created;
}

// 【補足】所有者専用ディレクトリを（必要なら再帰的に）作成し、正規パス・権限・所有者を検証する。
// mkdir が新規作成した最上位ディレクトリまで、各階層の親を fsync して作成を確定させる。
async function privateDirectory(directory: string): Promise<void> {
  const created = await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    (await fs.realpath(directory)) !== directory ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    refuse('Runtime state directory must be canonical and owner-private.');
  for (let current = directory; ; current = path.dirname(current)) {
    await syncParentDirectory(current);
    if (created === undefined || current === created) break;
  }
}

// 【補足】identityDocument/markerDocument: 外部から受け取ったストレージ身元とマーカーの検証。
// マーカーは身元の全フィールドと一致している必要がある。
function identityDocument(value: unknown): SshStorageIdentity {
  const identity = object(value);
  exact(identity, ['root', 'hostId', 'device', 'inode', 'birthTime']);
  absolute(identity['root']);
  if (
    !/^[0-9a-f]{64}$/.test(text(identity['hostId'])) ||
    !/^\d+$/.test(text(identity['device'])) ||
    !/^\d+$/.test(text(identity['inode'])) ||
    !Number.isFinite(Date.parse(text(identity['birthTime'])))
  )
    refuse('Storage identity is invalid.');
  return identity as unknown as SshStorageIdentity;
}

function markerDocument(
  value: unknown,
  identity: SshStorageIdentity,
): SshStorageMarker {
  const marker = object(value);
  exact(marker, [
    'version',
    'tenantId',
    'storageId',
    'root',
    'hostId',
    'device',
    'inode',
    'birthTime',
    'registrationId',
  ]);
  if (
    marker['version'] !== 2 ||
    !UUID.test(text(marker['registrationId'])) ||
    !ID.test(text(marker['tenantId'])) ||
    !ID.test(text(marker['storageId'])) ||
    Object.entries(identity).some(([key, item]) => marker[key] !== item)
  )
    refuse('Storage marker does not bind the registered identity.');
  return marker as unknown as SshStorageMarker;
}

/**
 * The host's stable machine identity, or undefined when it cannot be read.
 *
 * Returning undefined rather than throwing is what keeps an unreadable source
 * inside this module's own refusal: the caller already refuses an absent
 * identity with `ssh_runtime_identity_conflict`, and the protocol boundary maps
 * anything else to `ssh_runtime_state_unavailable`. A raw ENOENT from here
 * therefore reported the wrong failure — "state is unavailable" for what is
 * actually a host that cannot prove a stable identity, with the real cause
 * buried in a message the caller is told not to trust.
 *
 * Both sources are genuinely absent on real hosts, not just in theory: minimal
 * container images ship no /etc/machine-id at all (systemd writes it at first
 * boot, and a container never boots systemd), and the ephemeral CI pool runs
 * exactly such an image. Eight jobs across four unrelated PRs failed on it —
 * #16975 records the signature. ioreg can fail the same way on macOS: it may be
 * missing, refuse to run, or time out, and a truncated read yields no match.
 *
 * A refusal is the correct outcome in every one of those cases. The identity is
 * what binds a storage marker to one host, so an unreadable source must not be
 * papered over with a substitute — a random or hostname-derived value would let
 * a marker written on one host verify on another.
 *
 * 日本語
 * ホストの安定したマシン識別子。読み取れない場合は undefined を返す。
 *
 * 例外を投げずに undefined を返すのは、読み取れない情報源をこのモジュール自身の拒否処理の内側に
 * 留めるためである: 呼び出し元は識別子が無ければ既に `ssh_runtime_identity_conflict` で拒否し、
 * プロトコル境界はそれ以外のすべてを `ssh_runtime_state_unavailable` に変換する。そのため
 * ここから生の ENOENT が漏れると誤った失敗が報告されていた — 実際には「安定した識別子を証明
 * できないホスト」なのに「状態が利用できない」と報告され、本当の原因は呼び出し元が信用しないよう
 * 言われているメッセージの中に埋もれていた。
 *
 * どちらの情報源も、理論上だけでなく実際のホストで本当に存在しないことがある: 最小構成の
 * コンテナイメージには /etc/machine-id が全く無く（systemd が初回起動時に書くが、コンテナは
 * systemd を起動しない）、使い捨ての CI プールはまさにそのイメージで動いている。無関係な 4 つの PR に
 * またがる 8 つのジョブがこれで失敗した — #16975 にその症状が記録されている。macOS の ioreg も
 * 同様に失敗しうる: 存在しない、実行を拒否する、タイムアウトする、途中で切れた出力では一致しない、など。
 *
 * これらすべての場合で、拒否が正しい結果である。この識別子こそがストレージマーカーを 1 つのホストに
 * 結び付けるものなので、読み取れない情報源を代用品で取り繕ってはならない — 乱数やホスト名由来の値を
 * 使うと、あるホストで書いたマーカーが別のホストで検証を通ってしまう。
 * 【補足】Linux は /etc/machine-id、それ以外（macOS）は ioreg の IOPlatformUUID を使う。
 */
async function readMachineIdentity(): Promise<string | undefined> {
  try {
    if (process.platform === 'linux')
      return (await fs.readFile('/etc/machine-id', 'utf8')).trim();
    return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(
      execFileSync(
        '/usr/sbin/ioreg',
        ['-rd1', '-c', 'IOPlatformExpertDevice'],
        {
          encoding: 'utf8',
          timeout: 5_000,
          maxBuffer: MAX_BYTES,
        },
      ),
    )?.[1];
  } catch {
    return undefined;
  }
}

// 【補足】ストレージルートを調べて身元（SshStorageIdentity）を作る。Linux/macOS のみ対応。
// ルートが正規パスのディレクトリで、作成時刻（birthtime）を持ち、読み書き実行できることを確認する。
// hostId は machine-id を鍵にした HMAC-SHA256 で導出し（生の machine-id を外に出さない）、プロセス内でキャッシュ。
// 作成時刻はナノ秒精度の bigint から ISO 8601 文字列を作り、端数は 3/6/9 桁のうち必要最小限の桁で表す。
// device/inode は BigInt.asUintN(64, ...) で符号なし 64 ビットの 10 進文字列にする。
export async function inspectSshStorage(
  root: string,
): Promise<SshStorageIdentity> {
  if (!['linux', 'darwin'].includes(process.platform))
    throw new SshBootstrapError(
      'ssh_runtime_platform_unsupported',
      'Runtime requires Linux or macOS.',
    );
  if (absolute(root) !== (await fs.realpath(root)))
    refuse('Storage root is not canonical.');
  const stat = await fs.lstat(root, { bigint: true });
  // Birth and modification times can legitimately match for an empty directory.
  // 空のディレクトリでは、作成時刻と更新時刻が一致するのは正当なことである。
  // 【補足】そのため更新時刻との比較はせず、作成時刻が正の値であることだけを要求している。
  if (!stat.isDirectory() || stat.birthtimeNs <= 0n)
    refuse('Storage directory has no independent birth identity.');
  await fs.access(root, constants.R_OK | constants.W_OK | constants.X_OK);
  const machine = hostId ? undefined : await readMachineIdentity();
  if (!hostId) {
    if (!machine || machine.length > 256)
      refuse('Stable host identity is unavailable.');
    hostId = createHmac('sha256', machine)
      .update('Qwen-Code/verified-workspace/v2')
      .digest('hex');
  }
  const seconds = stat.birthtimeNs / 1_000_000_000n;
  const nanos = (stat.birthtimeNs % 1_000_000_000n).toString().padStart(9, '0');
  const fraction =
    nanos === '000000000'
      ? ''
      : `.${nanos.endsWith('000000') ? nanos.slice(0, 3) : nanos.endsWith('000') ? nanos.slice(0, 6) : nanos}`;
  return {
    root,
    hostId,
    device: BigInt.asUintN(64, stat.dev).toString(),
    inode: BigInt.asUintN(64, stat.ino).toString(),
    birthTime: new Date(Number(seconds) * 1000)
      .toISOString()
      .replace(/\.000Z$/, `${fraction}Z`),
  };
}

// 【補足】登録済みの身元（とマーカー）が現在のストレージと一致するか再検証する。
// ファイル操作の前後で呼び、途中でディレクトリが差し替えられていないことを確かめる。
export async function verifySshStorage(
  identity: SshStorageIdentity,
  marker?: SshStorageMarker,
): Promise<void> {
  if (!isDeepStrictEqual(await inspectSshStorage(identity.root), identity))
    refuse('Registered storage identity changed.');
  if (
    marker &&
    !isDeepStrictEqual(
      await readSshPrivateJson(path.join(identity.root, MARKER)),
      marker,
    )
  )
    refuse('Registered storage marker changed.');
}

// 【補足】リソース（1 つのワーカー起動単位）の状態ディレクトリ: <stateDirectory>/resources/<UUID>。
function resourceDirectory(stateDirectory: string, resourceId: string): string {
  if (!UUID.test(resourceId)) refuse('Runtime resource identity is invalid.');
  return path.join(stateDirectory, 'resources', resourceId);
}

// 【補足】intent.json を読み、boot・身元・マーカーの整合性（セッション分離であること、
// マウントルート＝ストレージルート、テナント/ストレージ ID 一致、ディレクトリ位置の一致）を検証する。
export async function readSshRuntimeRecord(
  directory: string,
): Promise<SshRuntimeRecord> {
  const value = object(
    await readSshPrivateJson(path.join(directory, 'intent.json')),
  );
  exact(value, [
    'version',
    'nodeId',
    'stateDirectory',
    'resourceId',
    'bindingId',
    'bindingGeneration',
    'boot',
    'identity',
    'marker',
    'workerEntry',
    'expectedQwenVersion',
  ]);
  const identity = identityDocument(value['identity']);
  const boot = parseManagedContextBoot(value['boot']);
  const marker = markerDocument(value['marker'], identity);
  if (
    value['version'] !== 1 ||
    !ID.test(text(value['nodeId'])) ||
    !ID.test(text(value['bindingId'])) ||
    !Number.isSafeInteger(value['bindingGeneration']) ||
    Number(value['bindingGeneration']) <= 0 ||
    boot.isolationClass !== 'session' ||
    boot.mountRoot !== identity.root ||
    boot.tenantId !== marker.tenantId ||
    boot.storageId !== marker.storageId ||
    resourceDirectory(
      absolute(value['stateDirectory']),
      text(value['resourceId']),
    ) !== directory
  )
    refuse('Runtime intent identity is invalid.');
  absolute(value['workerEntry']);
  text(value['expectedQwenVersion']);
  return value as unknown as SshRuntimeRecord;
}

// 【補足】退役証明を組み立てる。拡張機能（managedExtensions）があれば version 2 として
// 実行モードとスコープを含める（条件付きスプレッド `...(cond ? {...} : {})` でフィールドを足す）。
export function sshCleanProof(
  record: SshRuntimeRecord,
  retirementId: string,
  retiredAt: string,
): SshRuntimeCleanProof {
  return {
    version: record.boot.managedExtensions ? 2 : 1,
    ...(record.boot.managedExtensions
      ? {
          executionMode: record.boot.managedExtensions.mode,
          scope:
            record.boot.managedExtensions.mode === 'linux-cgroup'
              ? ('process_tree' as const)
              : ('process_group' as const),
        }
      : {}),
    resourceId: record.resourceId,
    bindingId: record.bindingId,
    bindingGeneration: record.bindingGeneration,
    provisionRequestId: record.boot.provisionRequestId,
    runtimeInstanceId: record.boot.runtimeInstanceId,
    runtimeIncarnation: record.boot.runtimeIncarnation,
    leaseId: record.boot.leaseId,
    epoch: record.boot.epoch,
    retirementId,
    retiredAt,
  };
}

// 【補足】シグナル 0 を送ってプロセスの生存を確認する（実際には何も送らない）。
// ESRCH（存在しない）なら false、それ以外のエラー（EPERM 等）は判定不能として例外にする。
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw new SshBootstrapError(
      'ssh_runtime_stop_unverified',
      'Original process liveness is unverified.',
    );
  }
}

async function optionalJson(file: string): Promise<unknown | undefined> {
  try {
    return await readSshPrivateJson(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// 【補足】状態ディレクトリ内の証拠ファイルからワーカーの状態を判定する（副作用なし）。
// 使うファイル: launch.claim（起動権の確保）、pid.json、ready.json、launch-failed.json、
// stop.json、clean.json。状態の決まり方:
//   - INTENT:   起動権がまだ取られていない（他の証拠ファイルがあれば矛盾として拒否）。
//               退役用の起動権だけがあり clean.json が未作成の場合も INTENT のまま
//   - RETIRED:  clean.json があり、プロセスが無い/起動しなかった/起動失敗した
//   - BLOCKED:  clean.json があるのに RETIRED の条件を満たさない（プロセスが生きている等）、
//               または clean.json が無いのに PID 不明/プロセス死亡（終了の証明が無い）
//   - FAILED:   起動失敗の記録がある
//   - STARTING: プロセスは生きているが ready.json がまだ無い
//   - READY:    ready.json があり、boot と一致する
// 起動権に retirementId が付いている場合は「起動せずに退役した」ことを表す。
async function observe(
  record: SshRuntimeRecord,
): Promise<Record<string, unknown>> {
  await verifySshStorage(record.identity, record.marker);
  const directory = resourceDirectory(record.stateDirectory, record.resourceId);
  const pidRecord = await optionalJson(path.join(directory, 'pid.json'));
  const pid = pidRecord === undefined ? null : object(pidRecord)['pid'];
  if (pid !== null && (!Number.isSafeInteger(pid) || Number(pid) <= 1))
    refuse('Runtime process record is invalid.');
  const result: Record<string, unknown> = {
    resourceId: record.resourceId,
    state: 'INTENT',
    pid,
    ready: null,
  };
  const claim = await optionalJson(path.join(directory, 'launch.claim'));
  if (claim === undefined) {
    for (const file of [
      'pid.json',
      'ready.json',
      'clean.json',
      'stdout.log',
      'stderr.log',
      'launch-failed.json',
    ]) {
      try {
        await fs.lstat(path.join(directory, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      refuse('Runtime launch claim is missing from an existing resource.');
    }
    return result;
  }
  const claimedRetirement = object(claim)['retirementId'];
  const neverStarted =
    typeof claimedRetirement === 'string' && UUID.test(claimedRetirement);
  if (
    !isDeepStrictEqual(
      claim,
      neverStarted
        ? {
            provisionRequestId: record.boot.provisionRequestId,
            retirementId: claimedRetirement,
          }
        : { provisionRequestId: record.boot.provisionRequestId },
    )
  )
    refuse('Runtime launch claim conflicts.');
  if (neverStarted && pid !== null)
    refuse('A retired launch claim cannot own a worker process.');
  const failed = await optionalJson(path.join(directory, 'launch-failed.json'));
  if (
    failed !== undefined &&
    (!isDeepStrictEqual(failed, {
      provisionRequestId: record.boot.provisionRequestId,
    }) ||
      pid !== null ||
      (await optionalJson(path.join(directory, 'ready.json'))) !== undefined)
  )
    refuse('Runtime failed-launch evidence conflicts.');
  const clean = await optionalJson(path.join(directory, 'clean.json'));
  if (clean !== undefined) {
    const proof = object(clean);
    const retiredAt = text(proof['retiredAt']);
    const stop = object(
      await readSshPrivateJson(path.join(directory, 'stop.json')),
    );
    if (
      !Number.isFinite(Date.parse(retiredAt)) ||
      !isDeepStrictEqual(
        clean,
        sshCleanProof(record, text(stop['retirementId']), retiredAt),
      )
    )
      refuse('Runtime clean proof conflicts.');
    if (
      ((neverStarted || failed !== undefined) &&
        pid === null &&
        (failed !== undefined || claimedRetirement === stop['retirementId'])) ||
      (pid !== null && !alive(Number(pid)))
    )
      return { ...result, state: 'RETIRED', cleanProof: clean };
    return { ...result, state: 'BLOCKED' };
  }
  if (failed !== undefined) return { ...result, state: 'FAILED' };
  if (neverStarted && pid === null) return result;
  if (pid === null || !alive(Number(pid)))
    return { ...result, state: 'BLOCKED' };
  const ready = await optionalJson(path.join(directory, 'ready.json'));
  if (ready === undefined) return { ...result, state: 'STARTING' };
  const value = object(ready);
  if (!isManagedContextReady(value, record.boot))
    refuse('Runtime ready identity conflicts.');
  return { ...result, state: 'READY', ready: value };
}

// 【補足】起動済みワーカーにアテステーション要求を送り、期待どおりの身元を返すか確認する。
// 退役要求を送る前に「そのポートにいるのが本当に元のワーカーか」を確かめるため。
// 要求本文は期待応答から実行時に決まる値（インスタンス ID・リース等）を除いたもの。
async function attest(
  record: SshRuntimeRecord,
  ready: ManagedContextReady,
): Promise<void> {
  const expected = createManagedContextAttestationResponse(record.boot);
  const {
    runtimeInstanceId: _runtime,
    runtimeIncarnation: _incarnation,
    leaseId: _lease,
    epoch: _epoch,
    ...request
  } = expected;
  const response = await fetch(
    `${ready.url}/internal/managed-runtime/v3/attest`,
    {
      method: 'POST',
      headers: sshRuntimeHeaders(record.boot),
      body: JSON.stringify(request),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    },
  );
  if (!response.ok || !isDeepStrictEqual(await response.json(), expected))
    refuse('Original Runtime attestation failed.');
}

// 【補足】ワーカーへのリクエストヘッダー。managed-runtime-attestation-contract.ts の
// authorizeManagedRuntime() が要求する Bearer トークン・no-store・リース ID/エポックを付ける。
export function sshRuntimeHeaders(
  boot: ManagedContextBoot,
): Record<string, string> {
  return {
    Authorization: `Bearer ${boot.token}`,
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
    'X-Qwen-Managed-Lease-Id': boot.leaseId,
    'X-Qwen-Managed-Lease-Epoch': String(boot.epoch),
  };
}

// 【補足】ensure 操作: 起動意図を記録し、launch=true なら 1 回だけワーカーを起動する。手順:
//   1. qwen のバージョンが要求のピンと一致するか確認
//   2. ストレージを検証し、状態ディレクトリとワークスペースが重ならないことを確認
//   3. intent.json を一度きり書き込み（既存なら同一内容であること）、読み戻して検証
//   4. launch=false、または stop.json がある、または INTENT 以外なら観測結果を返すだけ
//   5. launch.claim を排他作成できた場合だけ、stdout/stderr ログを開いてワーカーを detached で起動
//      （環境変数は最小限のホワイトリストのみ引き継ぐ）し、pid.json を記録
//   6. 起動できなければ launch-failed.json を記録
//   7. 最大 100 回 × 50ms、STARTING を抜けるまで観測をポーリングして結果を返す
async function ensure(
  request: Record<string, unknown>,
  nodeId: string,
  stateDirectory: string,
): Promise<Record<string, unknown>> {
  const resourceId = text(request['resourceId']);
  const expectedQwenVersion = text(request['expectedQwenVersion']);
  if (expectedQwenVersion !== (await getCliVersion())) {
    throw new SshBootstrapError(
      'ssh_runtime_version_conflict',
      'Pinned Qwen version does not match this installation.',
    );
  }
  const directory = resourceDirectory(stateDirectory, resourceId);
  const identity = identityDocument(request['identity']);
  const marker = markerDocument(request['marker'], identity);
  if (
    within(identity.root, stateDirectory) ||
    within(stateDirectory, identity.root)
  )
    refuse('Runtime state and Workspace roots must not overlap.');
  await verifySshStorage(identity, marker);
  await privateDirectory(directory);
  const record = {
    version: 1,
    nodeId,
    stateDirectory,
    resourceId,
    bindingId: request['bindingId'],
    bindingGeneration: request['bindingGeneration'],
    boot: request['boot'],
    identity,
    marker,
    workerEntry: absolute(request['workerEntry']),
    expectedQwenVersion,
  };
  await writeSshPrivateJson(path.join(directory, 'intent.json'), record);
  const saved = await readSshRuntimeRecord(directory);
  if (typeof request['launch'] !== 'boolean')
    refuse('Runtime launch phase is required.');
  if (!request['launch']) return observe(saved);
  if ((await optionalJson(path.join(directory, 'stop.json'))) !== undefined)
    return observe(saved);
  const original = await observe(saved);
  if (original['state'] !== 'INTENT') return original;
  if (
    !(await createSshPrivateJson(path.join(directory, 'launch.claim'), {
      provisionRequestId: saved.boot.provisionRequestId,
    }))
  )
    return observe(saved);
  let spawned = false;
  try {
    const output = await fs.open(
      path.join(directory, 'stdout.log'),
      'ax',
      0o600,
    );
    try {
      const errors = await fs.open(
        path.join(directory, 'stderr.log'),
        'ax',
        0o600,
      );
      try {
        const env: NodeJS.ProcessEnv = {};
        for (const key of [
          'PATH',
          'HOME',
          'USER',
          'LOGNAME',
          'SHELL',
          'LANG',
          'LC_ALL',
          'TMPDIR',
          'TMP',
          'TEMP',
          'TZ',
        ]) {
          if (process.env[key] !== undefined) env[key] = process.env[key];
        }
        const child = spawn(
          process.execPath,
          [saved.workerEntry, 'managed-runtime-bootstrap-worker', directory],
          {
            cwd: path.dirname(saved.workerEntry),
            detached: true,
            stdio: ['ignore', output.fd, errors.fd],
            env,
          },
        );
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        spawned = true;
        child.unref();
        await writeSshPrivateJson(path.join(directory, 'pid.json'), {
          pid: child.pid,
        });
      } finally {
        await errors.close();
      }
    } finally {
      await output.close();
    }
  } catch {
    if (!spawned) {
      await writeSshPrivateJson(path.join(directory, 'launch-failed.json'), {
        provisionRequestId: saved.boot.provisionRequestId,
      });
      return observe(saved);
    }
    // The original worker also publishes its PID; never launch a replacement.
    // 元のワーカーも自分で PID を公開する。代わりのワーカーを起動してはならない。
    // 【補足】spawn 成功後の失敗（pid.json 書き込み失敗等）は握りつぶし、二重起動を避ける。
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const observed = await observe(saved);
    if (
      observed['state'] !== 'STARTING' &&
      !(observed['state'] === 'BLOCKED' && observed['pid'] === null)
    )
      return observed;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return observe(saved);
}

// 【補足】ワークスペースへのファイルアップロード（SSH 切断後の再試行に耐える冪等処理）。手順:
//   1. 要求内容を正規化（キーをソート）した JSON の sha256 を requestDigest とする
//   2. <stateDirectory>/workspace-uploads/<uploadId>/claim.json を排他作成し、処理権を取る
//      （本文 bytes が無い状態照会だけの要求なら pid=null で「未開始」を記録）
//   3. 既存の claim と内容が違えば upload_conflict
//   4. receipt.json があればそれを返す（完了済み）
//   5. 自分が処理権を取ったなら書き込み、他プロセスが処理中（生存中）なら pending を返し、
//      処理していたプロセスが死んでいれば書き込み結果を検査して確定させる
//   6. 結果を receipt.json に記録
async function workspaceUpload(
  request: Record<string, unknown>,
  expected: { device: string; inode: string },
  verifyStorage: () => Promise<void>,
  sessionScope?: SessionWorkspaceFileScope,
): Promise<WorkspaceUploadResult> {
  const { metadata, bytes } = workspaceUploadRequest(request['files']);
  const root = absolute(request['root']);
  const cwd =
    sessionScope?.cwdRelative ?? workspaceFilePath(request['cwdRelative']);
  const target = {
    nodeId: request['nodeId'],
    root,
    cwd,
    expected,
    identity: request['identity'] ?? null,
    marker: request['marker'] ?? null,
    ...(sessionScope ? { sessionFileScope: sessionScope } : {}),
    ...metadata,
  };
  const canonical = (value: unknown): unknown =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => [key, canonical(item)]),
        )
      : value;
  const requestDigest = createHash('sha256')
    .update(JSON.stringify(canonical(target)))
    .digest('hex');
  const stateDirectory = absolute(request['stateDirectory']);
  await privateDirectory(stateDirectory);
  const directory = path.join(
    stateDirectory,
    'workspace-uploads',
    metadata.uploadId,
  );
  await privateDirectory(directory);
  const claimPath = path.join(directory, 'claim.json');
  const receiptPath = path.join(directory, 'receipt.json');
  let claim = await optionalJson(claimPath);
  let started = false;
  if (claim === undefined) {
    if ((await optionalJson(receiptPath)) !== undefined)
      refuse('Workspace upload claim is unavailable.');
    const proposed = {
      version: 1,
      target,
      requestDigest,
      pid: bytes === undefined ? null : process.pid,
    };
    started = await createSshPrivateJson(claimPath, proposed);
    claim = started ? proposed : await readSshPrivateJson(claimPath);
  }
  const saved = object(claim);
  exact(saved, ['version', 'target', 'requestDigest', 'pid']);
  if (
    saved['version'] !== 1 ||
    saved['requestDigest'] !== requestDigest ||
    !isDeepStrictEqual(saved['target'], target)
  )
    throw new WorkspaceFileError('ssh_runtime_file_upload_conflict');
  const pid = saved['pid'];
  if (pid !== null && (!Number.isSafeInteger(pid) || Number(pid) <= 1))
    refuse('Workspace upload process identity is invalid.');
  const receipt = await optionalJson(receiptPath);
  if (receipt !== undefined) {
    const result = object(receipt);
    if (
      !['completed', 'failed'].includes(String(result['state'])) ||
      (result['state'] === 'failed' && typeof result['code'] !== 'string') ||
      !isDeepStrictEqual(
        receipt,
        workspaceUploadResult(
          metadata,
          result['state'] as 'completed' | 'failed',
          result['code'] as string | undefined,
        ),
      )
    )
      refuse('Workspace upload receipt is invalid.');
    return receipt as WorkspaceUploadResult;
  }
  let result: WorkspaceUploadResult;
  if (pid === null) {
    result = workspaceUploadResult(
      metadata,
      'failed',
      'ssh_runtime_file_upload_not_started',
    );
  } else if (started && bytes !== undefined) {
    result = await writeWorkspaceUpload(
      root,
      cwd,
      metadata,
      bytes,
      expected,
      verifyStorage,
      sessionScope,
    );
  } else {
    let live = true;
    try {
      live = alive(Number(pid));
    } catch {
      // An unknown process state cannot authorize cleanup or a terminal receipt.
      // プロセスの状態が不明なら、後始末や終端のレシートを確定させる根拠にはならない。
      // 【補足】そのため live=true のまま（pending 扱い）にする。
    }
    if (live) return workspaceUploadResult(metadata, 'pending');
    result = await inspectWorkspaceUpload(
      root,
      cwd,
      metadata,
      expected,
      verifyStorage,
      sessionScope,
    );
  }
  await writeSshPrivateJson(receiptPath, result);
  return result;
}

// 【補足】ブートストラップ要求の振り分け。probe/ensure は Node.js 22 以上を要求する。
// stop 操作の流れ:
//   - INTENT（未起動）なら retirementId 付きの launch.claim を作り「起動せずに退役」させる
//   - RETIRED なら stop.json を書いて終了
//   - FAILED、または起動せずに退役した場合は stop.json と clean.json を書く
//   - STARTING は再試行可能なエラー（起動完了待ち）、READY 以外は検証不能エラー
//   - READY ならワーカーをアテステーションしてから退役 API を呼び、RETIRED になるまでポーリング
export async function executeSshBootstrap(
  value: unknown,
): Promise<Record<string, unknown>> {
  const request = object(value);
  if (request['protocolVersion'] !== 1 || !ID.test(text(request['nodeId'])))
    refuse('Runtime bootstrap protocol is invalid.');
  const nodeId = text(request['nodeId']);
  const stateDirectory = absolute(request['stateDirectory']);
  const operation = text(request['operation']);
  if (operation === 'probe' || operation === 'ensure') {
    if (Number(process.versions.node.split('.')[0]) < 22) {
      throw new SshBootstrapError(
        'ssh_runtime_node_unsupported',
        'Runtime requires Node.js 22 or later.',
      );
    }
  }
  if (operation === 'probe') {
    const root = absolute(request['root']);
    const roots = request['allowedRoots'];
    if (
      !Array.isArray(roots) ||
      roots.length === 0 ||
      !roots.some((candidate) => within(absolute(candidate), root))
    )
      refuse('Directory is outside the configured roots.');
    if (within(root, stateDirectory) || within(stateDirectory, root))
      refuse('Runtime state and Workspace roots must not overlap.');
    if (request['files'] !== undefined) {
      const fileOperation = object(request['files'])['operation'];
      const uploading = ['upload', 'upload-status'].includes(
        String(fileOperation),
      );
      const identity =
        request['identity'] === undefined
          ? undefined
          : identityDocument(request['identity']);
      const marker = identity
        ? markerDocument(request['marker'], identity)
        : undefined;
      if (identity && identity.root !== root) refuse('Storage root conflicts.');
      if (identity && !uploading) await verifySshStorage(identity, marker);
      const expected = identity ?? object(request['localRootIdentity']);
      try {
        if (request['sessionFileScope'] !== undefined && identity)
          refuse('Session file scopes require local storage.');
        const sessionScope = sessionWorkspaceFileScope(
          request['sessionFileScope'],
          request['cwdRelative'],
        );
        const fileIdentity = {
          device: text(expected.device),
          inode: text(expected.inode),
        };
        const files = uploading
          ? await workspaceUpload(
              request,
              fileIdentity,
              async () => {
                if (identity) await verifySshStorage(identity, marker);
              },
              sessionScope,
            )
          : await readWorkspaceFiles(
              root,
              text(request['cwdRelative']),
              request['files'],
              fileIdentity,
              sessionScope,
            );
        if (identity && !uploading) await verifySshStorage(identity, marker);
        return { qwenVersion: await getCliVersion(), files };
      } catch (error) {
        if (error instanceof WorkspaceFileError)
          throw new SshBootstrapError(error.code, error.message);
        throw error;
      }
    }
    const identity = await inspectSshStorage(root);
    if (request['cwdRelative'] !== undefined) {
      const relative = text(request['cwdRelative']);
      const cwd = path.resolve(root, relative);
      if (
        path.isAbsolute(relative) ||
        !within(root, cwd) ||
        cwd !== (await fs.realpath(cwd)) ||
        !(await fs.stat(cwd)).isDirectory()
      )
        refuse('Working directory is unavailable.');
      await fs.access(cwd, constants.R_OK | constants.W_OK | constants.X_OK);
    }
    return {
      platform: process.platform,
      nodeVersion: process.version,
      qwenVersion: await getCliVersion(),
      identity,
      marker: (await optionalJson(path.join(root, MARKER))) ?? null,
    };
  }
  if (operation === 'register-storage') {
    const identity = identityDocument(request['identity']);
    const marker = markerDocument(request['marker'], identity);
    if (
      within(identity.root, stateDirectory) ||
      within(stateDirectory, identity.root)
    )
      refuse('Runtime state and Workspace roots must not overlap.');
    await verifySshStorage(identity);
    await writeSshPrivateJson(path.join(identity.root, MARKER), marker);
    await verifySshStorage(identity, marker);
    return { identity, marker };
  }
  await privateDirectory(stateDirectory);
  if (operation === 'ensure') return ensure(request, nodeId, stateDirectory);
  const directory = resourceDirectory(
    stateDirectory,
    text(request['resourceId']),
  );
  const record = await readSshRuntimeRecord(directory);
  if (record.nodeId !== nodeId || record.stateDirectory !== stateDirectory)
    refuse('Runtime node identity conflicts.');
  let observed = await observe(record);
  if (operation === 'observe') return observed;
  if (operation !== 'stop')
    refuse('Runtime bootstrap operation is unsupported.');
  const retirementId = text(request['retirementId']);
  if (!UUID.test(retirementId))
    refuse('Runtime retirement identity is invalid.');
  if (observed['state'] === 'INTENT') {
    await createSshPrivateJson(path.join(directory, 'launch.claim'), {
      provisionRequestId: record.boot.provisionRequestId,
      retirementId,
    });
    observed = await observe(record);
  }
  const claim = object(
    await readSshPrivateJson(path.join(directory, 'launch.claim')),
  );
  if (
    claim['retirementId'] !== undefined &&
    claim['retirementId'] !== retirementId
  )
    refuse('Runtime retirement identity conflicts.');
  if (observed['state'] === 'RETIRED') {
    await writeSshPrivateJson(path.join(directory, 'stop.json'), {
      retirementId,
    });
    return observed;
  }
  if (
    observed['state'] === 'FAILED' ||
    claim['retirementId'] === retirementId
  ) {
    await writeSshPrivateJson(path.join(directory, 'stop.json'), {
      retirementId,
    });
    await verifySshStorage(record.identity, record.marker);
    await writeSshPrivateJson(
      path.join(directory, 'clean.json'),
      sshCleanProof(record, retirementId, new Date().toISOString()),
    );
    return observe(record);
  }
  if (
    observed['state'] === 'STARTING' ||
    (observed['state'] === 'BLOCKED' && observed['pid'] === null)
  )
    throw new SshBootstrapError(
      'ssh_runtime_retirement_pending',
      'Original Runtime startup has not completed.',
      true,
    );
  if (observed['state'] !== 'READY')
    throw new SshBootstrapError(
      'ssh_runtime_stop_unverified',
      'Original Runtime is not reachable for clean retirement.',
    );
  await writeSshPrivateJson(path.join(directory, 'stop.json'), {
    retirementId,
  });
  const ready = observed['ready'] as ManagedContextReady;
  try {
    await attest(record, ready);
    const response = await fetch(`${ready.url}${SSH_RETIRE_PATH}`, {
      method: 'POST',
      headers: sshRuntimeHeaders(record.boot),
      body: JSON.stringify({
        protocolVersion: 1,
        resourceId: record.resourceId,
        retirementId,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new SshBootstrapError(
        'ssh_runtime_retirement_pending',
        'Original Runtime retirement is not proven.',
        true,
      );
    await response.arrayBuffer();
  } catch (error) {
    if (error instanceof SshBootstrapError) throw error;
    // A response can be lost after the worker wrote its proof and exited.
    // ワーカーが証明を書いて終了した後に、応答だけが失われることがある。
    // 【補足】そのため通信エラーでも、観測して RETIRED なら成功として扱う。
    if ((await observe(record))['state'] !== 'RETIRED')
      throw new SshBootstrapError(
        'ssh_runtime_retirement_pending',
        'Original Runtime retirement response is unavailable.',
        true,
      );
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await observe(record);
    if (result['state'] === 'RETIRED') return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new SshBootstrapError(
    'ssh_runtime_stop_unverified',
    'Original Runtime process has not exited.',
    true,
  );
}

// 【補足】`qwen managed-runtime-bootstrap [--help|--workspace-file-upload]` の本体（cli.ts から呼ばれる）。
// --help はプロトコルバージョンと対応機能を出力する。それ以外は stdin の JSON 要求を上限付きで読み、
// UTF-8 として厳格にデコードし、executeSshBootstrap() の結果を {ok:true,result} で出力する。
// アップロード要求は専用エントリー（--workspace-file-upload）でのみ受け付ける（上限サイズが異なるため）。
// 想定外の例外は内部情報を漏らさないよう ssh_runtime_state_unavailable に丸める。
export async function runManagedRuntimeBootstrap(
  help = false,
  workspaceFileUpload = false,
): Promise<void> {
  if (help) {
    process.stdout.write(
      `${JSON.stringify({ protocolVersion: 1, capabilities: { workspaceFiles: 1, workspaceFileUpload: 1 } })}\n`,
    );
    return;
  }
  let response;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > (workspaceFileUpload ? MAX_UPLOAD_REQUEST_BYTES : MAX_BYTES))
        refuse('Runtime bootstrap request exceeds its limit.');
      chunks.push(bytes);
    }
    const source = new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.concat(chunks),
    );
    const request = object(JSON.parse(source) as unknown);
    const files = request['files'];
    const upload =
      files && typeof files === 'object' && !Array.isArray(files)
        ? ['upload', 'upload-status'].includes(
            String((files as Record<string, unknown>)['operation']),
          )
        : false;
    if (
      workspaceFileUpload !== upload ||
      (upload && request['operation'] !== 'probe')
    )
      refuse('Workspace upload requires its dedicated bootstrap entry.');
    response = {
      protocolVersion: 1,
      ok: true,
      result: await executeSshBootstrap(request),
    };
  } catch (error) {
    const known =
      error instanceof SshBootstrapError
        ? error
        : new SshBootstrapError(
            'ssh_runtime_state_unavailable',
            'Runtime bootstrap state is unavailable.',
          );
    response = {
      protocolVersion: 1,
      ok: false,
      error: {
        code: known.code,
        message: known.message,
        retryable: known.retryable,
      },
    };
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

// 【補足】記録からリソースの状態ディレクトリを求める。managed-runtime-ssh-worker.ts が使う。
export function sshResourcePath(record: SshRuntimeRecord): string {
  return resourceDirectory(record.stateDirectory, record.resourceId);
}
