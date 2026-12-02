/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { statSync } from 'node:fs';

// 【補足】このファイルの役割: ファイルの「バージョン」（stat 情報のスナップショット）を取得・比較し、
// 楽観的ロック（optimistic locking）を実現する。ツールが読んだ時点のバージョンを記録しておき、
// 書き込み直前に一致を確認することで、その間に他者（ユーザーや別プロセス）が変更していたら 'ESTALE' で中止する。
// 呼び出し元: packages/core/src/tools/edit.ts・write-file.ts（getSandboxFileVersion で記録）、
// packages/core/src/sandbox/file-worker-runner.ts（サンドボックス内で assertSandboxFileVersion により検証）、
// packages/core/src/memory/project-write.ts。
// 【補足】比較に使うフィールド: dev（デバイス）・ino（inode 番号）・size・mtime/ctime（ナノ秒）。
// inode まで見るので「削除して同名で作り直し」や「rename による差し替え」も検出できる。
// `as const` で配列を読み取り専用のタプル型にし、`(typeof VERSION_FIELDS)[number]` で
// 'dev' | 'ino' | ... のユニオン型を取り出している（定数配列と型を一箇所で定義するための TypeScript イディオム）。
const VERSION_FIELDS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
export type SandboxFileVersion = Readonly<
  Record<(typeof VERSION_FIELDS)[number], string>
>;

// 【補足】型ガード（戻り値型 `value is X`）。true を返すと呼び出し側で value が SandboxFileVersion 型に絞り込まれる。
// プロセス間（JSON 経由）で受け取った値の検証に使う。各値は十進整数文字列（BigInt を文字列化したもの、最大 40 桁）。
export function isSandboxFileVersion(
  value: unknown,
): value is SandboxFileVersion {
  return (
    value !== null &&
    typeof value === 'object' &&
    VERSION_FIELDS.every((key) => {
      const field = (value as Record<string, unknown>)[key];
      return typeof field === 'string' && /^-?\d{1,40}$/.test(field);
    })
  );
}

// 【補足】ファイルの現在のバージョンを取得する。ファイルが存在しなければ null（「新規作成を期待」の意味で使える）。
// bigint: true で stat を取り、ナノ秒精度の時刻や大きな inode 番号を精度落ちなく扱う（JS の number は 2^53 までしか正確でない）。
// 通常ファイル以外（ディレクトリ等）は EISDIR / EINVAL のエラーにする。Object.freeze で不変オブジェクトにして返す。
export function getSandboxFileVersion(
  filePath: string,
): SandboxFileVersion | null {
  try {
    const stats = statSync(filePath, { bigint: true });
    if (!stats.isFile()) {
      throw Object.assign(new Error('File tools require a regular file.'), {
        code: stats.isDirectory() ? 'EISDIR' : 'EINVAL',
      });
    }
    return Object.freeze({
      dev: stats.dev.toString(),
      ino: stats.ino.toString(),
      size: stats.size.toString(),
      mtimeNs: stats.mtimeNs.toString(),
      ctimeNs: stats.ctimeNs.toString(),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// 【補足】現在のバージョンが expected と一致することを確認し、違えば code='ESTALE' の例外を投げる。
// - 現在ファイルが無い: expected も null（新規作成を想定）なら OK。
// - 現在ファイルがある: expected が null（無いはずだった）か、いずれかのフィールドが異なれば NG。
// atomicWriteFile の assertCanCommit として rename 直前にも呼ばれ、検査と書き込みの間の競合も狭める。
export function assertSandboxFileVersion(
  filePath: string,
  expected: SandboxFileVersion | null,
): void {
  const current = getSandboxFileVersion(filePath);
  if (
    current === null
      ? expected !== null
      : expected === null ||
        VERSION_FIELDS.some((key) => current[key] !== expected[key])
  ) {
    throw Object.assign(
      new Error(
        'File changed since it was prepared. Re-read it before retrying.',
      ),
      { code: 'ESTALE' },
    );
  }
}
