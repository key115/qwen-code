/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーの worktree セッション状態を、セッションの JSONL 履歴の隣に
// 置く「サイドカー」JSON（`<chatsDir>/<sessionId>.worktree.json`）として永続化・読み取りし、
// `--resume` 時に worktree の文脈を安全に復元する。加えて、セッションのランタイム（プロセス）が
// 今も生きているかを runtime.json と pid から判定する機能も持つ。
// 主な呼び出し元:
//   - restoreWorktreeContext(): packages/cli/src/startup/worktreeStartup.ts、ui/AppContainer.tsx、
//     acp-integration/session/Session.ts、acp-integration/acpAgent.ts（TUI/ヘッドレス/ACP の再開処理）
//   - readWorktreeSessionStrict()/createWorktreeSession(): packages/cli/src/serve/ 配下（デーモン側）
//   - isSessionRuntimeActive(): core/src/tools/exit-worktree.ts、core/src/services/session-registry.ts
// 設計上の要点: サイドカーは改ざん・部分書き込み・並行書き換えされうる入力として扱い、
// 読み取り時に inode 同一性・サイズ上限・形式を検査し、worktree パスが管理下のディレクトリ配下に
// あるかを検証する。生存判定は「疑わしければ生きている（unknown）」側に倒す（他セッションの
// worktree を誤って奪ったり削除したりしないため）。
import nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { isNodeError } from '../utils/errors.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { readRuntimeStatus } from '../utils/runtimeStatus.js';
import {
  isZombie,
  readPidNamespaceId,
  readProcStartToken,
} from '../utils/process-liveness.js';
import {
  readWorktreeSessionMarker,
  writeWorktreeSessionMarker,
  type CarriedEntry,
} from './gitWorktreeService.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  DEFAULT_WORKTREE_ROOT_SEGMENTS,
  assertWorktreeRootContainmentSync,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '../utils/worktree-root.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('WORKTREE_SESSION_SERVICE');

// 【補足】RUNTIME_STATUS_SCAN_MAX_DIRS は runtime.json 探索で走査するディレクトリ数の上限
// （巨大なツリーでの暴走防止。超えたら 'unknown'）。SIDECAR_MAX_BYTES はサイドカー読み取りの上限、
// SKIP_DIRS は探索で潜らないディレクトリ。
const RUNTIME_STATUS_SCAN_MAX_DIRS = 5000;
const WORKTREE_SESSION_SIDECAR_MAX_BYTES = 64 * 1024;
const RUNTIME_STATUS_SCAN_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
]);

/**
 * Persisted state for an active user worktree session. Written when the
 * `EnterWorktreeTool` succeeds, cleared when `ExitWorktreeTool` succeeds,
 * and read on `--resume` so the CLI can restore worktree context.
 *
 * Stored as a sidecar JSON file alongside the session's JSONL transcript at
 * `<chatsDir>/<sessionId>.worktree.json`.
 *
 * 日本語
 * アクティブなユーザー worktree セッションの永続化状態。`EnterWorktreeTool` が成功したときに
 * 書き込まれ、`ExitWorktreeTool` が成功したときに消去され、`--resume` 時に読まれて CLI が
 * worktree の文脈を復元できるようにする。
 *
 * セッションの JSONL 履歴の隣に、サイドカー JSON ファイル
 * `<chatsDir>/<sessionId>.worktree.json` として保存される。
 * 【注意: 実装との差異】この JSDoc は WorktreeSession の説明だが、直後の
 * WorktreeRemovalState（スナップショット付き削除の紐付け）に付いている（位置がずれている）。
 */
// 【補足】WorktreeRemovalState: worktree のチェックアウトをスナップショット付きで削除した（または
// 削除処理中である）ことを示す紐付け。archiveKey はスナップショット tar.gz のファイル名のみ。
// これが付いたサイドカーは通常の消去・再開を拒否し、スナップショット復元フローでのみ扱う。
export interface WorktreeRemovalState {
  /** Basename of the owned snapshot archive, never its filesystem path. （所有するスナップショットアーカイブのファイル名のみ。ファイルシステム上のパスは決して入れない。） */
  archiveKey: string;
}

// 【補足】サイドカーに保存される worktree セッション情報（説明は上の位置ずれした JSDoc も参照）。
// slug は worktree 名、worktreePath は実パス、worktreeBranch はブランチ名（detached なら ''）。
export interface WorktreeSession {
  slug: string;
  worktreePath: string;
  worktreeBranch: string;
  /**
   * The root used by the worktree service that created this checkout.
   *
   * Named `originalCwd` for on-disk back-compat with sidecars written
   * by earlier Phase C builds. Tool and startup flows store the Git repo
   * top-level here, while legacy daemon-created worktrees may store the
   * registered workspace root. Consumers should use it only to resolve the
   * worktree service, not as proof of daemon workspace ownership.
   *
   * Consumers expecting `process.cwd()` semantics should NOT use this
   * field; capture cwd separately at the time of need.
   *
   * 日本語
   * このチェックアウトを作成した worktree サービスが使ったルート。
   *
   * 以前の Phase C ビルドが書いたサイドカーとのディスク上の後方互換のため `originalCwd` という
   * 名前になっている。ツールや起動時のフローは Git リポジトリの最上位ディレクトリをここに保存するが、
   * 古いデーモンが作った worktree は登録済みのワークスペースルートを保存していることがある。
   * 利用側はこれを worktree サービスの解決にのみ使い、デーモンのワークスペース所有の証明としては
   * 使わないこと。
   *
   * `process.cwd()` の意味を期待する利用側はこのフィールドを使ってはならない。必要な時点で
   * cwd を別途取得すること。
   */
  originalCwd: string;
  /** Registered daemon workspace root for route-owned worktree attestation. （ルートが所有する worktree を証明するための、デーモンに登録されたワークスペースルート。） */
  workspaceCwd?: string;
  originalBranch: string;
  /**
   * HEAD commit SHA captured at the moment the worktree was created.
   * Used by `WorktreeExitDialog` to count new commits inside the worktree.
   * Empty string when capture failed (rev-parse error) — consumers must
   * treat empty as "unknown" and skip the commit-count display.
   *
   * 日本語
   * worktree 作成の瞬間に取得した HEAD のコミット SHA。`WorktreeExitDialog` が worktree 内の
   * 新しいコミット数を数えるのに使う。取得に失敗した（rev-parse エラー）場合は空文字列 ──
   * 利用側は空を「不明」として扱い、コミット数の表示を省くこと。
   */
  originalHeadCommit: string;
  /**
   * The commit the worktree itself was created at (its detached base or
   * branch tip). Distinct from `originalHeadCommit`, which is the HEAD of
   * the checkout named by `originalCwd`: when a branch worktree is created
   * from a session living in a sibling managed worktree, the two differ.
   * The beyond-base promotion test, exit_worktree and the orphan reaper
   * read this (falling back to `originalHeadCommit` when absent, for
   * sidecars written before the field existed). The handoff's
   * `local_head_moved` gate keeps reading `originalHeadCommit`.
   *
   * 日本語
   * worktree 自体が作成されたコミット（detached の基点、またはブランチの先端）。
   * `originalHeadCommit`（`originalCwd` が指すチェックアウトの HEAD）とは別物: 兄弟の管理
   * worktree 内のセッションからブランチ worktree を作成した場合、両者は異なる。base より先に
   * 進んだかの昇格判定、exit_worktree、孤児回収処理（orphan reaper）がこれを読む（このフィールドが
   * 無かった頃のサイドカーでは `originalHeadCommit` にフォールバック）。引き継ぎ（handoff）の
   * `local_head_moved` ゲートは引き続き `originalHeadCommit` を読む。
   */
  worktreeBase?: string;
  /**
   * Set on the superseded session's sidecar by a worktree reset: the
   * replacement session this session's worktree ownership moved to. Readers
   * redirect to it (and self-heal their registry) instead of restoring the
   * superseded session.
   *
   * 日本語
   * worktree のリセットによって、置き換えられた側のセッションのサイドカーに設定される:
   * このセッションの worktree 所有権の移動先である後継セッション。読み取り側は置き換えられた
   * セッションを復元する代わりにそちらへリダイレクトする（自身のレジストリも自己修復する）。
   */
  supersededBy?: string;
  /**
   * Set on the replacement session's sidecar by a worktree reset: the
   * session it took the worktree from. Cross-checked against the old
   * session's `supersededBy` to classify an interrupted transfer.
   *
   * 日本語
   * worktree のリセットによって、後継セッションのサイドカーに設定される: worktree を
   * 引き継いだ元のセッション。中断された移譲を分類するため、旧セッションの `supersededBy` と
   * 突き合わせて確認する。
   */
  supersedes?: string;
  /**
   * The dirty overlay carried into this worktree at creation
   * (`createUserWorktree` with `carryDirtyState`), each path with its
   * carry-time content identity. The orphan reaper's has-work gate waives a
   * carried path only while its current state still matches that identity,
   * so a checkout whose only content is the pristine carried copy is
   * collected rather than preserved forever, while a session that stages,
   * deletes, or further edits a carried file is snapshotted (R9-6). Absent
   * for sidecars written before the field existed and for worktrees created
   * without carry — readers treat absent as "no recorded overlay" and the
   * gate behaves as if no exemption were passed.
   *
   * 日本語
   * 作成時（`carryDirtyState` 付きの `createUserWorktree`）にこの worktree へ持ち込んだ
   * 未コミットの変更（dirty overlay）。各パスに持ち込み時点の内容の識別子が付く。孤児回収処理の
   * has-work ゲートは、持ち込んだパスの現在の状態がその識別子と一致している間だけそのパスを免除する。
   * これにより、持ち込んだままの未変更コピーしか内容が無いチェックアウトは永久に残されずに回収され、
   * 持ち込んだファイルをステージ・削除・さらに編集したセッションはスナップショットされる（R9-6）。
   * このフィールドが無かった頃のサイドカーや、持ち込みなしで作られた worktree では存在しない ──
   * 読み取り側は無いことを「記録された overlay 無し」として扱い、ゲートは免除が渡されなかったものとして動く。
   */
  carriedEntries?: CarriedEntry[];
  /**
   * The checkout the dirty overlay was carried FROM, when it differs from
   * `originalCwd` (a session /cd'd into a sibling checkout: the creation
   * routes pass `dirtyStateSource` while `originalCwd` stays the workspace
   * root for the ownership-checked routes). The reaper's source-side check
   * for the no-archive collection reads this, falling back to `originalCwd`
   * when absent — verifying the wrong checkout could authorize deleting the
   * overlay's last copy (R5-14). Absent when the carry source IS
   * `originalCwd` and on sidecars written before the field existed.
   *
   * 日本語
   * 未コミット変更の持ち込み元チェックアウト。`originalCwd` と異なる場合に設定される（セッションが
   * 兄弟のチェックアウトへ /cd した場合: 作成ルートは `dirtyStateSource` を渡す一方、所有権を検査する
   * ルートのために `originalCwd` はワークスペースルートのまま）。アーカイブ無しでの回収における
   * 回収処理の持ち込み元側の確認はこれを読み、無ければ `originalCwd` にフォールバックする ── 誤った
   * チェックアウトを検証すると、overlay の最後のコピーの削除を許してしまいうる（R5-14）。
   * 持ち込み元が `originalCwd` そのものである場合や、このフィールドが無かった頃のサイドカーでは存在しない。
   */
  carriedFrom?: string;
  /** Snapshot-backed removal binding for a pending or completed checkout removal. （保留中または完了済みのチェックアウト削除に対する、スナップショット付きの削除紐付け。） */
  worktreeRemoved?: WorktreeRemovalState;
}

// 【補足】厳格読み取り（readWorktreeSessionStrict）の結果を表す判別可能なユニオン型。
// missing=ファイル無し、valid=正常、invalid=存在するが使えない（理由付き）。デーモンは invalid を
// 削除せず回復のために保持する。
export type StrictWorktreeSession =
  | { state: 'missing' }
  | { state: 'valid'; session: WorktreeSession }
  | { state: 'invalid'; reason: string };

/**
 * Runtime shape check for a parsed sidecar object. Returns true only when
 * every required string field is present and is a string. We treat any
 * missing or wrong-typed field as a corrupted sidecar (could happen if
 * the file was partially written before a crash, truncated by `ENOSPC`,
 * or manually edited).
 *
 * 日本語
 * 解析済みサイドカーオブジェクトの実行時の形状チェック。必須の文字列フィールドがすべて存在し
 * 文字列である場合にだけ true を返す。フィールドの欠落や型違いは、破損したサイドカーとして扱う
 * （クラッシュ前に部分的に書かれた、`ENOSPC` で切り詰められた、手で編集された、などで起こりうる）。
 * 【補足】`value is WorktreeSession` は型ガード。任意フィールドは「未定義 または 正しい型」で検査する。
 */
function isValidWorktreeSession(value: unknown): value is WorktreeSession {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['slug'] === 'string' &&
    typeof v['worktreePath'] === 'string' &&
    typeof v['worktreeBranch'] === 'string' &&
    typeof v['originalCwd'] === 'string' &&
    (v['workspaceCwd'] === undefined ||
      typeof v['workspaceCwd'] === 'string') &&
    typeof v['originalBranch'] === 'string' &&
    typeof v['originalHeadCommit'] === 'string' &&
    (v['worktreeBase'] === undefined ||
      typeof v['worktreeBase'] === 'string') &&
    (v['supersededBy'] === undefined ||
      typeof v['supersededBy'] === 'string') &&
    (v['supersedes'] === undefined || typeof v['supersedes'] === 'string') &&
    (v['carriedEntries'] === undefined ||
      (Array.isArray(v['carriedEntries']) &&
        v['carriedEntries'].every(isValidCarriedEntry))) &&
    (v['carriedFrom'] === undefined || typeof v['carriedFrom'] === 'string') &&
    (v['worktreeRemoved'] === undefined ||
      isValidWorktreeRemoval(v['worktreeRemoved']))
  );
}

// 【補足】削除紐付けの検証: archiveKey 以外のキーを持たず、パス区切りや `..` を含まない
// スナップショットのファイル名であること（ディレクトリ外参照を防ぐ）。
function isValidWorktreeRemoval(value: unknown): value is WorktreeRemovalState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const state = value as Record<string, unknown>;
  const key = state['archiveKey'];
  return (
    Object.keys(state).every((field) => field === 'archiveKey') &&
    typeof key === 'string' &&
    key.length > 0 &&
    !key.includes('..') &&
    !key.includes('/') &&
    !key.includes('\\') &&
    key.endsWith('.worktree-snapshot.tar.gz')
  );
}

function isValidCarriedEntry(value: unknown): value is CarriedEntry {
  if (value === null || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e['path'] === 'string' &&
    (e['hash'] === null || typeof e['hash'] === 'string') &&
    typeof e['executable'] === 'boolean'
  );
}

/**
 * Keep a sidecar within the read cap. A large carried overlay (paths plus
 * content identities) can serialize past {@link WORKTREE_SESSION_SIDECAR_MAX_BYTES};
 * the reader would then refuse the whole record, orphaning the worktree
 * binding (the reaper could never scan it again). Drop the exemption metadata
 * in that case — the reaper then treats the overlay as work and snapshots it,
 * the safe direction — rather than write a record no reader can parse. The
 * carry itself (the files in the worktree) is untouched.
 *
 * 日本語
 * サイドカーを読み取り上限内に収める。大きな持ち込み overlay（パスと内容の識別子）は
 * シリアライズすると {@link WORKTREE_SESSION_SIDECAR_MAX_BYTES} を超えうる。そうなると読み取り側は
 * 記録全体を拒否し、worktree の紐付けが孤児になる（回収処理は二度とそれを走査できない）。その場合は
 * 免除のメタデータを捨てる ── 回収処理は overlay を作業とみなしてスナップショットする、安全な方向 ──
 * ことで、どの読み取り側も解析できない記録を書くことを避ける。持ち込み自体（worktree 内のファイル）には
 * 手を付けない。
 */
function fitSidecarToReadCap(session: WorktreeSession): WorktreeSession {
  if (session.carriedEntries === undefined) return session;
  const bytes = Buffer.byteLength(
    `${JSON.stringify(session, null, 2)}\n`,
    'utf8',
  );
  if (bytes <= WORKTREE_SESSION_SIDECAR_MAX_BYTES) return session;
  debugLogger.warn(
    `worktree sidecar carriedEntries too large (${bytes} bytes > ` +
      `${WORKTREE_SESSION_SIDECAR_MAX_BYTES}); dropping the overlay exemption ` +
      `(the reaper will snapshot the work)`,
  );
  const { carriedEntries: _drop, ...rest } = session;
  return rest;
}

/**
 * Thrown by {@link readWorktreeSession} when the sidecar's identity changed
 * on two consecutive read attempts. Distinct from corruption: the file on
 * disk holds a complete document written by a concurrent atomic rewrite, so
 * consumers that delete corrupt sidecars ({@link restoreWorktreeContext})
 * must preserve it instead.
 *
 * 日本語
 * サイドカーの同一性（inode）が 2 回連続の読み取り試行で変わったときに
 * {@link readWorktreeSession} が投げる。破損とは別物: ディスク上のファイルは並行するアトミックな
 * 書き換えで書かれた完全な文書を保持しているので、破損サイドカーを削除する利用側
 * （{@link restoreWorktreeContext}）は、これを削除せず保持しなければならない。
 */
export class WorktreeSessionReadInconclusiveError extends Error {
  constructor(filePath: string) {
    super(
      `Worktree session sidecar at ${filePath} changed identity while being read`,
    );
    this.name = 'WorktreeSessionReadInconclusiveError';
  }
}

/**
 * Passed to {@link restoreWorktreeContext}'s `onWarn` when the marker
 * ownership gate refuses the restore: the session still loads, but its
 * worktree binding is silently lost — the model is never told the worktree
 * exists, so later edits land in the original checkout. Distinct from
 * benign restore warnings (stale sidecar cleanup) so entry points can
 * surface it as a user-visible warning instead of a debug log line.
 *
 * 日本語
 * マーカーによる所有権ゲートが復元を拒否したときに、{@link restoreWorktreeContext} の `onWarn` に
 * 渡される: セッション自体は読み込まれるが、worktree の紐付けは黙って失われる ── モデルは worktree の
 * 存在を知らされないので、以後の編集は元のチェックアウトに入ってしまう。無害な復元警告（古い
 * サイドカーの掃除）と区別することで、各エントリポイントはこれをデバッグログではなくユーザーに
 * 見える警告として表示できる。
 */
export class WorktreeRestoreRefusedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WorktreeRestoreRefusedError';
  }
}

/** Internal sentinel: the sidecar's identity changed mid-read — retry. （内部用の番兵値: 読み取り途中でサイドカーの同一性が変わった ── 再試行する。） */
// 【補足】Symbol は他のどの値とも等しくならない一意な値。戻り値の「特別な印」として使い、
// null（ファイル無し・破損）と区別する。
const READ_IDENTITY_CHANGED = Symbol('read-identity-changed');

/**
 * Read the sidecar. Returns null when:
 * - file does not exist (ENOENT)
 * - file content is invalid JSON
 * - parsed object does not match {@link WorktreeSession} shape
 *
 * The validation check guards against partial writes and manual edits
 * that would otherwise propagate `undefined` paths into consumers
 * (`removeUserWorktree(undefined)`, `git status` with `cwd: undefined`,
 * Footer rendering `⎇ undefined (undefined)`).
 *
 * A sidecar whose identity changes mid-read (a concurrent
 * `writeWorktreeSession` renaming over the same path) is retried once and,
 * if still unstable, reported via {@link WorktreeSessionReadInconclusiveError}
 * rather than collapsed into the corrupt-sidecar null — never into a state
 * a consumer would delete.
 *
 * Throws only on unexpected I/O errors (permission, EIO, etc.) so the
 * caller can log them; benign ENOENT / parse failures are silenced into
 * a null return. `onInvalid` distinguishes an unusable present record from
 * ENOENT without exposing parse traces or weakening the lenient link policy.
 *
 * 日本語
 * サイドカーを読む。次の場合は null を返す:
 * - ファイルが存在しない（ENOENT）
 * - ファイル内容が不正な JSON
 * - 解析したオブジェクトが {@link WorktreeSession} の形に合わない
 *
 * この検証は、部分書き込みや手編集によって `undefined` のパスが利用側に伝播するのを防ぐ
 * （`removeUserWorktree(undefined)`、`cwd: undefined` での `git status`、
 * フッターの `⎇ undefined (undefined)` 表示など）。
 *
 * 読み取り途中で同一性が変わったサイドカー（並行する `writeWorktreeSession` が同じパスに
 * rename で上書きした）は 1 回だけ再試行し、それでも不安定なら破損サイドカーの null にまとめずに
 * {@link WorktreeSessionReadInconclusiveError} で報告する ── 利用側が削除してしまう状態には決してしない。
 *
 * 想定外の I/O エラー（権限、EIO など）でのみ例外を投げ、呼び出し側がログに残せるようにする。
 * 無害な ENOENT や解析失敗は黙って null を返す。`onInvalid` は、存在するが使えない記録と ENOENT を、
 * 解析の痕跡を露出したり寛容なリンク方針を弱めたりせずに区別するためのもの。
 */
export async function readWorktreeSession(
  filePath: string,
  options: { signal?: AbortSignal; onInvalid?: () => void } = {},
): Promise<WorktreeSession | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const outcome = await readWorktreeSessionOnce(filePath, options);
    if (outcome !== READ_IDENTITY_CHANGED) return outcome;
  }
  throw new WorktreeSessionReadInconclusiveError(filePath);
}

// 【補足】1 回分の読み取り。手順:
//   1. lstat でパスの inode を確認し（シンボリックリンクは O_NOFOLLOW で開かない）、ファイルを開く。
//   2. 開いたハンドルの inode がパスの inode と同じか確認（違えば READ_IDENTITY_CHANGED）。
//   3. 上限 + 1 バイトまでループで読み（上限超過なら invalid）、読み終えた後もう一度 lstat して
//      inode が変わっていないことを確認する（TOCTOU 競合の検出）。
//   4. JSON 解析と形状検証。signal が中断されたら throwIfAborted() で例外を投げる。
async function readWorktreeSessionOnce(
  filePath: string,
  options: { signal?: AbortSignal; onInvalid?: () => void },
): Promise<WorktreeSession | null | typeof READ_IDENTITY_CHANGED> {
  const invalid = (): null => {
    options.onInvalid?.();
    return null;
  };
  let raw: string;
  let handle: fs.FileHandle | undefined;
  try {
    options.signal?.throwIfAborted();
    const pathStat = await fs.lstat(filePath);
    // Deliberately no nlink check (unlike readWorktreeSessionStrict):
    // createWorktreeSession's link-then-unlink publish leaves a complete,
    // fsync'd sidecar at nlink === 2 inside its window and after a crash,
    // and restoreWorktreeContext deletes whatever this read rejects.
    // （意図的に nlink（ハードリンク数）の検査はしない（readWorktreeSessionStrict とは異なる）:
    //   createWorktreeSession のリンクしてから削除する公開方式は、その期間中やクラッシュ後に、
    //   完全で fsync 済みのサイドカーを nlink === 2 で残す。そして restoreWorktreeContext は、
    //   この読み取りが拒否したものを何でも削除してしまう。）
    if (!pathStat.isFile()) return invalid();
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const openedStat = await handle.stat();
    if (openedStat.size > WORKTREE_SESSION_SIDECAR_MAX_BYTES) return invalid();
    if (
      !openedStat.isFile() ||
      openedStat.dev !== pathStat.dev ||
      openedStat.ino !== pathStat.ino
    ) {
      return READ_IDENTITY_CHANGED;
    }
    // Looped bounded read: POSIX permits short reads on regular files
    // (FUSE/NFS), and a truncated document must not be misread as corrupt
    // JSON — restoreWorktreeContext deletes what this read rejects.
    // （上限付きのループ読み取り: POSIX は通常ファイルでも短い読み取りを許す（FUSE/NFS）。切り詰め
    //   られた文書を破損 JSON と誤読してはならない ── restoreWorktreeContext はこの読み取りが拒否した
    //   ものを削除するため。）
    const buffer = Buffer.alloc(WORKTREE_SESSION_SIDECAR_MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > WORKTREE_SESSION_SIDECAR_MAX_BYTES) return invalid();
    options.signal?.throwIfAborted();
    const finalStat = await fs.lstat(filePath);
    if (
      !finalStat.isFile() ||
      finalStat.dev !== openedStat.dev ||
      finalStat.ino !== openedStat.ino
    ) {
      return READ_IDENTITY_CHANGED;
    }
    raw = buffer.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    options.signal?.throwIfAborted();
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close();
  }
  options.signal?.throwIfAborted();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid();
  }
  options.signal?.throwIfAborted();
  if (!isValidWorktreeSession(parsed)) return invalid();
  return parsed;
}

/** Strict daemon-only sidecar read that preserves corruption for recovery. （デーモン専用の厳格なサイドカー読み取り。破損は回復のために保持する（削除しない）。） */
// 【補足】寛容版との違い: シンボリックリンクやハードリンク数 != 1 を不正とみなし、読み取り前・中・後の
// inode とサイズの一致を厳密に確認する。例外は投げず、結果を StrictWorktreeSession で返す。
// O_NONBLOCK は FIFO 等を開いたときにブロックしないための指定。bigint: true は inode 番号を
// 精度落ちなく比較するため（`0n` や `1n` は bigint リテラル）。
// 呼び出し元: packages/cli/src/serve/server/session-restore.ts、worktree-retention.ts など。
export async function readWorktreeSessionStrict(
  filePath: string,
): Promise<StrictWorktreeSession> {
  let handle: fs.FileHandle | undefined;
  let observedSidecar = false;
  try {
    const flags =
      nodeFs.constants.O_RDONLY |
      (nodeFs.constants.O_NOFOLLOW ?? 0) |
      (nodeFs.constants.O_NONBLOCK ?? 0);
    const before = await fs.lstat(filePath, { bigint: true });
    observedSidecar = true;
    if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) {
      return { state: 'invalid', reason: 'unsafe sidecar file type' };
    }
    if (
      before.ino === 0n ||
      before.size > BigInt(WORKTREE_SESSION_SIDECAR_MAX_BYTES)
    ) {
      return { state: 'invalid', reason: 'unsafe sidecar size or identity' };
    }
    handle = await fs.open(filePath, flags);
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    ) {
      return {
        state: 'invalid',
        reason: 'sidecar identity changed before read',
      };
    }
    const buffer = Buffer.alloc(WORKTREE_SESSION_SIDECAR_MAX_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > WORKTREE_SESSION_SIDECAR_MAX_BYTES) {
      return { state: 'invalid', reason: 'unsafe sidecar size or identity' };
    }
    const after = await handle.stat({ bigint: true });
    const pathStats = await fs.lstat(filePath, { bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.size !== BigInt(bytesRead) ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      !pathStats.isFile() ||
      pathStats.nlink !== 1n ||
      pathStats.dev !== after.dev ||
      pathStats.ino !== after.ino
    ) {
      return {
        state: 'invalid',
        reason: 'sidecar identity changed during read',
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } catch {
      return { state: 'invalid', reason: 'invalid sidecar JSON' };
    }
    if (!isValidWorktreeSession(parsed)) {
      return { state: 'invalid', reason: 'invalid sidecar contents' };
    }
    return { state: 'valid', session: parsed };
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return observedSidecar
        ? { state: 'invalid', reason: 'sidecar disappeared during read' }
        : { state: 'missing' };
    }
    return {
      state: 'invalid',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Writes the worktree session sidecar via `atomicWriteJSON`. （`atomicWriteJSON` でサイドカーを書き込む（既存があれば置き換える）。） */
export async function writeWorktreeSession(
  filePath: string,
  session: WorktreeSession,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  // atomicWriteJSON pretty-prints with 2-space indent by default.
  // （atomicWriteJSON は既定で 2 スペースのインデントで整形して書く。）
  await atomicWriteJSON(filePath, fitSidecarToReadCap(session));
}

// 【補足】親ディレクトリを fsync し、作成・削除・リンク（ディレクトリエントリの変更）を
// ディスクに永続化する。Windows ではディレクトリの fsync が失敗しうるのでエラーを無視する。
async function fsyncParentDirectory(filePath: string): Promise<void> {
  try {
    const handle = await fs.open(path.dirname(filePath), 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'ENOENT' &&
      process.platform !== 'win32'
    ) {
      throw error;
    }
  }
}

/** Creates a new sidecar without replacing an existing session binding. （既存のセッション紐付けを置き換えずに、新しいサイドカーを作成する。） */
// 【補足】「link してから unlink」による排他的な公開方式:
//   1. ランダム名の一時ファイルを O_EXCL（既存なら失敗）・0600 で作り、内容を書いて fsync。
//   2. fs.link(一時, 本来のパス) — link は対象が既に存在すると EEXIST で失敗するので、
//      他のプロセスが先に作ったサイドカーを上書きしない（rename だと上書きしてしまう）。
//   3. 一時ファイルを unlink し、親ディレクトリを fsync。
// 失敗時は、自分が作った一時ファイル（inode で同一性確認）だけを消す。
// 呼び出し元: packages/cli/src/serve/routes/session.ts、serve/workspace-route-runtime.ts。
export async function createWorktreeSession(
  filePath: string,
  session: WorktreeSession,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const stagedPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await fs.open(
    stagedPath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let openedStat: Awaited<ReturnType<typeof handle.stat>> | undefined;
  try {
    openedStat = await handle.stat();
    if (
      !openedStat.isFile() ||
      openedStat.nlink !== 1 ||
      openedStat.ino === 0
    ) {
      throw new Error('Worktree session sidecar must be a regular file');
    }
    await handle.writeFile(
      `${JSON.stringify(fitSidecarToReadCap(session), null, 2)}\n`,
      'utf8',
    );
    await handle.sync();
    const pathStat = await fs.lstat(stagedPath);
    if (
      !pathStat.isFile() ||
      pathStat.nlink !== 1 ||
      pathStat.dev !== openedStat.dev ||
      pathStat.ino !== openedStat.ino
    ) {
      throw new Error('Worktree session sidecar path changed');
    }
    await handle.close();
    await fs.link(stagedPath, filePath);
  } catch (error) {
    await handle.close().catch(() => {});
    if (openedStat) {
      try {
        const current = await fs.lstat(stagedPath);
        if (current.dev === openedStat.dev && current.ino === openedStat.ino) {
          await fs.unlink(stagedPath);
        }
      } catch {
        // Leave any path whose identity cannot be verified untouched.
        // （同一性を確認できないパスには手を付けない。）
      }
    }
    throw error;
  }
  await fs.unlink(stagedPath);
  await fsyncParentDirectory(filePath);
}

// 【補足】サイドカーを消去する。削除紐付け（worktreeRemoved）があるサイドカーは消去を拒否する。
// 競合対策として、いったん専用の一時ディレクトリへ rename で移してから中身を再確認し、
//   - 削除紐付けがあれば link で元に戻して拒否（新しい記録を上書きしない）
//   - なければ移した一時コピーを unlink
// する。エラー時もできる限り元に戻す。ファイルが元々無ければ（ENOENT）何もしない。
export async function clearWorktreeSession(filePath: string): Promise<void> {
  let stagingDirectory: string | undefined;
  let moved = false;
  try {
    const pathType = await fs.lstat(filePath);
    if (pathType.isDirectory()) {
      // Preserve the original EISDIR behavior without moving a directory.
      // （ディレクトリを移動せず、元々の EISDIR（ディレクトリに対する unlink エラー）の挙動を保つ。）
      await fs.unlink(filePath);
      return;
    }
    const existing = await readWorktreeSession(filePath);
    if (existing?.worktreeRemoved !== undefined) {
      throw new WorktreeRestoreRefusedError(
        'This worktree has a retained-removal binding. ' +
          'Ordinary clearing is refused; restore it through the snapshot restore flow.',
      );
    }
    stagingDirectory = await fs.mkdtemp(`${filePath}.clear-`);
    const stagedPath = path.join(stagingDirectory, path.basename(filePath));
    await fs.rename(filePath, stagedPath);
    moved = true;
    const latest = await readWorktreeSession(stagedPath);
    if (latest?.worktreeRemoved !== undefined) {
      // link() never overwrites a newer record published while this handoff
      // was in progress. A failed restore leaves the staging copy intact.
      // （link() は、この受け渡しの最中に公開された新しい記録を決して上書きしない。
      //   元に戻すのに失敗しても一時コピーはそのまま残る。）
      await fs.link(stagedPath, filePath);
      await fs.unlink(stagedPath);
      moved = false;
      throw new WorktreeRestoreRefusedError(
        'This worktree has a retained-removal binding. ' +
          'Ordinary clearing is refused; restore it through the snapshot restore flow.',
      );
    }
    // A binding published at filePath after the rename is not this stale
    // staging entry. Only the record that this operation moved may be unlinked.
    // （rename の後に filePath に公開された紐付けは、この古い一時エントリとは別物。
    //   unlink してよいのは、この操作が移動させた記録だけ。）
    await fs.unlink(stagedPath);
    moved = false;
  } catch (error) {
    if (!moved && isNodeError(error) && error.code === 'ENOENT') {
      return;
    }
    const stagedPath = stagingDirectory
      ? path.join(stagingDirectory, path.basename(filePath))
      : undefined;
    if (stagedPath && moved) {
      // Best-effort recovery must not overwrite a replacement published by
      // another writer. Only unlink the staging copy once the restore link
      // succeeds so the surviving record keeps nlink === 1.
      // （ベストエフォートの回復は、別の書き手が公開した置き換えを上書きしてはならない。
      //   元に戻す link が成功したときだけ一時コピーを unlink し、残る記録が nlink === 1 を保つようにする。）
      const restored = await fs.link(stagedPath, filePath).then(
        () => true,
        () => false,
      );
      if (restored) {
        await fs.unlink(stagedPath).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    if (stagingDirectory) {
      // Only remove the private directory when it is empty; never discard a
      // retained record merely to clean up its staging namespace.
      // （専用ディレクトリは空のときだけ削除する。一時用の名前空間を掃除するためだけに、
      //   保持された記録を捨ててはならない。）
      await fs.rmdir(stagingDirectory).catch(() => undefined);
    }
  }
}

// 【補足】消去に加えて親ディレクトリを fsync し、消去をクラッシュに耐えるよう永続化する版。
export async function clearWorktreeSessionDurable(
  filePath: string,
): Promise<void> {
  await clearWorktreeSession(filePath);
  await fsyncParentDirectory(filePath);
}

// 【補足】セッションのランタイムが「非稼働と確定していない」なら true（unknown も稼働扱い＝安全側）。
// 呼び出し元: core/src/tools/exit-worktree.ts、core/src/services/session-registry.ts、cli/src/ui/AppContainer.tsx。
export async function isSessionRuntimeActive(
  sessionId: string,
  projectRoots: string | readonly string[],
): Promise<boolean> {
  return (
    (await getSessionRuntimeLiveness(sessionId, projectRoots)) !== 'inactive'
  );
}

// 【補足】生存判定の結果。active=稼働中、inactive=停止を確認、unknown=判定不能。
// Inspection 版は、runtime.json がどこにも無い 'missing' も区別する。
export type SessionRuntimeLiveness = 'active' | 'inactive' | 'unknown';
export type SessionRuntimeLivenessInspection =
  | SessionRuntimeLiveness
  | 'missing';

// 【補足】セッションの runtime.json を複数の候補場所から探し、生存状態を集約する。
//   1. 各ランタイム基底ディレクトリ × 各プロジェクトルートの既定パスを確認。
//   2. 基底ディレクトリ配下の projects/*/chats/ も確認。
//   3. scanProjectRoots が false でなければ、プロジェクトルート配下を再帰的に探索。
// 1 つでも active があれば即 active。unknown が 1 つでもあれば unknown（安全側）、dead だけなら
// inactive、何も見つからなければ missing。
// 呼び出し元: packages/cli/src/serve/server/worktree-retention.ts。
export async function inspectSessionRuntimeLiveness(
  sessionId: string,
  projectRoots: string | readonly string[],
  options?: { scanProjectRoots?: boolean },
): Promise<SessionRuntimeLivenessInspection> {
  const roots = uniquePaths(
    (Array.isArray(projectRoots) ? projectRoots : [projectRoots]).map((root) =>
      path.resolve(root),
    ),
  );
  const runtimeBases = getRuntimeBaseCandidates(roots);
  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = false;

  for (const runtimeBase of runtimeBases) {
    for (const projectRoot of roots) {
      // Pass runtimeBase directly instead of Storage.runWithRuntimeBaseDir,
      // which is intentionally a no-op inside pinned workspace storage scopes.
      // （Storage.runWithRuntimeBaseDir ではなく runtimeBase を直接渡す。前者は、固定された
      //   ワークスペースストレージのスコープ内では意図的に何もしないため。）
      // 【補足】`a ||= b` は a が偽値のときだけ b を代入する論理代入演算子。
      const statusPath = new Storage(
        projectRoot,
        runtimeBase,
      ).getRuntimeStatusPath(sessionId);
      const statusState = await getRuntimeStatusPathState(
        statusPath,
        sessionId,
      );
      if (statusState === 'active') {
        return 'active';
      }
      sawDeadRuntimeStatus ||= statusState === 'dead';
      sawUnknownRuntimeStatus ||= statusState === 'unknown';
    }

    const baseState = await getRuntimeStatusStateInBase(runtimeBase, sessionId);
    if (baseState === 'active') {
      return 'active';
    }
    sawDeadRuntimeStatus ||= baseState === 'dead';
    sawUnknownRuntimeStatus ||= baseState === 'unknown';
  }

  if (options?.scanProjectRoots !== false) {
    const scanResult = await scanRuntimeStatusUnderRoots(roots, sessionId);
    if (scanResult === 'active') {
      return 'active';
    }
    sawUnknownRuntimeStatus ||= scanResult === 'unknown';
  }

  if (sawUnknownRuntimeStatus) return 'unknown';
  if (sawDeadRuntimeStatus) return 'inactive';
  return 'missing';
}

// 【補足】inspect 版の結果のうち 'missing' を 'unknown' に丸めた版（記録が無い＝停止とは言えないため）。
export async function getSessionRuntimeLiveness(
  sessionId: string,
  projectRoots: string | readonly string[],
): Promise<SessionRuntimeLiveness> {
  const inspected = await inspectSessionRuntimeLiveness(
    sessionId,
    projectRoots,
  );
  return inspected === 'missing' ? 'unknown' : inspected;
}

// 【補足】パスの実体（realpath）を返す。パスがまだ存在しなければ、存在する最も近い祖先の realpath に
// 残りのパス要素を連結して返す（macOS の /tmp → /private/tmp のようなシンボリックリンク差異を吸収し、
// 存在しないパス同士でも包含関係を正しく比較するため）。ENOENT 以外のエラーでは解決せずに返す。
function resolveExistingOrAncestor(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return nodeFs.realpathSync(resolved);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      return resolved;
    }
  }
  const trailing: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    trailing.push(path.basename(current));
    current = parent;
    try {
      const realAncestor = nodeFs.realpathSync(current);
      return path.join(realAncestor, ...trailing.reverse());
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') {
        return resolved;
      }
    }
  }
}

// 【補足】runtime.json を探すランタイム基底ディレクトリの候補を列挙する。現在の基底ディレクトリ
// （とその realpath）に加え、基底がプロジェクトルート配下にある場合は、他のプロジェクトルートの
// 同じ相対位置も候補にする（ワークスペースごとに基底を持つ構成への対応【推測】）。
function getRuntimeBaseCandidates(projectRoots: readonly string[]): string[] {
  const currentBase = path.resolve(Storage.getRuntimeBaseDir());
  const realCurrentBase = resolveExistingOrAncestor(currentBase);
  const baseVariants = uniquePaths([currentBase, realCurrentBase]);
  const rootVariants = uniquePaths(
    projectRoots.flatMap((root) => [
      path.resolve(root),
      resolveExistingOrAncestor(root),
    ]),
  );
  const candidates = [...baseVariants];

  for (const baseVariant of baseVariants) {
    for (const root of rootVariants) {
      const rel = path.relative(root, baseVariant);
      if (
        rel === '' ||
        rel === '..' ||
        rel.startsWith(`..${path.sep}`) ||
        path.isAbsolute(rel)
      ) {
        continue;
      }
      for (const candidateRoot of rootVariants) {
        candidates.push(path.resolve(candidateRoot, rel));
      }
    }
  }

  return uniquePaths(candidates);
}

type RuntimeStatusState = 'active' | 'dead' | 'unknown' | 'missing';

// 【補足】`<runtimeBase>/projects/*/chats/<sessionId>.runtime.json` をすべて確認し、状態を集約する。
async function getRuntimeStatusStateInBase(
  runtimeBase: string,
  sessionId: string,
): Promise<RuntimeStatusState> {
  const projectsDir = path.join(runtimeBase, 'projects');
  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return 'missing';
    }
    throw error;
  }

  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const statusPath = path.join(
      projectsDir,
      entry.name,
      'chats',
      `${sessionId}.runtime.json`,
    );
    const statusState = await getRuntimeStatusPathState(statusPath, sessionId);
    if (statusState === 'active') {
      return 'active';
    }
    sawDeadRuntimeStatus ||= statusState === 'dead';
    sawUnknownRuntimeStatus ||= statusState === 'unknown';
  }
  if (sawUnknownRuntimeStatus) return 'unknown';
  return sawDeadRuntimeStatus ? 'dead' : 'missing';
}

type RuntimeStatusScanResult = 'active' | 'dead' | 'unknown' | 'not-found';

// 【補足】プロジェクトルート配下を再帰的に走査し、`projects` ディレクトリを見つけたらそこを基底として
// 確認する。seen（realpath の集合）でシンボリックリンクによる循環を防ぎ、state.dirs で走査数を制限する。
async function scanRuntimeStatusUnderRoots(
  roots: readonly string[],
  sessionId: string,
): Promise<RuntimeStatusScanResult> {
  const seen = new Set<string>();
  const state = { dirs: 0 };
  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = false;
  for (const root of roots) {
    const result = await scanRuntimeStatusDir(root, sessionId, seen, state);
    if (result === 'active') {
      return result;
    }
    sawDeadRuntimeStatus ||= result === 'dead';
    sawUnknownRuntimeStatus ||= result === 'unknown';
  }
  if (sawUnknownRuntimeStatus) return 'unknown';
  return sawDeadRuntimeStatus ? 'dead' : 'not-found';
}

async function scanRuntimeStatusDir(
  dir: string,
  sessionId: string,
  seen: Set<string>,
  state: { dirs: number },
): Promise<RuntimeStatusScanResult> {
  if (state.dirs >= RUNTIME_STATUS_SCAN_MAX_DIRS) {
    return 'unknown';
  }
  state.dirs++;

  const realDir = await fs.realpath(dir).catch(() => path.resolve(dir));
  if (seen.has(realDir)) {
    return 'not-found';
  }
  seen.add(realDir);

  let entries: Array<import('node:fs').Dirent>;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return 'not-found';
    }
    throw error;
  }

  let sawDeadRuntimeStatus = false;
  let sawUnknownRuntimeStatus = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const child = path.join(dir, entry.name);
    if (entry.name === 'projects') {
      const baseState = await getRuntimeStatusStateInBase(dir, sessionId);
      if (baseState === 'active') {
        return 'active';
      }
      sawDeadRuntimeStatus ||= baseState === 'dead';
      sawUnknownRuntimeStatus ||= baseState === 'unknown';
      continue;
    }
    if (shouldSkipRuntimeStatusScanDir(entry.name, dir)) {
      continue;
    }
    const result = await scanRuntimeStatusDir(child, sessionId, seen, state);
    if (result === 'active') return 'active';
    sawDeadRuntimeStatus ||= result === 'dead';
    sawUnknownRuntimeStatus ||= result === 'unknown';
  }

  if (sawUnknownRuntimeStatus) return 'unknown';
  return sawDeadRuntimeStatus ? 'dead' : 'not-found';
}

// 【補足】走査で潜らないディレクトリ: VCS 管理ディレクトリ、node_modules、`.qwen/worktrees`（管理 worktree 群）。
function shouldSkipRuntimeStatusScanDir(name: string, parent: string): boolean {
  if (RUNTIME_STATUS_SCAN_SKIP_DIRS.has(name)) {
    return true;
  }
  return name === 'worktrees' && path.basename(parent) === '.qwen';
}

// 【補足】1 つの runtime.json から状態を判定する中核。判定順:
//   1. 読めない → ファイルが存在すれば unknown、無ければ missing。
//   2. sessionId 不一致・別ホスト・別 PID 名前空間 → unknown（別環境の pid は判定できない）。
//   3. process.kill(pid, 0)（シグナル 0 は存在確認のみ）が成功 → 起動時刻トークン不一致なら pid 再利用で
//      dead、ゾンビなら dead、それ以外 active。
//   4. ESRCH（プロセス無し）→ dead。EPERM（別ユーザー所有）→ トークン／ゾンビ確認で判定。他 → unknown。
async function getRuntimeStatusPathState(
  statusPath: string,
  sessionId: string,
): Promise<RuntimeStatusState> {
  const status = await readRuntimeStatus(statusPath);
  if (!status) {
    // Distinguish genuine absence (ENOENT) from an unreadable, corrupt, or
    // newer-schema record so callers that allow work on 'missing' stay
    // fail-closed whenever a record file exists or cannot be inspected.
    // （本当に存在しない（ENOENT）場合と、読めない・破損・新しいスキーマの記録とを区別する。
    //   'missing' なら作業を許す呼び出し側が、記録ファイルが存在する・検査できない場合には常に
    //   フェイルクローズになるようにするため。）
    try {
      await fs.lstat(statusPath);
      return 'unknown';
    } catch (error) {
      return isNodeError(error) && error.code === 'ENOENT'
        ? 'missing'
        : 'unknown';
    }
  }
  if (status.sessionId.toLowerCase() !== sessionId.toLowerCase()) {
    return 'unknown';
  }

  if (status.hostname !== os.hostname()) {
    return 'unknown';
  }

  // A PID number and its proc_start token only identify a process within the
  // namespace that assigned them. A record written in a different PID
  // namespace (host + devcontainer with a mounted home, sibling CI containers)
  // names a PID that resolves to nothing — or to a different process — here,
  // so comparing proc_start would judge a live foreign session 'dead' and let
  // its worktree be taken over or deleted. 'unknown' is the safe direction:
  // isSessionRuntimeActive treats it as active. Records without pid_ns (older
  // writers, non-Linux) fall through to the proc_start comparison below.
  //
  // 日本語
  // PID 番号とその proc_start トークンは、それらを割り当てた名前空間の中でしかプロセスを識別できない。
  // 別の PID 名前空間（ホストとホームをマウントした devcontainer、兄弟の CI コンテナ）で書かれた記録は、
  // ここでは何も指さない（あるいは別プロセスを指す）PID を名指ししているので、proc_start を比較すると
  // 生きている外部セッションを 'dead' と判定し、その worktree を乗っ取られたり削除されたりしうる。
  // 'unknown' が安全な方向: isSessionRuntimeActive はそれを稼働中として扱う。pid_ns を持たない記録
  // （古い書き手、Linux 以外）は下の proc_start 比較に進む。
  if (status.pidNs !== null && status.pidNs !== readPidNamespaceId()) {
    return 'unknown';
  }

  const procStartMatches = (): boolean => {
    if (status.procStart === null) return true;
    const current = readProcStartToken(status.pid);
    // An unreadable token degrades to plain liveness rather than declaring a
    // live session dead; within the same PID namespace (guaranteed by the
    // pid_ns guard above), only a readable mismatch proves the PID was reused.
    // （トークンが読めない場合は、生きているセッションを死んだと宣言するのではなく単純な生存確認に
    //   格下げする。同じ PID 名前空間内では（上の pid_ns ガードで保証）、読めたうえでの不一致だけが
    //   PID の再利用を証明する。）
    return current === null || current === status.procStart;
  };

  try {
    process.kill(status.pid, 0);
    if (!procStartMatches()) {
      // The PID was recycled by an unrelated process after this record was
      // written. Liveness alone cannot distinguish that from the original
      // session (#14288).
      // （この記録が書かれた後で、PID が無関係なプロセスに再利用された。生存確認だけでは
      //   元のセッションと区別できない（#14288）。）
      return 'dead';
    }
    // A zombie answers `kill(pid, 0)` — the pid still occupies a process-table
    // slot — but the process has exited and will never act again. Reporting
    // it as 'active' keeps a dead session listed as live for as long as its
    // parent stays around unreaped, which is how a 48-day-old `[node]
    // <defunct>` was read back as an active session (#14288).
    // （ゾンビも `kill(pid, 0)` に応答する ── pid はまだプロセステーブルの枠を占めている ── が、
    //   プロセスは終了しており二度と動かない。それを 'active' と報告すると、親が回収しないまま
    //   居残る限り死んだセッションが稼働中として表示され続ける。実際に 48 日前の
    //   `[node] <defunct>` が稼働中のセッションとして読み戻された（#14288）。）
    return isZombie(status.pid) ? 'dead' : 'active';
  } catch (error) {
    if (isNodeError(error) && error.code === 'ESRCH') {
      return 'dead';
    }
    if (isNodeError(error) && error.code === 'EPERM') {
      // Owned by another user. The kernel permission-checks signal 0
      // regardless of the target's state, so a cross-user zombie lands here
      // too and needs the same exclusion.
      // （別ユーザーの所有。カーネルは対象の状態にかかわらずシグナル 0 の権限を検査するので、
      //   別ユーザーのゾンビもここに来るため、同じ除外が必要。）
      return !procStartMatches() || isZombie(status.pid) ? 'dead' : 'active';
    }
    // Any other errno establishes nothing about the pid, and folding it into
    // 'dead' would be the destructive direction: it feeds
    // `sawDeadRuntimeStatus` and can flip the aggregate to 'inactive' for a
    // session that is in fact alive.
    // （その他の errno は pid について何も確定しない。それを 'dead' に含めるのは破壊的な方向:
    //   `sawDeadRuntimeStatus` に入り、実際には生きているセッションの集約結果を 'inactive' に
    //   反転させうる。）
    return 'unknown';
  }
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((value) => path.resolve(value)))];
}

// 【補足】restoreWorktreeContext() の戻り値。
export interface WorktreeRestoreResult {
  /**
   * When non-null, the worktree directory is still alive — callers should
   * surface this one-line context message so the model continues using
   * the worktree path for file operations after a `--resume`.
   *
   * Each entry point chooses its own injection mechanism:
   * - TUI: `historyManager.addItem({ type: INFO, text })`
   * - Headless: prepend as a `<system-reminder>` block to the user prompt
   * - ACP: emit as a `system` message and prepend to the next prompt
   *
   * 日本語
   * null でない場合、worktree ディレクトリはまだ生きている ── 呼び出し側はこの 1 行の文脈
   * メッセージを提示し、`--resume` 後もモデルがファイル操作に worktree のパスを使い続けるようにすること。
   *
   * 注入方法は各エントリポイントが選ぶ:
   * - TUI: `historyManager.addItem({ type: INFO, text })`
   * - ヘッドレス: ユーザープロンプトの先頭に `<system-reminder>` ブロックとして付加
   * - ACP: `system` メッセージとして送出し、次のプロンプトの先頭に付加
   */
  contextMessage: string | null;
  /** Active worktree session, or null when no sidecar / sidecar was stale. （アクティブな worktree セッション。サイドカーが無い／古かった場合は null。） */
  session: WorktreeSession | null;
}

/**
 * Reads the WorktreeSession sidecar for the current session, validates
 * that the worktree directory still exists on disk, and either:
 *
 * - returns a context message + the live session, or
 * - deletes the stale sidecar and returns nulls.
 *
 * "Stale" cases produce sidecar cleanup so future `--resume` calls
 * don't keep tripping on the same broken state:
 * 1. ENOENT-followed-by-malformed-JSON (handled inside readWorktreeSession,
 *    which returns null without throwing for parse errors).
 * 2. The worktree directory referenced by a valid sidecar no longer exists.
 * 3. The sidecar exists but `readWorktreeSession` threw a non-ENOENT I/O
 *    error (e.g. permission, EIO) — we still attempt cleanup so the next
 *    resume isn't stuck reading the same broken file.
 *
 * A missing worktree marker is NOT stale: the sidecar passed the
 * containment check, so the binding is healed (the marker is re-created
 * for the resuming session) and the restore proceeds. Restore is refused
 * only when a present marker names a different session.
 *
 * A sidecar carrying `supersededBy` is refused the same way but deliberately
 * NOT cleared: a worktree reset moved ownership of that checkout to the
 * replacement session, and the daemon's reset route still reads this sidecar's
 * `supersededBy` to redirect and to classify an interrupted transfer. Restoring
 * here would point a live session at a checkout another session owns.
 *
 * Shared by TUI / headless / ACP entry points so all three behave
 * consistently on `--resume`. Failures are logged via the supplied
 * `onWarn` callback but never thrown — worktree restore is best-effort,
 * the session itself must still load.
 *
 * 日本語
 * 現在のセッションの WorktreeSession サイドカーを読み、worktree ディレクトリがまだディスク上に
 * 存在することを検証して、次のどちらかを行う:
 *
 * - 文脈メッセージと生きているセッションを返す、または
 * - 古いサイドカーを削除して null を返す。
 *
 * 「古い（stale）」ケースではサイドカーを掃除し、以後の `--resume` が同じ壊れた状態に
 * つまずき続けないようにする:
 * 1. ENOENT に続く不正な JSON（readWorktreeSession の中で処理され、解析エラーでは
 *    例外を投げずに null を返す）。
 * 2. 有効なサイドカーが参照する worktree ディレクトリがもう存在しない。
 * 3. サイドカーは存在するが、`readWorktreeSession` が ENOENT 以外の I/O エラー（権限、EIO 等）を
 *    投げた ── 次の再開が同じ壊れたファイルの読み取りで詰まらないよう、それでも掃除を試みる。
 *
 * worktree マーカーが無いことは古さに当たらない: サイドカーは封じ込め検査を通過しているので、
 * 紐付けを修復し（再開するセッション用にマーカーを作り直す）、復元を進める。復元を拒否するのは、
 * 存在するマーカーが別のセッションを名指ししている場合だけ。
 *
 * `supersededBy` を持つサイドカーも同様に拒否するが、意図的に消去「しない」: worktree の
 * リセットによってそのチェックアウトの所有権は後継セッションに移っており、デーモンのリセット
 * ルートはリダイレクトと中断された移譲の分類のために、まだこのサイドカーの `supersededBy` を読む。
 * ここで復元すると、生きているセッションを別セッションが所有するチェックアウトに向けてしまう。
 *
 * TUI／ヘッドレス／ACP のエントリポイントで共有され、3 つとも `--resume` で一貫して振る舞う。
 * 失敗は渡された `onWarn` コールバックで記録されるが、決して例外は投げない ── worktree の復元は
 * ベストエフォートであり、セッション自体は必ず読み込まれねばならない。
 * 【補足】引数: sidecarPath=サイドカーのパス、onWarn=警告の受け取り先、expectedSessionId=
 * マーカーと照合するセッション ID（省略時は所有権チェックをしない）、worktreeRoot=設定 `worktree.root`。
 */
export async function restoreWorktreeContext(
  sidecarPath: string,
  onWarn?: (error: unknown) => void,
  expectedSessionId?: string,
  worktreeRoot?: string,
): Promise<WorktreeRestoreResult> {
  let session: WorktreeSession | null = null;
  try {
    session = await readWorktreeSession(sidecarPath);
  } catch (error) {
    onWarn?.(error);
    if (error instanceof WorktreeSessionReadInconclusiveError) {
      // A concurrent atomic rewrite kept the sidecar's identity unstable
      // across both read attempts. The document on disk is complete, not
      // corrupt — preserve it for the next resume.
      // （並行するアトミックな書き換えで、2 回の読み取り試行のどちらでもサイドカーの同一性が
      //   不安定だった。ディスク上の文書は破損ではなく完全なもの ── 次の再開のために保持する。）
      return { contextMessage: null, session: null };
    }
    // Sidecar exists but we can't read it (permission, EIO, …). Try to
    // clear it so subsequent --resume calls don't keep hitting the same
    // error. If the clear also fails, surface that too but don't throw.
    // （サイドカーは存在するが読めない（権限、EIO、…）。以後の --resume が同じエラーに当たり
    //   続けないよう消去を試みる。消去も失敗したらそれも通知するが、例外は投げない。）
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (clearErr) {
      onWarn?.(clearErr);
    }
    return { contextMessage: null, session: null };
  }
  if (!session) {
    // readWorktreeSession returned null. This is either ENOENT (no
    // sidecar, common) or a malformed-JSON / shape-mismatch case. The
    // latter is also worth cleaning up so the same file doesn't bounce
    // off every resume forever. Best-effort: skip cleanup if the file
    // genuinely doesn't exist (clearWorktreeSession is already a
    // ENOENT-tolerant no-op so this is safe to call unconditionally).
    // （readWorktreeSession が null を返した。ENOENT（サイドカー無し、よくある）か、不正な JSON／
    //   形状不一致のどちらか。後者も、同じファイルがすべての再開で跳ね返され続けないよう掃除する
    //   価値がある。ベストエフォート: ファイルが本当に無ければ掃除は不要だが、clearWorktreeSession は
    //   既に ENOENT を許容して何もしないので、無条件に呼んでも安全。）
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (clearErr) {
      onWarn?.(clearErr);
    }
    return { contextMessage: null, session: null };
  }

  if (session.supersededBy !== undefined) {
    // A worktree reset moved ownership of this checkout to
    // `session.supersededBy`. Refuse the restore — resuming here would direct
    // a live session into a worktree another session now owns — but leave the
    // sidecar alone: the daemon's reset route still reads this link to
    // redirect and to classify an interrupted transfer.
    // （worktree のリセットで、このチェックアウトの所有権は `session.supersededBy` に移った。
    //   復元は拒否する ── ここで再開すると、生きているセッションを別セッションが今所有する worktree に
    //   向けてしまう ── が、サイドカーはそのまま残す: デーモンのリセットルートは、リダイレクトと
    //   中断された移譲の分類のために、まだこのリンクを読む。）
    onWarn?.(
      new Error(
        `worktree session was superseded by ${session.supersededBy}; ` +
          `not restoring its worktree context.`,
      ),
    );
    return { contextMessage: null, session: null };
  }

  // Structural sanity check: the worktreePath MUST live under
  // `<originalCwd>/<worktree.root>` (default `<originalCwd>/.qwen/worktrees`).
  // Schema validation (readWorktreeSession) already ensures the fields are
  // strings, but a manually-edited or copy-pasted sidecar could still point
  // worktreePath at an arbitrary existing directory — the model would then be
  // directed to operate there. Restrict to the Qwen-managed worktrees subtree
  // so a tampered sidecar can't redirect file operations to /etc, ~/, etc.
  // (PR #4174 review #3256839787.)
  //
  // 日本語
  // 構造的な健全性チェック: worktreePath は `<originalCwd>/<worktree.root>`
  // （既定は `<originalCwd>/.qwen/worktrees`）の配下に「なければならない」。スキーマ検証
  // （readWorktreeSession）でフィールドが文字列であることは保証されているが、手編集やコピーされた
  // サイドカーは worktreePath を任意の既存ディレクトリに向けられ、モデルはそこで作業するよう誘導されて
  // しまう。Qwen が管理する worktree のサブツリーに限定することで、改ざんされたサイドカーがファイル
  // 操作を /etc や ~/ などへ向け直せないようにする。（PR #4174 のレビュー #3256839787。）
  let parsedRoot: ParsedWorktreeRoot;
  try {
    parsedRoot = parseWorktreeRoot(worktreeRoot);
  } catch (error) {
    // An invalid worktree.root setting must not destroy a valid sidecar, and
    // the refusal must surface visibly (WorktreeRestoreRefusedError) rather
    // than disappearing into debug logs.
    // （不正な worktree.root 設定が有効なサイドカーを破壊してはならず、拒否はデバッグログに
    //   埋もれるのではなく目に見える形（WorktreeRestoreRefusedError）で示さねばならない。）
    const reason = error instanceof Error ? error.message : String(error);
    onWarn?.(
      new WorktreeRestoreRefusedError(
        `Cannot restore worktree "${session.slug}" because worktree.root is invalid (${reason}); the sidecar was preserved.`,
        { cause: error },
      ),
    );
    return { contextMessage: null, session: null };
  }
  // 【補足】ここから封じ込め判定の準備: `..` セグメントの有無、期待される親ディレクトリ、
  // 大文字小文字を区別しない OS（Windows/macOS）での比較用正規化、worktree.root 自体の安全性検証。
  const hasParentTraversalSegment = (value: string) =>
    value.split(/[/\\]/).includes('..');
  const expectedParent = path.join(session.originalCwd, ...parsedRoot.segments);
  const foldsCase =
    process.platform === 'win32' || process.platform === 'darwin';
  const normalizeForContainment = (value: string) =>
    foldsCase ? value.toLowerCase() : value;
  let rootContainmentError: unknown;
  if (
    path.isAbsolute(session.originalCwd) &&
    !hasParentTraversalSegment(session.originalCwd)
  ) {
    try {
      assertWorktreeRootContainmentSync(
        session.originalCwd,
        expectedParent,
        parsedRoot,
        path.join(session.originalCwd, '.git'),
      );
    } catch (error) {
      rootContainmentError = error;
    }
  }
  const isStrictlyInsideDir = (candidate: string, parent: string): boolean => {
    const rel = path.relative(parent, candidate);
    return (
      rel.length > 0 &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel)
    );
  };
  const realExpectedParent = normalizeForContainment(
    resolveExistingOrAncestor(expectedParent),
  );
  const realWorktree = normalizeForContainment(
    resolveExistingOrAncestor(session.worktreePath),
  );
  const pathsWellFormed =
    path.isAbsolute(session.originalCwd) &&
    path.isAbsolute(session.worktreePath) &&
    !hasParentTraversalSegment(session.originalCwd) &&
    !hasParentTraversalSegment(session.worktreePath);
  const isContained =
    rootContainmentError === undefined &&
    pathsWellFormed &&
    isStrictlyInsideDir(realWorktree, realExpectedParent);
  if (!isContained) {
    if (rootContainmentError !== undefined) {
      // Containment failed because the configured worktree root itself is
      // unsafe (e.g. symlink escaping the repo) — refuse visibly without
      // destroying the sidecar.
      // （設定された worktree ルート自体が安全でない（例: リポジトリ外へ抜けるシンボリックリンク）
      //   ために封じ込めに失敗した ── サイドカーを壊さずに、目に見える形で拒否する。）
      const reason =
        rootContainmentError instanceof Error
          ? rootContainmentError.message
          : String(rootContainmentError);
      onWarn?.(
        new WorktreeRestoreRefusedError(
          `Cannot restore worktree "${session.slug}" because worktree.root failed containment (${reason}); the sidecar was preserved.`,
          { cause: rootContainmentError },
        ),
      );
      return { contextMessage: null, session: null };
    }
    // Check whether the sidecar belongs to a previous managed root (the
    // default `.qwen/worktrees` or a real linked git worktree inside
    // `originalCwd`). Changing `worktree.root` must fail closed WITHOUT
    // destroying the sidecar so reverting `worktree.root` can still recover
    // the binding.
    // （サイドカーが以前の管理ルート（既定の `.qwen/worktrees`、または `originalCwd` 内の実際の
    //   リンクされた git worktree）に属するかを確認する。`worktree.root` を変更した場合は、サイドカーを
    //   壊さずにフェイルクローズしなければならない。そうすれば `worktree.root` を元に戻すことで
    //   紐付けを回復できる。）
    // 【補足】どちらにも当たらなければ「改ざん」とみなしてサイドカーを消去する。
    let fromPriorManagedRoot = false;
    if (pathsWellFormed) {
      if (!parsedRoot.isDefault) {
        const defaultParent = path.join(
          session.originalCwd,
          ...DEFAULT_WORKTREE_ROOT_SEGMENTS,
        );
        const realDefaultParent = normalizeForContainment(
          resolveExistingOrAncestor(defaultParent),
        );
        if (isStrictlyInsideDir(realWorktree, realDefaultParent)) {
          fromPriorManagedRoot = true;
        }
      }
      if (!fromPriorManagedRoot) {
        try {
          const realOrig = normalizeForContainment(
            resolveExistingOrAncestor(session.originalCwd),
          );
          const realGitDir = normalizeForContainment(
            resolveExistingOrAncestor(path.join(session.originalCwd, '.git')),
          );
          const wtGitStat = nodeFs.lstatSync(
            path.join(session.worktreePath, '.git'),
          );
          if (
            wtGitStat.isFile() &&
            isStrictlyInsideDir(realWorktree, realOrig) &&
            !isStrictlyInsideDir(realWorktree, realGitDir) &&
            realWorktree !== realGitDir
          ) {
            fromPriorManagedRoot = true;
          }
        } catch {
          // Not an existing linked worktree under originalCwd.
          // （originalCwd 配下の既存のリンクされた worktree ではない。）
        }
      }
    }
    if (fromPriorManagedRoot) {
      onWarn?.(
        new WorktreeRestoreRefusedError(
          `Worktree "${session.slug}" at ${session.worktreePath} is outside the configured worktree.root "${parsedRoot.normalized}"; the sidecar was preserved. Revert worktree.root or remove the checkout manually.`,
        ),
      );
      return { contextMessage: null, session: null };
    }
    onWarn?.(
      new Error(
        `worktreePath ${session.worktreePath} is outside ${expectedParent}; ` +
          `treating sidecar as tampered and clearing.`,
      ),
    );
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (error) {
      onWarn?.(error);
    }
    return { contextMessage: null, session: null };
  }

  if (session.worktreeRemoved !== undefined) {
    // A present directory does not complete a retained removal. Only the
    // owned snapshot-restore operation may decide whether it can bind again.
    // （ディレクトリが存在しても、保持された削除が完了したことにはならない。再び紐付けられるかを
    //   決めてよいのは、所有するスナップショット復元操作だけ。）
    onWarn?.(
      new WorktreeRestoreRefusedError(
        'This worktree has a retained-removal binding. ' +
          'Restore its snapshot before resuming work; the sidecar was preserved.',
      ),
    );
    return { contextMessage: null, session: null };
  }

  let worktreeAlive = false;
  try {
    const stat = await fs.stat(session.worktreePath);
    worktreeAlive = stat.isDirectory();
  } catch {
    worktreeAlive = false;
  }

  if (!worktreeAlive) {
    try {
      await clearWorktreeSession(sidecarPath);
    } catch (error) {
      onWarn?.(error);
    }
    return { contextMessage: null, session: null };
  }

  if (expectedSessionId !== undefined) {
    // Read-side ownership check deliberately uses the LENIENT marker
    // reader: the publisher's link-then-unlink leaves complete, fsync'd
    // content at nlink 2 inside every publish window and permanently after
    // a crash, and the strict reader reports that residue as invalid —
    // which would make a legitimate owner's --resume silently lose its
    // worktree binding on every attempt. The strict readers stay on the
    // write paths (the heal below re-verifies through them).
    // （読み取り側の所有権チェックは意図的に「寛容な」マーカー読み取りを使う: 公開側の
    //   リンクしてから削除する方式は、公開期間中は毎回、クラッシュ後は恒久的に、完全で fsync 済みの
    //   内容を nlink 2 で残す。厳格な読み取りはその残留物を不正と報告するので、正当な所有者の
    //   --resume が毎回黙って worktree の紐付けを失うことになる。厳格な読み取りは書き込み経路に
    //   残している（下の修復はそれを通して再検証する）。）
    const markerOwner = await readWorktreeSessionMarker(session.worktreePath);
    if (markerOwner === null) {
      // No readable marker (pre-guard worktree, `git clean -xdf`, a failed
      // publish): the sidecar already passed the containment check above,
      // so heal the binding by re-creating the marker for this session and
      // continue the restore. writeWorktreeSessionMarker refuses a marker
      // that names a different session, so a stale read cannot clobber a
      // foreign owner here.
      // （読めるマーカーが無い（ガード導入前の worktree、`git clean -xdf`、公開の失敗）: サイドカーは
      //   上の封じ込め検査を既に通過しているので、このセッション用にマーカーを作り直して紐付けを修復し、
      //   復元を続ける。writeWorktreeSessionMarker は別セッションを名指すマーカーを拒否するので、
      //   古い読み取りがここで他の所有者を上書きすることはない。）
      try {
        await writeWorktreeSessionMarker(
          session.worktreePath,
          expectedSessionId,
        );
      } catch (error) {
        onWarn?.(
          new WorktreeRestoreRefusedError(
            `Worktree marker could not be restored for session ` +
              `${expectedSessionId}; refusing restore and preserving sidecar.`,
            { cause: error },
          ),
        );
        return { contextMessage: null, session: null };
      }
    } else if (markerOwner !== expectedSessionId) {
      onWarn?.(
        new WorktreeRestoreRefusedError(
          `Worktree marker owner ${stripAnsiAndControl(markerOwner)} does ` +
            `not match session ${expectedSessionId}; refusing restore and ` +
            `preserving sidecar.`,
        ),
      );
      return { contextMessage: null, session: null };
    }
  }

  // '' is the detached managed-worktree convention: no branch to name.
  // （'' は detached な管理 worktree の慣例: 名前を示すブランチが無い。）
  // 【補足】返す contextMessage は英語のままモデルに渡され、以後のファイル操作をこのパスで行うよう促す。
  const branchFragment = session.worktreeBranch
    ? `(branch: ${session.worktreeBranch})`
    : '(detached HEAD)';
  return {
    session,
    contextMessage:
      `[Resumed] Active worktree: "${session.slug}" at ${session.worktreePath} ` +
      `${branchFragment}. Continue using this path for all file operations.`,
  };
}
