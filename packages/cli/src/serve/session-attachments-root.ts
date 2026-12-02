/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen serve デーモンがセッションの添付ファイル（ユーザーが
// アップロードした画像・ファイル等）を保存するルートディレクトリを決める。
// - 既定は `<runtimeBaseDir>/tmp/<プロジェクトハッシュ>/attachments`（core の Storage.getProjectTempDir()）。
// - 環境変数 QWEN_SERVE_SESSION_ATTACHMENTS_ROOT で別の場所に差し替えられる。
// 呼び出し元: packages/cli/src/serve/server.ts（createServeApp 内）と run-qwen-serve.ts
// （ワークスペースごとのランタイム生成時）。戻り値の root/fallback はブリッジの
// sessionAttachmentsRoot / sessionAttachmentsFallbackRoot に渡される。

import { homedir } from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core';

// 【補足】添付ファイルの保存先ルートを上書きする環境変数名。
export const SESSION_ATTACHMENTS_ROOT_ENV =
  'QWEN_SERVE_SESSION_ATTACHMENTS_ROOT';

// 【補足】既定の添付保存先を返す。Storage はワークスペースのパスからプロジェクトハッシュを
// 計算し、`<runtimeBaseDir>/tmp/<hash>` を一時ディレクトリとする。その直下の `attachments`。
export function defaultSessionAttachmentsRoot(
  workspace: string,
  runtimeBaseDir: string,
): string {
  return path.join(
    new Storage(workspace, runtimeBaseDir).getProjectTempDir(),
    'attachments',
  );
}

// 【補足】環境変数で指定されたパスを絶対パスに正規化する。
// 1. `~` 単体ならホームディレクトリ。
// 2. `~/` または `~\`（Windows 区切り）で始まるなら、残りを `/` と `\` の両方で分割して
//    ホーム配下に結合する（OS を問わず両方の区切りを受け付けるため）。
// 3. それ以外はそのまま。最後に path.resolve でカレントディレクトリ基準の絶対パスにする。
// シェルを経由しない設定値では `~` が展開されないため、ここで自前展開している。
export function resolveConfiguredSessionAttachmentsRoot(
  configured: string,
): string {
  const expanded =
    configured === '~'
      ? homedir()
      : configured.startsWith('~/') || configured.startsWith('~\\')
        ? path.join(
            homedir(),
            ...configured
              .slice(2)
              .split(/[/\\]+/)
              .filter(Boolean),
          )
        : configured;
  return path.resolve(process.cwd(), expanded);
}

// 【補足】実際に使う保存先（root）と、旧来の既定場所（fallback）を返す。
// - 環境変数が未設定なら root だけ（既定の場所）。
// - 設定済みなら `<設定パス>/<プロジェクトハッシュ>/attachments` を root にし、
//   既定の場所を fallback として返す。プロジェクトハッシュは既定パスの親ディレクトリ名から
//   取り出すので、複数ワークスペースが同じ設定ルートを共有しても衝突しない。
//   fallback は【推測】設定変更前に既定の場所へ保存された添付を読み出すための参照先。
// 戻り値の型 `{ root: string; fallback?: string }` は無名のオブジェクト型（Java の小さな
// DTO クラスに相当するが、TypeScript では構造的型付けなのでクラス定義が不要）。
export function sessionAttachmentsRoots(
  workspace: string,
  runtimeBaseDir: string,
): { root: string; fallback?: string } {
  const defaultRoot = defaultSessionAttachmentsRoot(workspace, runtimeBaseDir);
  const configured = process.env[SESSION_ATTACHMENTS_ROOT_ENV]?.trim();
  if (!configured) return { root: defaultRoot };
  const projectHash = path.basename(path.dirname(defaultRoot));
  return {
    root: path.join(
      resolveConfiguredSessionAttachmentsRoot(configured),
      projectHash,
      'attachments',
    ),
    fallback: defaultRoot,
  };
}
