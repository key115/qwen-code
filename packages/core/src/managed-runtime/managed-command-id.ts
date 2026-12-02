/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージドランタイム（managed runtime）のコマンド ID を
// 最大 128 文字（UTF-16 コード単位）に収める小さなユーティリティ。
// コマンド ID はイベント ID や attemptId を連結して作られるため長くなりうるが、
// 永続化先（ストア/外部サービス）が長さ上限を持つ想定【推測】で、上限超過時は「先頭（最大 56 文字）+ SHA-256」に縮める。
// 主な呼び出し元: managed-hook-activation.ts、managed-harness-factory.ts、managed-runtime-outcomes.ts、
// packages/cli/src/serve/hosted-text-deltas.ts など。
import { createHash } from 'node:crypto';

// 【補足】戻り値の仕様:
// - 128 文字以下ならそのまま返す（同じ入力 → 同じ ID なので冪等性（idempotency）キーとして使える）。
// - 超える場合は `<先頭 最大 56 文字>:sha256:<元の値全体の SHA-256 16 進 64 文字>` を返す。
//   56 + 8（":sha256:"）+ 64 = 128 文字となり、上限以内に収まる（先頭が短くなる場合は 128 未満）。
//   ハッシュは元の値全体から計算するので、先頭が同じでも別の値なら別 ID になる。
export function managedCommandId(value: string): string {
  if (value.length <= 128) return value;
  // 【補足】JS の文字列は UTF-16。index 55 がサロゲートペア（絵文字など U+10000 以上）の
  // 前半なら、56 で切るとペアが分断されるため 55 で切る。
  // 下の while は念のため、UTF-8 往復で値が変わる（= 孤立サロゲートを含む）間は末尾を削る。
  const split = value.codePointAt(55)! > 0xffff ? 55 : 56;
  let prefix = value.slice(0, split);
  while (Buffer.from(prefix, 'utf8').toString('utf8') !== prefix) {
    prefix = prefix.slice(0, -1);
  }
  return `${prefix}:sha256:${createHash('sha256').update(value).digest('hex')}`;
}
