/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 公開したアーティファクト（HTML）の「その時点の版」をランタイムディレクトリの
// <runtimeBaseDir>/artifacts/snapshots/<uuid>/index.html に保存（スナップショット）し、後から安全に読み出す・
// 参照カウント方式で削除するための関数群。公開先（URL）の中身が後で上書きされても、セッションの履歴から
// 当時の版を表示できるようにするのが目的。
// ディレクトリ構成:
//   snapshots/<uuid>/index.html             … HTML 本体（0o600、作成時のみ書き込み）
//   snapshots/<uuid>/references/<owner>     … 参照しているセッション（とフォーク操作）ごとの空ファイル
// 最後の参照が消えたときだけ本体を削除する（複数セッション・フォークで共有されうるため）。
// 主な呼び出し元: artifact-tool.ts（saveArtifactSnapshot）、packages/cli/src/serve/routes/session.ts
// （readArtifactSnapshot）、packages/acp-bridge/src/sessionArtifacts.ts と
// packages/core/src/services/sessionService.ts（retain/delete）。
import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getWebPreviewSnapshotId,
  PUBLISHED_CONTENT_SHA256_METADATA_KEY,
} from '../../services/session-artifact-persistence.js';
import type { ToolArtifact } from '../tools.js';
import { MAX_ARTIFACT_BYTES } from './html.js';

// 【補足】ToolArtifact.metadata に付けるフラグのキー。値 1 は「references ディレクトリによる参照管理あり」を示す。
// これが無い古いスナップショットは削除対象外として扱う（snapshotDirectory() 参照）。
const SNAPSHOT_REFERENCES_METADATA_KEY = 'qwen.snapshot.references';

// 【補足】HTML をスナップショットとして保存し、セッション履歴に記録する ToolArtifact 記述子を返す。
// 手順:
//   1. ランダムな UUID のディレクトリを作成（mkdir は recursive なしなので既存なら失敗＝衝突検出）
//   2. references/<sessionId の SHA-256> を作成して所有者を登録
//   3. index.html を書き込み（flag 'wx' = 既存なら失敗、mode 0o600 = 本人のみ読み書き、flush で fsync）
//   4. ファイルとディレクトリのエントリをディスクに確定させるため、各ディレクトリも fsync
//   5. 途中で失敗したら作りかけのディレクトリを削除して例外を再送出
// 戻り値の metadata には公開 URL と本文の SHA-256 を記録し、読み出し時の改ざん検知に使う。
export async function saveArtifactSnapshot(
  html: string,
  title: string,
  publishedUrl: string,
  sessionId: string,
  runtimeBaseDir: string,
): Promise<ToolArtifact> {
  const id = randomUUID();
  const root = path.join(runtimeBaseDir, 'artifacts', 'snapshots');
  await fs.mkdir(root, { recursive: true });
  const dir = path.join(root, id);
  await fs.mkdir(dir);
  const file = path.join(dir, 'index.html');
  try {
    const references = path.join(dir, 'references');
    await fs.mkdir(references);
    await fs.writeFile(
      path.join(references, snapshotReference(sessionId)),
      '',
      {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      },
    );
    await fs.writeFile(file, html, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    await syncSnapshotDirectory(references);
    await syncSnapshotDirectory(dir);
    await syncSnapshotDirectory(root);
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return {
    kind: 'html',
    storage: 'published',
    title,
    url: pathToFileURL(file).href,
    managedId: `preview-${id}`,
    mimeType: 'text/html',
    sizeBytes: Buffer.byteLength(html, 'utf8'),
    metadata: {
      artifactType: 'web_preview_snapshot',
      [SNAPSHOT_REFERENCES_METADATA_KEY]: 1,
      publishedUrl,
      [PUBLISHED_CONTENT_SHA256_METADATA_KEY]: createHash('sha256')
        .update(html)
        .digest('hex'),
    },
  };
}

// 【補足】ToolArtifact 記述子が指すスナップショットの HTML を検証付きで読み出す。
// 記述子はセッションファイル等の外部データなので信用せず、次をすべて満たす場合のみ内容を返す:
//   - id が取れ、url が期待どおりの snapshots/<id>/index.html の file:// URL と一致
//   - realpath が snapshots ルート配下の同じ位置（シンボリックリンクで外へ逃げていない）
//   - 通常ファイルで MAX_ARTIFACT_BYTES 以下、読んだバイト数が stat のサイズと一致
//   - 内容の SHA-256 が metadata に記録した値と一致
// どれかに失敗すると詳細を伏せた同一のエラー（'Saved webpage version is unavailable.'）を投げる。
export async function readArtifactSnapshot(
  artifact: ToolArtifact,
  runtimeBaseDir: string,
): Promise<string> {
  const id = getWebPreviewSnapshotId(artifact);
  const sha256 = artifact.metadata?.[PUBLISHED_CONTENT_SHA256_METADATA_KEY];
  const unavailable = () => new Error('Saved webpage version is unavailable.');
  if (!id) throw unavailable();
  const root = path.join(runtimeBaseDir, 'artifacts', 'snapshots');
  const file = path.join(root, id, 'index.html');
  if (artifact.url !== pathToFileURL(file).href) throw unavailable();
  const realRoot = await fs.realpath(root);
  if ((await fs.realpath(file)) !== path.join(realRoot, id, 'index.html')) {
    throw unavailable();
  }
  const handle = await fs.open(
    file,
    // O_NOFOLLOW refuses a symlink swapped in after the realpath check, and
    // O_NONBLOCK keeps a FIFO swapped into the same window from blocking the
    // open: the path is only proven to be a regular file by the fstat below.
    // O_NOFOLLOW は realpath 確認の後にすり替えられたシンボリックリンクを拒否し、
    // O_NONBLOCK は同じ隙間にすり替えられた FIFO（名前付きパイプ）で open がブロックするのを防ぐ。
    // そのパスが通常ファイルであることは、下の fstat で初めて証明される。
    // 【補足】確認と使用の間の競合（TOCTOU: time-of-check to time-of-use）攻撃への対策。
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) throw unavailable();
    // 【補足】stat のサイズより 1 バイト多くバッファを確保し、EOF まで読む。
    // stat 後にファイルが伸びていれば length が stat.size を超えるので、下の比較で検出できる。
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const content = bytes.subarray(0, length);
    if (
      length !== stat.size ||
      createHash('sha256').update(content).digest('hex') !== sha256
    ) {
      throw unavailable();
    }
    return content.toString('utf8');
  } finally {
    await handle.close();
  }
}

// 【補足】references ディレクトリ内の参照ファイル名を作る。
// セッション ID の SHA-256（ファイル名に安全な 16 進文字列）、フォーク等の操作 ID があれば
// "<owner>-<operationId の SHA-256>" とする。同一セッションの複数操作を別々に数えるため。
function snapshotReference(sessionId: string, operationId?: string): string {
  const owner = createHash('sha256').update(sessionId).digest('hex');
  return operationId
    ? `${owner}-${createHash('sha256').update(operationId).digest('hex')}`
    : owner;
}

// 【補足】ディレクトリを開いて fsync し、作成・削除したエントリをディスクに確定させる（クラッシュ耐性）。
// Windows ではディレクトリの fsync ができないことがあるため、win32 のみエラーを無視する。
async function syncSnapshotDirectory(directory: string): Promise<void> {
  try {
    const handle = await fs.open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  }
}

// 【補足】記述子から「管理対象として操作してよい」スナップショットディレクトリのパスを解決する。
// URL の一致、参照管理フラグ、本体・references・ディレクトリ自体の realpath がすべて期待どおりのときだけ
// パスを返し、そうでなければ undefined（＝何もしない）。外部から与えられた記述子で任意のパスを
// 削除させないための防御。
async function snapshotDirectory(
  artifact: ToolArtifact,
  runtimeBaseDir: string,
): Promise<string | undefined> {
  const id = getWebPreviewSnapshotId(artifact);
  if (!id) return undefined;
  const root = path.join(runtimeBaseDir, 'artifacts', 'snapshots');
  const dir = path.join(root, id);
  if (artifact.url !== pathToFileURL(path.join(dir, 'index.html')).href) {
    return undefined;
  }
  // Untracked snapshots predate reference-based reclamation and stay intact.
  // 参照管理されていないスナップショットは参照ベースの回収（reclamation）導入以前のものなので、手を付けずに残す。
  if (artifact.metadata?.[SNAPSHOT_REFERENCES_METADATA_KEY] !== 1)
    return undefined;
  const realRoot = await fs.realpath(root);
  if ((await fs.realpath(dir)) !== path.join(realRoot, id)) return undefined;
  if (
    (await fs.realpath(path.join(dir, 'index.html'))) !==
    path.join(realRoot, id, 'index.html')
  )
    return undefined;
  if (
    (await fs.realpath(path.join(dir, 'references'))) !==
    path.join(realRoot, id, 'references')
  ) {
    return undefined;
  }
  return dir;
}

// 【補足】スナップショットに参照（所有者）を追加する。セッション復元やフォークで同じスナップショットを
// 引き継ぐときに acp-bridge の sessionArtifacts.ts や core の services/sessionService.ts から呼ばれる。
// operationId なしで、同じセッションの参照が既にあれば何もしない。
// 参照ファイルは 'wx'（排他作成）で作るので、既に存在する（EEXIST）場合は成功扱い。
export async function retainArtifactSnapshot(
  artifact: ToolArtifact,
  runtimeBaseDir: string,
  sessionId: string,
  operationId?: string,
): Promise<void> {
  try {
    const dir = await snapshotDirectory(artifact, runtimeBaseDir);
    if (!dir) return;
    const references = path.join(dir, 'references');
    const owner = snapshotReference(sessionId);
    const entries = await fs.readdir(references);
    if (
      !operationId &&
      entries.some((entry) => entry === owner || entry.startsWith(`${owner}-`))
    )
      return;
    await fs.writeFile(
      path.join(references, snapshotReference(sessionId, operationId)),
      '',
      { flag: 'wx', mode: 0o600, flush: true },
    );
    await syncSnapshotDirectory(references);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A fork must acquire ownership before committing. An ordinary restore can
    // still show an unavailable historical descriptor when its file is missing.
    // フォークはコミット前に所有権を確保しなければならない（なので失敗は例外として伝える）。
    // 通常の復元では、ファイルが無くても「利用できない過去の記述子」として表示できる（ENOENT は無視）。
    if (code !== 'EEXIST' && !(code === 'ENOENT' && !operationId)) throw error;
  }
}

// 【補足】セッション（と操作）の参照を外し、最後の参照なら本体も削除する。
// 失敗してもレコード削除処理全体を止めないよう例外は握りつぶす。ただし assertCleanupOwned
// （呼び出し側が「まだ後始末の権限を持っているか」を確認するコールバック。権限が無ければ投げる【推測】）
// だけは catch 内でも呼び、その例外は伝播させる。
export async function deleteArtifactSnapshot(
  artifact: ToolArtifact,
  runtimeBaseDir: string,
  sessionId: string,
  operationId?: string,
  assertCleanupOwned?: () => void,
): Promise<void> {
  try {
    const dir = await snapshotDirectory(artifact, runtimeBaseDir);
    if (!dir) return;
    await releaseSnapshotDirectory(
      dir,
      sessionId,
      operationId,
      assertCleanupOwned,
    );
  } catch {
    assertCleanupOwned?.();
    // Reclamation must never break record removal.
    // 回収処理がレコード削除を壊してはならない。
  }
}

// 【補足】参照ファイルを削除し、references ディレクトリが空になれば本体と親ディレクトリも削除する。
// operationId なしの場合は、そのセッションのすべての操作別参照（"<owner>-..."）もまとめて外す。
// 自分の参照が 1 つも無ければ何もしない（他者のスナップショットを消さない）。
async function releaseSnapshotDirectory(
  dir: string,
  sessionId: string,
  operationId?: string,
  assertCleanupOwned?: () => void,
): Promise<void> {
  const references = path.join(dir, 'references');
  const owner = snapshotReference(sessionId, operationId);
  let released = false;
  for (const reference of await fs.readdir(references)) {
    if (
      reference === owner ||
      (!operationId && reference.startsWith(`${owner}-`))
    ) {
      assertCleanupOwned?.();
      await fs.unlink(path.join(references, reference));
      released = true;
    }
  }
  if (!released) return;
  // rmdir is the atomic last-owner claim. A concurrent retain either prevents
  // it or fails before the new fork can commit its transcript.
  // rmdir は「最後の所有者である」ことのアトミック（不可分）な宣言になる。並行して retain が走った場合、
  // それが rmdir を阻止する（ENOTEMPTY）か、新しいフォークがトランスクリプトをコミットする前に retain が失敗する。
  // 【補足】空でないディレクトリは rmdir できないという OS の性質を、ロックの代わりに利用している。
  try {
    assertCleanupOwned?.();
    await fs.rmdir(references);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY') return;
    throw error;
  }
  const file = path.join(dir, 'index.html');
  assertCleanupOwned?.();
  await fs.unlink(file);
  assertCleanupOwned?.();
  await fs.rmdir(dir);
}
