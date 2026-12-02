/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 2 つのパスが「同じファイル」を指すかを判定する isSameFile() を提供する。
// 文字列比較ではハードリンク・大小文字違い・シンボリックリンク経由の別名を見抜けないため、
// 可能な限りファイルシステムの識別子（dev/ino）で比較し、使えない場合は realpath で正規化した表記で比較する。
// 主な利用元: packages/cli/src/commands/review/save-artifact.ts（出力先パスが入力ファイルと同一でないかの確認）、
// review/repo-context.ts、review/findings.ts、packages/cli/src/utils/conversation-directory-identity.ts。
// 依存は Node の組み込みモジュールのみ（core パッケージに依存しない末端モジュール）。

import { realpathSync, statSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// `tryStat` asks for `{ bigint: true }` so a 64-bit NTFS file index arrives
// EXACT rather than rounded at the JS boundary. With a number-backed
// `Stats`, an id above 2^53 loses precision — two distinct files can
// surface with an equal `ino` — which is why this comparison used to refuse
// such ids (via the shared `hasVerifiableInode` safe-integer predicate) and
// degrade to canonical spellings: a fail-open for hard-link aliases, which
// no spelling comparison can see through (#11848). Under bigint stats the
// id is exact end to end, so dev/ino decides whenever the volume reports an
// id at all. The shared predicate module is deliberately left untouched —
// its number-typed contract is still what the conversation-identity checks
// consume, and core's looser predicate (`Number(ino) !== 0`) stays as-is so
// `assertVerifiableTranscriptIdentity` does not flip on >2^53 Windows
// transcript inodes.
//
// The non-zero rule inside `isSameFile` below is therefore a deliberate
// LOCAL restatement, listed in the lockstep ledger at that predicate's
// declaration site (utils/conversation-directory-identity.ts). Core's
// bigint-tolerant `hasVerifiableInode` (core/src/utils/file-identity.ts)
// states the same rule and would be equivalent here; it is not imported
// because this helper is a leaf that imports only node builtins, and one
// comparison does not justify coupling it to core.
// `tryStat` は `{ bigint: true }` を要求し、NTFS の64ビットのファイル ID が JavaScript に渡る時点で丸められないようにする。
// 数値版 Stats では 2^53 を超えると別々のファイルの ino が同じに見え得るため、以前は共通の `hasVerifiableInode` の安全整数判定で除外し、正規化したパス表記に戻していた。
// しかしどんな表記比較でもハードリンクの別名は見抜けず、同一ファイルなのに別物と判定して検査をすり抜けさせる（fail-open）問題があった（#11848）。
// bigint なら、ボリュームが ID を返す限り正確な dev/ino で決められる。
// 共通モジュールの数値を前提とした契約は会話の同一性確認でも使われるため変更しない。
// core の緩い条件（`Number(ino) !== 0`）も維持し、Windows で 2^53 を超える実行記録の inode のために `assertVerifiableTranscriptIdentity` の判定が変わらないようにする。
// `isSameFile` の非ゼロ条件は意図してローカルに定義し、utils/conversation-directory-identity.ts の宣言箇所に、同期して扱う実装として記録してある。
// core/src/utils/file-identity.ts の bigint 対応版 `hasVerifiableInode` と同じ意味だが、この末端ヘルパーは Node の組み込みモジュールにしか依存せず、一つの比較のために core との依存を追加しない。
function tryStat(path: string): BigIntStats | undefined {
  try {
    return statSync(path, { bigint: true });
  } catch {
    return undefined;
  }
}

// A path that does not exist yet has no inode; its identity is the canonical
// spelling of the deepest ancestor that does exist with the missing tail
// re-appended, so a symlinked directory component is normalised away before
// the file is created.
// まだ存在しないパスには inode がない。
// すでに存在する最も深い親の正規の表記に、未作成の部分をつなぎ直して識別する。
// ディレクトリ部分にあるシンボリックリンクはファイル作成前にも正規化される。
// 【補足】手順: 1) 未作成部分の末尾名を missing に積む 2) 親ディレクトリを realpath で解決できるまで遡る
// 3) 解決できたら missing を逆順に join して返す。ルートまで遡っても解決できなければ入力をそのまま返す。
function identityOfAbsent(path: string): string {
  const missing: string[] = [basename(path)];
  let current = dirname(path);
  for (;;) {
    try {
      let identity = realpathSync(current);
      for (let i = missing.length - 1; i >= 0; i--) {
        identity = join(identity, missing[i]);
      }
      return identity;
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * True when two paths name the same file. Where both exist and the
 * filesystem exposes inode numbers, filesystem identity (dev/ino) decides:
 * hard links and case-variant spellings are one file under names no string
 * compare sees through, and statSync follows a symlinked directory
 * component on the way to the file. Stats are taken with `{ bigint: true }`,
 * so a 64-bit NTFS file index is exact and verifiable; the only
 * unverifiable case left is a volume reporting no id at all (`ino === 0`:
 * FAT/exFAT/SMB-style), where comparing ids would collapse unrelated files
 * onto one identity — there the comparison falls back to canonical
 * spellings, losing hard-link identity but never equating distinct files.
 * Where a side is absent, the deepest existing ancestor is canonicalised
 * instead, keeping the comparison honest for files a command is about to
 * create.
 */
// 二つのパスが同じファイルを示せば true。
// 両者が存在し、inode を取得できれば dev/ino で判定する。
// 文字列だけでは区別できないハードリンクや大小文字違いも同じファイルと分かり、statSync は途中のディレクトリのシンボリックリンクもたどる。
// `{ bigint: true }` で取得するので NTFS の64ビットのファイル ID も正確。
// 検証できないのは FAT/exFAT/SMB のようにボリュームが ID を返さない ino === 0 の場合であり、そこで ID を比較すると無関係なファイルがすべて同一になる。
// その場合は正規化した表記を使い、ハードリンクを見分ける能力は失っても異なるファイルを同一とはしない。
// どちらかが存在しなければ実在する最も深い親を正規化し、これから作るファイルも比較できるようにする。
export function isSameFile(left: string, right: string): boolean {
  if (left === right) return true;
  const leftStat = tryStat(left);
  const rightStat = tryStat(right);
  // 【補足】`0n` は BigInt リテラル（Java の BigInteger に近い任意精度整数）。bigint 版 Stats の ino と比較するため。
  if (leftStat !== undefined && rightStat !== undefined) {
    if (leftStat.ino !== 0n && rightStat.ino !== 0n) {
      return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
    }
    // realpathSync.native canonicalises case the way the volume does
    // (GetFinalPathNameByHandleW on Windows); the JS walker echoes the
    // caller's spelling — and every volume that reports ino 0 is
    // case-insensitive, so the walker is wrong exactly where this branch
    // fires.
    // realpathSync.native はボリューム自身の方法で大小文字を正規化する（Windows では GetFinalPathNameByHandleW）。
    // JavaScript による探索は入力の表記を返すため、ino 0 を返すボリュームが大小文字を区別しないこの分岐では適さない。
    return realpathSync.native(left) === realpathSync.native(right);
  }
  // 【補足】ここに来るのは少なくとも片方が存在しない場合。存在する側は realpath、存在しない側は
  // identityOfAbsent() で正規化した表記同士を比較する。
  const leftIdentity =
    leftStat !== undefined ? realpathSync(left) : identityOfAbsent(left);
  const rightIdentity =
    rightStat !== undefined ? realpathSync(right) : identityOfAbsent(right);
  return leftIdentity === rightIdentity;
}
