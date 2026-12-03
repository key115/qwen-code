/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execInternalGit } from './internalGit.js';
import {
  getErrorMessage,
  type ExtensionInstallMetadata,
} from '@qwen-code/core';

// 【補足】このファイルの役割: スキル等を Git リポジトリからインストールする際に、リポジトリを取得する。
// 主な呼び出し元: utils/skillUtils.ts。git コマンドの実行は internalGit.ts の execInternalGit() に任せる。

/**
 * Clones a Git repository to a specified local path.
 * @param installMetadata The repository source and optional ref to check out.
 * @param destination The destination path to clone the repository to.
 */
// Git リポジトリを指定したローカルパスにクローンする。
// 引数：installMetadata：リポジトリの取得元と、任意のチェックアウト対象 ref。
// 引数：destination：リポジトリをクローンする先のパス。
export async function cloneFromGit(
  installMetadata: ExtensionInstallMetadata,
  destination: string,
): Promise<void> {
  // 【補足】処理の流れ:
  //  1. 環境変数 GITHUB_TOKEN があり、取得元が https://github.com/... なら、URL のユーザー名部分に
  //     トークンを埋め込む（https://<token>@github.com/...）。プライベートリポジトリを認証付きで取得するため。
  //  2. `git clone --depth 1`（最新 1 コミットだけの浅いクローン）で destination に取得。
  //     `--` は「以降はオプションではなく引数」を示し、URL が "-" で始まる場合のオプション注入を防ぐ。
  //  3. リモート名を調べ、ref（ブランチ・タグ・コミット。未指定なら HEAD）を fetch し、FETCH_HEAD をチェックアウトする。
  // どこで失敗しても、取得元を含むエラーメッセージに包み直して投げ直す（cause に元の例外を保持）。
  try {
    let sourceUrl = installMetadata.source;
    const token = process.env['GITHUB_TOKEN'];
    if (token) {
      try {
        const parsedUrl = new URL(sourceUrl);
        if (
          parsedUrl.protocol === 'https:' &&
          parsedUrl.hostname === 'github.com'
        ) {
          if (!parsedUrl.username) {
            parsedUrl.username = token;
          }
          sourceUrl = parsedUrl.toString();
        }
      } catch {
        // If source is not a valid URL, we don't inject the token.
        // 取得元が有効な URL でなければトークンを挿入しない。
      }
    }
    await execInternalGit(
      ['clone', '--depth', '1', '--', sourceUrl, './'],
      destination,
    );

    const remotes = (await execInternalGit(['remote'], destination))
      .trim()
      .split('\n')
      .filter(Boolean);
    if (remotes.length === 0) {
      throw new Error(
        `Unable to find any remotes for repo ${installMetadata.source}`,
      );
    }

    const refToFetch = installMetadata.ref || 'HEAD';

    await execInternalGit(['fetch', '--', remotes[0], refToFetch], destination);

    // After fetching, checkout FETCH_HEAD to get the content of the fetched ref.
    // フェッチ後は FETCH_HEAD をチェックアウトして、取得した参照の内容を取り出す。
    await execInternalGit(['checkout', 'FETCH_HEAD'], destination);
  } catch (error) {
    throw new Error(
      `Failed to clone Git repository from ${installMetadata.source} ${getErrorMessage(error)}`,
      {
        cause: error,
      },
    );
  }
}
