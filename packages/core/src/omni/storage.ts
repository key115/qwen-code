/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni のローカル保存領域 `<project>/.qwen/omni/` を管理する
// OmniObjectStore クラスを提供する。コンテンツアドレス方式（ファイル名 = 内容の sha256）の
// 不変オブジェクトストア、ポリシー呼び出し用の作業ディレクトリ（staging）、失敗した
// 呼び出しの隔離領域（quarantine）を扱う。
// 主な利用元: omni/index.ts（配信パイプライン）、tool-result-media.ts、reactive-degrade.ts、
// memory-recall.ts、policy/model-call-collection.ts、download.ts（prepareOmniDownloadsDir）。
// 掃除は recovery.ts が担当する。
// セキュリティ上の要点: パストラバーサル（"../"）とシンボリックリンクによるリダイレクトを
// 正規表現と lstat で徹底的に拒否し、書き込み時はハッシュを再計算して検証する。

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { hashFileSha256 } from './recognition.js';

/** Result of promoting a file into the content-addressed object store. （ファイルをコンテンツアドレス方式のオブジェクトストアへ昇格した結果） */
export interface PutObjectResult {
  /** Absolute path of the stored object. （格納したオブジェクトの絶対パス） */
  objectPath: string;
  /** True when an identical object already existed (dedup hit). （同一オブジェクトが既に存在した（重複排除ヒット）とき true） */
  deduped: boolean;
}

/** Why a policy invocation's staging directory was quarantined; persisted
 * as `reason.json` beside the failed artifacts for debugging.
 * （ポリシー呼び出しのステージングディレクトリが隔離された理由。デバッグ用に、失敗した
 * 成果物の隣に `reason.json` として保存される。） */
export interface QuarantineReason {
  /** The fixed policy whose invocation failed. （呼び出しが失敗した固定ポリシー） */
  policyId: string;
  /** The media policy tool that ran (or failed to run). （実行された（または実行に失敗した）メディアポリシーツール） */
  toolName: string;
  /** Human-readable failure description. （人間が読める失敗の説明） */
  reason: string;
}

/** Policy invocation IDs are orchestrator-generated 16-hex tokens; anything
 * else (path separators, dots, uppercase) is refused before touching the
 * filesystem so staging/quarantine paths can never escape their area.
 * （ポリシー呼び出し ID はオーケストレーターが生成する 16 桁の 16 進トークン。それ以外
 * （パス区切り、ドット、大文字）はファイルシステムに触れる前に拒否し、staging/quarantine の
 * パスが自分の領域から決して抜け出せないようにする。） */
const INVOCATION_ID_RE = /^[0-9a-f]{16}$/;

/** Object-store extensions are a single dotted alphanumeric component
 * (".jpg", ".m4a", ".bin" — see extensionForMime). Anything else — path
 * separators, dots beyond the leading one — is rejected so an extension
 * can never smuggle traversal segments into an object path.
 * （オブジェクトストアの拡張子は、ドット 1 つ + 英数字の単一要素（".jpg", ".m4a", ".bin" —
 * extensionForMime を参照）。それ以外 — パス区切りや先頭以外のドット — は拒否し、
 * 拡張子経由でオブジェクトパスにトラバーサル要素を紛れ込ませられないようにする。） */
export const OBJECT_EXTENSION_RE = /^\.[A-Za-z0-9]{1,8}$/;

function assertInvocationId(invocationId: string): void {
  if (!INVOCATION_ID_RE.test(invocationId)) {
    throw new Error(`Invalid omni policy invocation id: ${invocationId}`);
  }
}

/** Reject paths that exist but are not what the store expects (symlinks,
 * devices, …). The store never follows symlinks for its own entries.
 * （存在するがストアの期待と異なるパス（シンボリックリンク、デバイスなど）を拒否する。
 * ストアは自分のエントリについてシンボリックリンクを決して辿らない。） */
async function assertRealDirIfExists(p: string): Promise<void> {
  let st;
  try {
    st = await fs.lstat(p);
  } catch {
    return; // Missing is fine — it will be created. （存在しないのは問題ない — 後で作成される）
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `Omni object store path is not a real directory (symlink or special file refused): ${p}`,
    );
  }
}

/**
 * Prepare a `downloads/` staging area and verify it is a REAL directory
 * before returning. Every caller that writes `.part` files (the URL
 * funnel, the tool-result funnel) must go through this:
 * `mkdir { recursive: true }` succeeds silently when the path already
 * exists as a symlink to a directory, so a link planted at
 * `.qwen/omni/downloads` would otherwise redirect the write to an
 * attacker-chosen location (and outside the recovery sweep, which
 * deliberately refuses to descend symlinked directories). Fails closed —
 * callers degrade per their own contract (inline part, delivery error).
 *
 * 日本語
 * `downloads/` のステージング領域を用意し、返す前にそれが「本物の」ディレクトリであることを
 * 検証する。`.part` ファイルを書くすべての呼び出し元（URL の取り込み経路、ツール結果の
 * 取り込み経路）は必ずこれを通すこと: `mkdir { recursive: true }` は、パスがディレクトリへの
 * シンボリックリンクとして既に存在していても黙って成功するので、`.qwen/omni/downloads` に
 * リンクを仕込まれると書き込みが攻撃者の選んだ場所に向けられてしまう（しかもリカバリの掃除は
 * シンボリックリンクのディレクトリに意図的に降りないので、その対象外にもなる）。
 * フェイルクローズ — 呼び出し元はそれぞれの契約に従って劣化する（インライン Part、配信エラー）。
 */
export async function prepareOmniDownloadsDir(
  downloadsDir: string,
): Promise<string> {
  await fs.mkdir(downloadsDir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(downloadsDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `Omni downloads path is not a real directory (symlink or special file refused): ${downloadsDir}`,
    );
  }
  return downloadsDir;
}

/**
 * Content-addressed, immutable object store under `<project>/.qwen/omni/`.
 *
 * Layout (storage design §4):
 *
 *   .qwen/omni/
 *   ├── .gitignore            # "*" — self-ignoring
 *   ├── objects/sha256/<h[0:2]>/<sha256><ext>
 *   ├── staging/<invocationId>/   # policy tool work dirs (pre-commit)
 *   └── quarantine/<invocationId>/ # failed invocations + reason.json
 *
 * Write protocol: stream-copy to a sibling `.tmp-*` file in the final
 * directory while re-computing the content hash, verify it matches the
 * expected object key, then atomically rename onto the content-addressed
 * name. Dedup hits are verified by re-hashing the existing object — a
 * pre-existing file with mismatched bytes (corruption, or content planted
 * in a cloned repo) is healed by overwriting it with verified bytes.
 *
 * 日本語
 * `<project>/.qwen/omni/` 配下の、コンテンツアドレス方式で不変（immutable）なオブジェクトストア。
 *
 * 配置（ストレージ設計 §4）:
 *
 *   .qwen/omni/
 *   ├── .gitignore            # "*" — 自分自身も含めて無視させる
 *   ├── objects/sha256/<h[0:2]>/<sha256><ext>
 *   ├── staging/<invocationId>/   # ポリシーツールの作業ディレクトリ（コミット前）
 *   └── quarantine/<invocationId>/ # 失敗した呼び出し + reason.json
 *
 * 書き込みプロトコル: 最終ディレクトリ内の兄弟ファイル `.tmp-*` へ、内容のハッシュを
 * 再計算しながらストリームコピーし、期待するオブジェクトキーと一致することを確認してから、
 * コンテンツアドレスの名前へアトミックに rename する。重複排除ヒットは既存オブジェクトを
 * 再ハッシュして検証する — バイト列が一致しない既存ファイル（破損、またはクローンした
 * リポジトリに仕込まれた内容）は、検証済みのバイト列で上書きして修復する。
 *
 * 【補足】<h[0:2]> はハッシュ先頭 2 文字のシャードディレクトリ。1 ディレクトリ内の
 * ファイル数が膨れ上がるのを防ぐ一般的な手法（Git の .git/objects と同じ）。
 */
export class OmniObjectStore {
  private readonly omniRoot: string;
  private layoutReady: Promise<void> | undefined;

  /** @param qwenDir Absolute path of the project `.qwen` directory. （プロジェクトの `.qwen` ディレクトリの絶対パス） */
  constructor(qwenDir: string) {
    this.omniRoot = path.join(qwenDir, 'omni');
  }

  getOmniRootDir(): string {
    return this.omniRoot;
  }

  getObjectsDir(): string {
    return path.join(this.omniRoot, 'objects', 'sha256');
  }

  /** Root of the policy-invocation work area (stale entries deleted by
   * startup recovery — anything past the grace window belongs to an
   * uncommitted, crashed run).
   * （ポリシー呼び出しの作業領域のルート（古いエントリは起動時リカバリが削除する —
   * 猶予期間を過ぎたものは、コミットされずにクラッシュした実行のもの）。） */
  getStagingDir(): string {
    return path.join(this.omniRoot, 'staging');
  }

  /** Root of the failed-invocation debris area, kept for debugging under
   * a retention/size budget and never re-entering recognition/delivery.
   * （失敗した呼び出しの残骸を置く領域のルート。保持期間/サイズ予算のもとでデバッグ用に
   * 残され、判定/配信に戻ることは決してない。） */
  getQuarantineDir(): string {
    return path.join(this.omniRoot, 'quarantine');
  }

  /**
   * Compute the final object path for a content hash + extension.
   *
   * Both components are validated here, not just at putFile: callers may
   * feed values read back from on-disk cache files (policy-cache.json),
   * and a crafted hash or extension ("/../../…") would otherwise turn
   * this join into a path-traversal primitive pointing outside the store.
   *
   * 日本語
   * コンテンツハッシュ + 拡張子から最終的なオブジェクトパスを計算する。
   *
   * 両要素は putFile だけでなくここでも検証する: 呼び出し元はディスク上のキャッシュファイル
   * （policy-cache.json）から読み戻した値を渡すことがあり、細工されたハッシュや拡張子
   * （"/../../…"）だと、この path.join がストア外を指すパストラバーサルの道具になってしまう。
   */
  objectPathFor(sha256: string, extension: string): string {
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`invalid object hash: ${JSON.stringify(sha256)}`);
    }
    if (!OBJECT_EXTENSION_RE.test(extension)) {
      throw new Error(`invalid object extension: ${JSON.stringify(extension)}`);
    }
    return path.join(
      this.getObjectsDir(),
      sha256.slice(0, 2),
      `${sha256}${extension}`,
    );
  }

  /**
   * Ensure the directory layout and the self-ignoring .gitignore exist.
   * Idempotent and shared across concurrent callers. Refuses symlinked
   * store directories.
   *
   * 日本語
   * ディレクトリ構成と、自分自身を無視させる .gitignore が存在することを保証する。
   * 冪等（idempotent）で、並行する呼び出し元の間で共有される。シンボリックリンクの
   * ストアディレクトリは拒否する。
   * 【補足】`??=` で初回だけ初期化 Promise を作り、以降は同じ Promise を返す（遅延初期化＋
   * 並行呼び出しの合流）。失敗時は undefined に戻して次回の再試行を許す。
   */
  ensureLayout(): Promise<void> {
    this.layoutReady ??= (async () => {
      await assertRealDirIfExists(this.omniRoot);
      await assertRealDirIfExists(path.join(this.omniRoot, 'objects'));
      await assertRealDirIfExists(this.getObjectsDir());
      await assertRealDirIfExists(this.getStagingDir());
      await assertRealDirIfExists(this.getQuarantineDir());
      await fs.mkdir(this.getObjectsDir(), { recursive: true, mode: 0o700 });
      await fs.mkdir(this.getStagingDir(), { recursive: true, mode: 0o700 });
      await fs.mkdir(this.getQuarantineDir(), {
        recursive: true,
        mode: 0o700,
      });
      const gitignorePath = path.join(this.omniRoot, '.gitignore');
      try {
        // 'wx' fails when the file already exists — atomic create-once,
        // mirroring gitWorktreeService.ensureWorktreesGitignored().
        // 'wx' はファイルが既に存在すると失敗する — アトミックな「一度だけ作成」で、
        // gitWorktreeService.ensureWorktreesGitignored() と同じ手法。
        await fs.writeFile(gitignorePath, '*\n', { flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
      }
    })().catch((err) => {
      // Allow a retry on the next call instead of caching the rejection.
      // 失敗（reject）をキャッシュせず、次回の呼び出しで再試行できるようにする。
      this.layoutReady = undefined;
      throw err;
    });
    return this.layoutReady;
  }

  /**
   * Create the exclusive work directory for one policy invocation and
   * return its absolute path. The directory is the ONLY location the
   * policy tool is allowed to write to (storage design §4.3). Creation is
   * non-recursive and exclusive: a pre-existing entry (id collision or a
   * planted path) fails instead of being silently reused.
   *
   * 日本語
   * ポリシー呼び出し 1 回分の専用作業ディレクトリを作成し、その絶対パスを返す。この
   * ディレクトリはポリシーツールが書き込みを許される「唯一の」場所である（ストレージ設計 §4.3）。
   * 作成は非再帰かつ排他的: 既存のエントリ（ID 衝突や仕込まれたパス）があれば、黙って
   * 再利用せずに失敗する。
   */
  async createStagingDir(invocationId: string): Promise<string> {
    assertInvocationId(invocationId);
    await this.ensureLayout();
    const dir = path.join(this.getStagingDir(), invocationId);
    await fs.mkdir(dir, { mode: 0o700 });
    return dir;
  }

  /**
   * Delete one invocation's staging directory (after a successful commit,
   * or as the failure path while quarantine is not involved).
   *
   * 日本語
   * 呼び出し 1 回分のステージングディレクトリを削除する（コミット成功後、または隔離を
   * 伴わない失敗経路として）。
   */
  async removeStagingDir(invocationId: string): Promise<void> {
    assertInvocationId(invocationId);
    await fs.rm(path.join(this.getStagingDir(), invocationId), {
      recursive: true,
      force: true,
    });
  }

  /**
   * Move a failed invocation's staging directory into
   * `quarantine/<invocationId>/`, preserving the artifact files and adding
   * a `reason.json` (storage design §4.4). The reason file is written into
   * the staging directory BEFORE the rename so the quarantine entry appears
   * complete in one atomic step; a crash in between leaves it in staging,
   * which startup recovery deletes once past the grace window.
   *
   * 日本語
   * 失敗した呼び出しのステージングディレクトリを `quarantine/<invocationId>/` へ移動し、
   * 成果物ファイルを保持したまま `reason.json` を追加する（ストレージ設計 §4.4）。理由ファイルは
   * rename の「前」にステージングディレクトリ内へ書き込むので、隔離エントリは 1 回のアトミックな
   * 操作で完全な形で現れる。その間でクラッシュするとステージングに残るが、それは猶予期間を
   * 過ぎた時点で起動時リカバリが削除する。
   */
  async quarantineInvocation(
    invocationId: string,
    reason: QuarantineReason,
  ): Promise<string> {
    assertInvocationId(invocationId);
    await this.ensureLayout();
    const stagingDir = path.join(this.getStagingDir(), invocationId);
    // The rename source must be a real directory: a symlink here would
    // make the reason.json write (and the quarantined "content") point
    // outside the omni root.
    // rename 元は本物のディレクトリでなければならない: ここがシンボリックリンクだと、
    // reason.json の書き込み（および隔離される「内容」）が omni ルートの外を指してしまう。
    const st = await fs.lstat(stagingDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(
        `Staging path is not a real directory (symlink or special file refused): ${stagingDir}`,
      );
    }
    await fs.writeFile(
      path.join(stagingDir, 'reason.json'),
      JSON.stringify(
        { ...reason, failedAt: new Date().toISOString() },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    const quarantineDir = path.join(this.getQuarantineDir(), invocationId);
    await fs.rename(stagingDir, quarantineDir);
    return quarantineDir;
  }

  /**
   * Promote a local file into the object store under its content hash.
   * The bytes are re-hashed while copying and verified against `sha256`,
   * so a source file that changed since the caller hashed it (TOCTOU)
   * fails closed instead of poisoning the immutable store.
   *
   * 日本語
   * ローカルファイルを、そのコンテンツハッシュの名前でオブジェクトストアへ昇格する。
   * コピー中にバイト列を再ハッシュして `sha256` と照合するので、呼び出し元がハッシュを計算した
   * 後にソースファイルが変わった場合（TOCTOU: 検査時と使用時の食い違い）は、不変ストアを
   * 汚染せずにフェイルクローズする。
   *
   * 【補足】処理の流れ:
   * 1. キーと拡張子を検証し、レイアウトを用意する。
   * 2. 既存オブジェクトがあれば再ハッシュし、一致すれば mtime を更新して dedup として返す。
   *    不一致や不正な種類（ディレクトリ/リンク）なら削除して作り直す。
   * 3. `.tmp-<ランダム>` に書きながらハッシュを計算し、一致すれば rename で確定する。
   * 4. 失敗時は一時ファイルを消し、並行する書き込み側が先に正しい内容を置いていれば dedup とみなす。
   */
  async putFile(
    sourcePath: string,
    sha256: string,
    extension: string,
    signal?: AbortSignal,
  ): Promise<PutObjectResult> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`Invalid sha256 object key: ${sha256}`);
    }
    await this.ensureLayout();
    const objectPath = this.objectPathFor(sha256, extension);
    const objectDir = path.dirname(objectPath);
    await assertRealDirIfExists(objectDir);

    // Dedup check verifies content, not just presence: an existing entry
    // whose bytes do not hash to its name (corruption, or a planted file
    // shipped inside a cloned repo before .gitignore applied) must never
    // be reused or uploaded. Mismatches fall through and are overwritten
    // with verified bytes.
    // 重複排除のチェックは存在だけでなく内容を検証する: バイト列が名前のハッシュと一致しない
    // 既存エントリ（破損、または .gitignore が効く前にクローンしたリポジトリに同梱されて
    // いた仕込みファイル）を再利用したりアップロードしたりしてはならない。不一致の場合は
    // そのまま先へ進み、検証済みのバイト列で上書きする。
    const existing = await fs.lstat(objectPath).catch(() => undefined);
    if (existing) {
      if (existing.isFile() && !existing.isSymbolicLink()) {
        const existingHash = await hashFileSha256(objectPath, signal);
        if (existingHash === sha256) {
          // Touch-on-reference: every new memory reference is preceded by
          // this call (ordering invariant: promote before commit), so
          // refreshing mtime here re-arms the GC retention grace for OLD
          // bytes gaining a NEW reference. Without it, a GC whose root
          // snapshot predates the upcoming commit would still see the
          // object as an expired orphan and delete it. Best-effort: a
          // failed touch weakens the race window but never the promotion.
          // 参照時の touch: 新しいメモリ参照は必ずこの呼び出しが先行する（順序の不変条件:
          // コミット前に昇格する）ので、ここで mtime を更新すると、新しい参照を得た「古い」
          // バイト列に対して GC の保持猶予を再設定できる。これが無いと、ルートのスナップショットが
          // 直後のコミットより前に取られた GC が、そのオブジェクトを期限切れの孤児とみなして
          // 削除してしまう。ベストエフォート: touch の失敗は競合の窓を弱めるだけで、昇格自体は損なわない。
          const now = new Date();
          await fs.utimes(objectPath, now, now).catch(() => {});
          return { objectPath, deduped: true };
        }
      }
      // recursive covers a planted directory/symlink at the object path.
      // recursive により、オブジェクトパスに仕込まれたディレクトリ/シンボリックリンクにも対処する。
      await fs.rm(objectPath, { force: true, recursive: true });
    }

    await fs.mkdir(objectDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      objectDir,
      `.tmp-${randomBytes(8).toString('hex')}`,
    );
    try {
      const hash = createHash('sha256');
      const source = createReadStream(sourcePath, signal ? { signal } : {});
      // 【補足】読み込みストリームの 'data' イベントでハッシュを更新しつつ、同じデータを
      // pipeline で一時ファイルへ書き込む（1 回の読み込みでコピーと検証を同時に行う）。
      source.on('data', (chunk) => hash.update(chunk as Buffer));
      await pipeline(source, createWriteStream(tmpPath, { mode: 0o600 }));
      const actual = hash.digest('hex');
      if (actual !== sha256) {
        throw new Error(
          `Source content changed while storing (expected sha256 ${sha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…). Retry the read.`,
        );
      }
      await fs.rename(tmpPath, objectPath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true });
      // A user abort must surface as the abort, not be converted into a
      // dedup "success" (and must not trigger an unabortable re-hash).
      // ユーザーの中断は中断として表面化させなければならず、重複排除の「成功」に変換しては
      // ならない（また、中断できない再ハッシュを引き起こしてもならない）。
      if (signal?.aborted) throw err;
      // Concurrent writer may have won the rename race with verified
      // bytes of the same hash — treat as dedup, but only if it verifies.
      // 並行する書き込み側が、同じハッシュの検証済みバイト列で rename の競争に勝ったかもしれない
      // — dedup として扱うが、検証が通った場合に限る。
      const winner = await fs.lstat(objectPath).catch(() => undefined);
      if (
        winner?.isFile() &&
        !winner.isSymbolicLink() &&
        (await hashFileSha256(objectPath, signal).catch(() => undefined)) ===
          sha256
      ) {
        return { objectPath, deduped: true };
      }
      throw err;
    }
    return { objectPath, deduped: false };
  }
}
