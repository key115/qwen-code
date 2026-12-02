/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import { managedSessionResourceRoot } from '../utils/sessionStorageUtils.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import {
  assertManagedBranchRecord,
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionKey,
} from './managed-session-records.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';

// 【補足】このファイルの役割: マネージドセッションの resource（ジャーナルから durable ref で参照される
// バイト列）をローカルファイルシステムに保存・読み出す実装（LocalManagedSessionResourceStore）と、
// チェックポイントイベントの分類（readManagedBranchCheckpoint）を提供する。
// 保存先は <runtimeBaseDir>/resources/<sessionId>/<kind>/<resourceId> という構造
// （ルートは utils/sessionStorageUtils.ts の managedSessionResourceRoot() が決める）。
// セキュリティ上の重点: シンボリックリンクの差し替え（TOCTOU 攻撃）でセッション外へ書き込んだり
// 外部ファイルを読まされたりしないよう、lstat・no-follow open・dev/ino の照合を多重に行う。
// 耐障害性の重点: 一時ファイル → fsync → rename/link → ディレクトリ fsync の順で原子的に公開する。
// 主な利用元: managed-session-assembly.ts、local-managed-session-writer.ts、
// managed-session-authority.ts、packages/core/src/config/config.ts。

export const MANAGED_SESSION_RESOURCE_LIMITS = Object.freeze({
  /**
   * A runaway guard rather than a retention policy: retention is the
   * checkpoint/compaction work, but no single publish may fill the disk on
   * its own.
   *
   * 日本語
   * 保持ポリシーではなく暴走防止のガード。保持（retention）はチェックポイント/圧縮処理の担当だが、
   * 1 回の publish だけでディスクを埋め尽くすことは許さない（上限 64 MiB）。
   */
  maxResourceBytes: 64 * 1024 * 1024,
} as const);

/**
 * Session-owned resource storage. Event payloads carry a `DurableRef` rather
 * than inline content, so without a store the log can only reference bytes
 * that exist nowhere.
 *
 * This covers publish and read for one session's private resources. Retention,
 * orphan reclamation, pins and workspace-owned resources are separate concerns
 * that need the reference-closure ledger, and are deliberately absent.
 *
 * 日本語
 * セッション所有の resource ストレージ。イベントのペイロードは内容をインラインで持たず `DurableRef` を
 * 持つので、ストアが無ければログはどこにも存在しないバイト列を参照することしかできない。
 *
 * ここが扱うのは 1 セッションの非公開 resource の publish と read だけ。保持（retention）、
 * 孤立 resource の回収、ピン留め、ワークスペース所有の resource は、参照閉包台帳
 * （reference-closure ledger）を必要とする別の関心事であり、意図的に含めていない。
 * 【補足】コンストラクタは private で、static create() 経由でのみ生成する（ファクトリメソッド）。
 */
export class LocalManagedSessionResourceStore
  implements ManagedSessionResourceStore
{
  private constructor(
    private readonly root: string,
    private readonly sessionKey: ManagedSessionKey,
  ) {}

  /**
   * Resources live beside the session under the controlled runtime base
   * directory. The system temp directory is never used, so publishing can
   * rename within one filesystem.
   *
   * 日本語
   * resource は、管理下のランタイム基準ディレクトリ配下でセッションの隣に置かれる。システムの一時
   * ディレクトリは決して使わないので、publish は同一ファイルシステム内での rename で済む
   * （rename が原子的であるためには同一ファイルシステムである必要がある）。
   */
  static create(options: {
    runtimeBaseDir: string;
    sessionKey: ManagedSessionKey;
  }): LocalManagedSessionResourceStore {
    return new LocalManagedSessionResourceStore(
      managedSessionResourceRoot(
        options.runtimeBaseDir,
        options.sessionKey.sessionId,
      ),
      options.sessionKey,
    );
  }

  get sessionRoot(): string {
    return this.root;
  }

  /**
   * Writes the bytes to a controlled temporary file, hashes while writing,
   * syncs, then publishes atomically and syncs the containing directory. The
   * returned ref is only safe to reference from a transaction after this
   * resolves.
   *
   * 日本語
   * バイト列を管理下の一時ファイルに書き込み（書きながらハッシュを計算）、sync してから原子的に公開し、
   * 親ディレクトリも sync する。返された ref をトランザクションから参照してよいのは、この Promise が
   * resolve した後だけ。
   * 【補足】ジャーナル snapshot 用の kind はここでは拒否し、publishJournalSnapshot() を使わせる。
   * resourceId 省略時は randomUUID() で新規 ID を作る。
   */
  async publish(
    kind: string,
    bytes: Buffer,
    resourceId?: string,
  ): Promise<ManagedSessionDurableRef> {
    if (
      kind === 'managed-local-journal-snapshot' ||
      kind === 'managed-local-journal-snapshot-page'
    ) {
      throw new ManagedSessionRecordError(
        'Native snapshot resources use their dedicated publisher.',
      );
    }
    return this.publishBytes(kind, bytes, resourceId ?? randomUUID(), false);
  }

  // 【補足】ジャーナルスナップショット専用の publish。内容の SHA-256 を resourceId にする
  // （内容アドレス方式。同じ内容なら同じ ID になる）ため不変（immutable）として扱う。
  publishJournalSnapshot(
    kind:
      | 'managed-local-journal-snapshot'
      | 'managed-local-journal-snapshot-page',
    bytes: Buffer,
  ): Promise<ManagedSessionDurableRef> {
    return this.publishBytes(
      kind,
      bytes,
      createHash('sha256').update(bytes).digest('hex'),
      true,
    );
  }

  // 【補足】publish の共通本体。手順:
  //   1. kind と resourceId がパス区切りを含まない単一セグメントか検証し、サイズ上限を確認。
  //   2. 親・セッションルート・kind ディレクトリを 0700 の実ディレクトリとして用意。
  //   3. immutable で既に同じ target があれば、read() で内容を検証して既存 ref を返す（冪等）。
  //   4. 一時ファイル（通常は '.<id>.pending'、immutable は '.<id>.<uuid>.pending'）を排他作成（'wx'）して
  //      書き込み → fsync → stat で dev/ino を記録。
  //   5. immutable は link（既存なら EEXIST → 既存を検証して返す）、それ以外は rename で公開。
  //   6. 公開後に kind ディレクトリと target が事前確認したもの・書いたものと同一（dev/ino）か検証。
  //   7. ディレクトリを fsync。失敗時は pending を削除して例外を再送出する。
  private async publishBytes(
    kind: string,
    bytes: Buffer,
    resourceId: string,
    immutable: boolean,
  ): Promise<ManagedSessionDurableRef> {
    const safeKind = assertPathSegment(kind, 'kind');
    // A client-chosen resourceId (worker delivery republish) must be a single
    // path segment too: assertManagedSessionStableId upstream allows '/' and
    // '..', so without this the id escapes the kind directory in the join
    // below while read() would later refuse the same ref.
    //
    // 日本語
    // クライアントが選んだ resourceId（ワーカー配送の再公開）も単一のパスセグメントでなければならない。
    // 上流の assertManagedSessionStableId は '/' や '..' を許すため、これが無いと下の join で ID が
    // kind ディレクトリの外へ抜け出してしまい（パストラバーサル）、しかも read() は後で同じ ref を拒否する。
    const safeResourceId = assertPathSegment(resourceId, 'resourceId');
    if (bytes.byteLength > MANAGED_SESSION_RESOURCE_LIMITS.maxResourceBytes) {
      throw new ManagedSessionRecordError(
        `${safeKind} is ${bytes.byteLength} bytes where ${MANAGED_SESSION_RESOURCE_LIMITS.maxResourceBytes} is the maximum.`,
      );
    }
    const directory = path.join(this.root, safeKind);
    const pending = path.join(
      directory,
      immutable
        ? `.${safeResourceId}.${randomUUID()}.pending`
        : `.${safeResourceId}.pending`,
    );

    const target = path.join(directory, safeResourceId);
    await ensurePrivateDirectory(path.dirname(this.root));
    await ensurePrivateDirectory(this.root);
    const checkedDirectory = await ensurePrivateDirectory(directory);

    const resourceRef: ManagedSessionDurableRef = {
      resourceId: safeResourceId,
      kind: safeKind,
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: immutable
        ? safeResourceId
        : createHash('sha256').update(bytes).digest('hex'),
    };
    if (immutable && (await lstatOrUndefined(target))) {
      await this.read(resourceRef);
      await syncDirectory(directory);
      return resourceRef;
    }
    const handle = await open(pending, 'wx', 0o600);
    let written: { dev: number; ino: number };
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      written = await handle.stat();
    } catch (cause) {
      await handle.close();
      await unlink(pending).catch(() => undefined);
      throw cause;
    }
    await handle.close();

    try {
      if (immutable) {
        try {
          await link(pending, target);
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
          await this.read(resourceRef);
          await unlink(pending);
          await syncDirectory(directory);
          return resourceRef;
        }
        await unlink(pending);
      } else {
        await rename(pending, target);
      }
      // The directory checks above and this rename are path-based, and Node
      // has no `openat`, so a swap between them can land the bytes outside the
      // session tree. These checks refuse a publish whose entry is no longer
      // the file this call wrote, or whose kind directory is no longer the
      // directory that was checked — including the case where the swapped
      // symlink is still in place, which a target-only check resolves through
      // and compares the outside file to itself. A swap reverted before the
      // checks still escapes, so this narrows the window rather than proving
      // containment.
      //
      // 日本語
      // 上のディレクトリ確認とこの rename はパスベースであり、Node には `openat` が無いので、
      // その間に差し替えが起きるとバイト列がセッションツリーの外に置かれ得る。ここでの確認は、
      // エントリがもはやこの呼び出しで書いたファイルでない場合や、kind ディレクトリが確認済みの
      // ディレクトリでなくなっている場合に publish を拒否する。差し替えたシンボリックリンクがまだ残っている
      // ケース（target だけの確認だとリンクを辿って外部ファイルを自分自身と比較してしまう）も含む。
      // 確認の前に差し替えが元に戻されれば依然すり抜けるので、これは封じ込めの証明ではなく
      // 危険な時間窓を狭めるもの。
      const destination = await lstatOrUndefined(directory);
      const published = await lstatOrUndefined(target);
      if (
        destination === undefined ||
        destination.isSymbolicLink() ||
        !destination.isDirectory() ||
        destination.dev !== checkedDirectory.dev ||
        destination.ino !== checkedDirectory.ino ||
        published === undefined ||
        !published.isFile() ||
        published.dev !== written.dev ||
        published.ino !== written.ino
      ) {
        throw new ManagedSessionRecordError(
          `resource ${resourceId} was not published inside its session directory.`,
        );
      }
      await syncDirectory(directory);
    } catch (cause) {
      await unlink(pending).catch(() => undefined);
      throw cause;
    }

    return resourceRef;
  }

  /**
   * Reads a ref this session owns, verifying length and digest. A ref that
   * does not resolve to the recorded content is a failure, not a cache miss.
   *
   * 日本語
   * このセッションが所有する ref を読み、長さとダイジェストを検証する。記録された内容に解決できない
   * ref は「キャッシュミス」ではなく失敗（例外）として扱う。
   * 【補足】検証の段階: 祖先ディレクトリが実ディレクトリか → 末端が通常ファイルかとサイズ一致 →
   * no-follow で open → open 後の stat でサイズ再確認 → 読み込み長さと SHA-256 ダイジェストの照合。
   */
  async read(ref: ManagedSessionDurableRef): Promise<Buffer> {
    const target = path.join(
      this.root,
      assertPathSegment(ref.kind, 'kind'),
      assertPathSegment(ref.resourceId, 'resourceId'),
    );
    // Opening the leaf without following it only helps when the directories
    // above it are real: a symlinked kind directory redirects the same open to
    // an outside copy that passes the digest check.
    // 末端をリンクを辿らずに open するのは、その上のディレクトリが本物である場合にしか役に立たない。
    // kind ディレクトリがシンボリックリンクだと、同じ open がダイジェスト検証を通る外部のコピーへ向けられてしまう。
    try {
      for (const directory of [
        path.dirname(this.root),
        this.root,
        path.dirname(target),
      ]) {
        const ancestor = await lstat(directory);
        if (ancestor.isSymbolicLink() || !ancestor.isDirectory()) {
          throw new ManagedSessionRecordError(
            `session resource directory is not private: ${directory} is not a real directory.`,
          );
        }
      }
    } catch (cause) {
      if (cause instanceof ManagedSessionRecordError) throw cause;
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ManagedSessionRecordError(
          `resource ${ref.resourceId} is not present for session ${this.sessionKey.sessionId}.`,
        );
      }
      throw cause;
    }
    let bytes: Buffer;
    let size: number;
    try {
      // A symlink here redirects the read outside the session's tree, so the
      // leaf must be a regular file before its bytes are trusted.
      // ここにシンボリックリンクがあると読み込みがセッションツリー外へ向けられるので、
      // バイト列を信頼する前に末端が通常ファイルであることを確認する。
      const stat = await lstat(target);
      if (!stat.isFile()) {
        throw new ManagedSessionRecordError(
          `resource ${ref.resourceId} is not a regular file.`,
        );
      }
      size = stat.size;
    } catch (cause) {
      if (cause instanceof ManagedSessionRecordError) throw cause;
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ManagedSessionRecordError(
          `resource ${ref.resourceId} is not present for session ${this.sessionKey.sessionId}.`,
        );
      }
      throw cause;
    }
    if (size !== ref.byteLength) {
      throw new ManagedSessionRecordError(
        `resource ${ref.resourceId} is ${size} bytes on disk where ${ref.byteLength} was recorded.`,
      );
    }
    let handle: FileHandle;
    try {
      handle = await openNoFollow(target);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ManagedSessionRecordError(
          `resource ${ref.resourceId} is not present for session ${this.sessionKey.sessionId}.`,
        );
      }
      if ((cause as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new ManagedSessionRecordError(
          `resource ${ref.resourceId} is not a regular file.`,
        );
      }
      if (isUnverifiableIdentityError(cause)) {
        throw new ManagedSessionRecordError(
          `resource ${ref.resourceId} could not be identity-verified.`,
        );
      }
      throw cause;
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size !== size) {
        throw new ManagedSessionRecordError(
          `resource ${ref.resourceId} changed while it was being read.`,
        );
      }
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
    if (bytes.byteLength !== ref.byteLength) {
      throw new ManagedSessionRecordError(
        `resource ${ref.resourceId} is ${bytes.byteLength} bytes where ${ref.byteLength} was recorded.`,
      );
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== ref.digest) {
      throw new ManagedSessionRecordError(
        `resource ${ref.resourceId} does not match its recorded digest.`,
      );
    }
    return bytes;
  }
}

/**
 * Classifies a committed checkpoint before recovery trusts it.
 *
 * A historical Managed log recorded branch points as `checkpoint.committed`
 * referencing a whole ChatRecord, so the resource kind is the only thing
 * separating a display record from Harness state. Returning that record is
 * what lets a reader keep showing those branch points without letting one
 * stand in for a resumable state; Harness state is never decoded as a record.
 *
 * 日本語
 * 復旧処理が信頼する前に、コミット済みのチェックポイントを分類する。
 *
 * 過去のマネージドログは、ブランチ点を ChatRecord 全体を参照する `checkpoint.committed` として
 * 記録していたため、表示用レコードとハーネス状態を区別できるのは resource の kind だけである。
 * そのレコードを返すことで、読み手はそのブランチ点を表示し続けられる一方、それを再開可能な状態の
 * 代わりとして扱わせない。ハーネス状態がレコードとしてデコードされることは決してない。
 * 【補足】戻り値: チェックポイント以外のイベントや通常の 'managed-checkpoint' は undefined、
 * 'managed-branch-checkpoint' はそのブランチ ChatRecord。検証内容は、ID の重複なし、
 * coveredSequence が自イベントより前かつコミット済み範囲内、前チェックポイントが存在しその範囲以内、
 * ブランチなら boundary が null で直前のイベントまでをカバーしていること。
 */
export async function readManagedBranchCheckpoint(
  event: ManagedSessionEvent,
  resources: ManagedSessionResourceStore | undefined,
  checkpointSequence: (id: string) => number | undefined,
  committedSequence: number,
): Promise<ChatRecord | undefined> {
  if (event.kind !== 'checkpoint.committed') return undefined;
  if (resources === undefined) {
    throw new ManagedSessionRecordError(
      'a resource store is required to classify checkpoints.',
    );
  }
  const ref = assertManagedSessionDurableRef(
    event.payload['stateRef'],
    'checkpoint state',
  );
  const branch = ref.kind === 'managed-branch-checkpoint';
  if (
    ref.schemaVersion !== 1 ||
    (!branch && ref.kind !== 'managed-checkpoint')
  ) {
    throw new ManagedSessionRecordError('unknown checkpoint state format.');
  }
  const id = event.payload['checkpointId'] as string;
  const covered = event.payload['coveredSequence'] as number;
  const previous = event.payload['previousCheckpointId'] as string | null;
  const previousSequence =
    previous === null ? undefined : checkpointSequence(previous);
  if (
    checkpointSequence(id) !== undefined ||
    covered >= event.sequence ||
    covered > committedSequence ||
    (previous !== null &&
      (previousSequence === undefined || previousSequence > covered))
  ) {
    throw new ManagedSessionRecordError(
      'invalid checkpoint coverage or predecessor.',
    );
  }
  if (
    branch &&
    (event.payload['boundary'] !== null || covered !== event.sequence - 1)
  ) {
    throw new ManagedSessionRecordError(
      'invalid historical branch checkpoint boundary.',
    );
  }
  if (!branch) return undefined;
  const bytes = await resources.read(ref);
  return assertManagedBranchRecord(
    parseManagedSessionRecordJson(bytes.toString('utf8'), ref.byteLength),
    event.sessionKey,
    id,
  );
}

// 【補足】値が空でなく、'.' / '..' でもなく、basename と一致する（= パス区切りを含まない）ことを保証する。
function assertPathSegment(value: string, label: string): string {
  if (value.length === 0) {
    throw new ManagedSessionRecordError(`${label} must not be empty.`);
  }
  if (value !== path.basename(value) || value === '.' || value === '..') {
    throw new ManagedSessionRecordError(
      `${label} must be a single path segment.`,
    );
  }
  return value;
}

/**
 * Creates a directory the session owns with private permissions, refuses
 * anything that is not a real directory, and tightens a pre-existing real
 * directory to 0700 when permitted rather than refusing it. Without the
 * check a pre-existing symlink redirects every resource written through it.
 *
 * 日本語
 * セッション所有のディレクトリを非公開パーミッションで作成し、本物のディレクトリでないものは拒否し、
 * 既存の本物のディレクトリは拒否せずに可能なら 0700 に絞る。この確認が無いと、既存のシンボリックリンクが
 * それを通して書かれるすべての resource を別の場所へ向けてしまう。
 * 【補足】戻り値の dev/ino（デバイス番号と inode 番号）は、publish 後の同一性確認に使う。
 */
async function ensurePrivateDirectory(
  directory: string,
): Promise<{ dev: number; ino: number }> {
  const created = await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ManagedSessionRecordError(
      `session resource directory is not private: ${directory} is not a real directory.`,
    );
  }
  // Directories written by an earlier build carry the process default mode.
  // Tighten them when permitted; a directory owned by another user or on a
  // mount without chmod support stays as it is rather than turning a working
  // publish into a refusal.
  // 以前のビルドで作られたディレクトリはプロセス既定のモードを持つ。可能なら絞る。他ユーザー所有の
  // ディレクトリや chmod 非対応のマウント上のものは、正常に動いている publish を拒否に変えないよう、そのままにする。
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700) {
    await tightenDirectory(directory);
  }
  // `publish` promises a ref that is safe to reference from a transaction
  // once it resolves, so a directory entry has to be durable in its parent
  // before bytes land under it. `publish` calls this once per level, so only
  // the level this call created is new; syncing an existing parent on every
  // publish would add a directory fsync per level for nothing.
  // `publish` は resolve したら ref をトランザクションから参照してよいと約束しているので、バイト列を
  // 置く前にディレクトリエントリが親で永続化されていなければならない。`publish` はこれを階層ごとに 1 回
  // 呼ぶので、新しいのはこの呼び出しが作った階層だけ。publish のたびに既存の親を sync すると、
  // 階層ごとに無駄なディレクトリ fsync が増える。
  // 【補足】mkdir の recursive: true は、新規作成したときだけ作成した最初のパスを返し、既存なら undefined を返す。
  if (created !== undefined) {
    await syncDirectory(path.dirname(directory));
  }
  return { dev: stat.dev, ino: stat.ino };
}

// 【補足】存在しなければ undefined を返す lstat（ENOENT 以外のエラーはそのまま投げる）。
async function lstatOrUndefined(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw cause;
  }
}

/**
 * Tightens a directory the session owns through a no-follow handle. A swap
 * between the lstat gate and this call cannot redirect the permission change
 * to another path. A refused open or chmod leaves the directory as it is so
 * a working publish does not become a refusal.
 *
 * 日本語
 * セッション所有のディレクトリを、リンクを辿らないハンドル経由で絞る（chmod 0700）。lstat による確認と
 * この呼び出しの間に差し替えが起きても、パーミッション変更が別のパスへ向けられることはない。
 * open や chmod が拒否された場合はディレクトリをそのままにし、正常な publish を拒否に変えない。
 * 【補足】O_NOFOLLOW / O_DIRECTORY はプラットフォームによっては未定義なので `?? 0` で無効化する。
 */
async function tightenDirectory(directory: string): Promise<void> {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_DIRECTORY ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(directory, flags);
  } catch {
    return;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isDirectory()) return;
    await handle.chmod(0o700);
  } catch {
    // A refused chmod keeps the pre-change capability.
    // chmod が拒否されても、変更前の状態（動作能力）を維持する。
  } finally {
    await handle.close();
  }
}

// 【補足】ディレクトリを fsync し、その中のエントリ追加（rename/link の結果）をディスクに確定させる。
// これが無いと、電源断などでファイル本体は書けていてもディレクトリエントリが失われることがある。
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    // Windows cannot fsync a directory; tolerate the refusal the same way
    // the writer-lease and deletion-journal stores do.
    // Windows はディレクトリを fsync できない。書き込みリースや削除ジャーナルのストアと同様に、その拒否を許容する。
    await handle.sync();
  } catch (error) {
    if (
      process.platform !== 'win32' ||
      !['EACCES', 'EINVAL', 'EPERM'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    ) {
      throw error;
    }
  } finally {
    await handle.close();
  }
}
