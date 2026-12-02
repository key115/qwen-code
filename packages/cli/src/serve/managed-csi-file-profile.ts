/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI（Container Storage Interface）ファイルワーカー用の
// 「ケイパビリティ・ダイジェスト（capability digest）」と「プロファイル名」の対応表を一か所に定める。
// boot 文書や envelope に書かれたダイジェスト／プロファイルが既知の組み合わせかを判定するための
// 純粋関数だけを持つ。主な利用元:
//   - managed-context-worker.ts（isCsiFilesCapability で CSI ファイル系 boot を通常ワーカーから除外）
//   - managed-csi-file-envelope.ts / managed-csi-native-readback.ts / managed-csi-file-composer.ts
//     （matchesCsiFilesProfile でプロファイルとダイジェストの整合を検証）
// どれか一つでも一致しなければ呼び出し側は例外で拒否する（フェイルクローズド）。

// Matches the private authority manifest proposed in #13526. Only the
// dedicated container worker may accept this composition.
//
// 日本語
// #13526 で提案された非公開の権限マニフェスト（authority manifest）と一致させている。
// この構成（composition）を受け入れてよいのは専用のコンテナワーカーだけである。
// 【補足】3 つのダイジェストは csi-files-retirement/1〜3 の各プロファイルに 1 対 1 で対応する
// （retirement=退役、diagnostics=診断、activity=アクティビティ記録の追加版と思われる【推測】）。
export const CSI_FILES_RETIREMENT_CAPABILITY_DIGEST =
  'sha256:116dcd2afce7292bdf0bf4c76010964f7a7148ad512b2939e48e3d55ea91118d';
export const CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST =
  'sha256:e973d9401c00a917e8b3de2d8fd63a0d1b09e3c4407aecf64826cdfff6c1c321';

export const CSI_FILES_ACTIVITY_CAPABILITY_DIGEST =
  'sha256:5462b4edf53081cbb4aabebdcb23801b30f355f7b365c467f6a851f2fefabbf0';

// 【補足】digest が CSI ファイル系の既知ダイジェストのいずれかなら true。
// 引数を unknown 型で受けるのは、未検証の JSON 値をそのまま渡せるようにするため
// （Java の Object 受けに近い。unknown のままではプロパティアクセス等はできないが、=== での比較はできる）。
export function isCsiFilesCapability(digest: unknown): boolean {
  return (
    digest === CSI_FILES_RETIREMENT_CAPABILITY_DIGEST ||
    digest === CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST ||
    digest === CSI_FILES_ACTIVITY_CAPABILITY_DIGEST
  );
}

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// この 3 値以外を代入するとコンパイルエラーになる。
export type CsiFilesProfile =
  | 'csi-files-retirement/1'
  | 'csi-files-retirement/2'
  | 'csi-files-retirement/3';

// 【補足】プロファイル名とダイジェストの「組み合わせ」が正しいかを判定する。
// 片方だけ既知でも、対応がずれていれば false（例: profile=/1 なのに digest が DIAGNOSTICS 用）。
export function matchesCsiFilesProfile(
  profile: unknown,
  capabilityDigest: unknown,
): boolean {
  return (
    (profile === 'csi-files-retirement/1' &&
      capabilityDigest === CSI_FILES_RETIREMENT_CAPABILITY_DIGEST) ||
    (profile === 'csi-files-retirement/2' &&
      capabilityDigest === CSI_FILES_DIAGNOSTICS_CAPABILITY_DIGEST) ||
    (profile === 'csi-files-retirement/3' &&
      capabilityDigest === CSI_FILES_ACTIVITY_CAPABILITY_DIGEST)
  );
}
