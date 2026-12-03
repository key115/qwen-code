/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { stat } from 'node:fs/promises';

import type { MarketplaceSource } from './schemas.js';
import { checkGitAvailable } from './pluginGit.js';

// 【補足】このファイルの役割: `/plugin marketplace add <入力>` などでユーザーが入力した文字列を解析し、
// マーケットプレイスの取得元（MarketplaceSource: git / github / url / file / directory）に変換する。
// 呼び出し元: management/marketplaceOperations.ts（マーケットプレイス追加処理）。
// 判定順序（先にマッチしたものが勝つ）:
//   1. SSH 形式の git URL（例: git@github.com:owner/repo.git#main）
//   2. http(s) URL（.git や Azure DevOps の /_git/ → git、github.com → git、それ以外 → url）
//   3. ローカルパス（./ ../ / ~ や Windows パス）→ file（.json のみ）または directory
//   4. GitHub 短縮形（owner/repo、owner/repo#ref、owner/repo@ref）→ github
//   5. どれでもなければ null（形式不明）

/**
 * Parse a marketplace input string into a MarketplaceSource.
 *
 * 日本語
 * マーケットプレイスの入力文字列を MarketplaceSource に変換する。
 *
 * @returns MarketplaceSource, an error object, or null if format is unrecognized （MarketplaceSource、エラーオブジェクト、または形式を認識できなければ null）
 */
export async function parseMarketplaceInput(
  input: string,
): Promise<MarketplaceSource | { error: string } | null> {
  const trimmed = input.trim();

  // Handle git SSH URLs with any valid username
  // Supports: user@host:path, user@host:path.git, and with #ref suffix
  // 任意のユーザー名を持つ git の SSH URL を扱う。
  // 対応形式: user@host:path、user@host:path.git、およびそれらに #ref（ブランチ/タグ）を付けたもの
  // 【補足】正規表現のグループ 1 が URL 本体、グループ 3 が # 以降の ref。SSH は git コマンドが
  // 必須なので、git が無ければエラーを返す。
  const sshMatch = trimmed.match(
    /^([a-zA-Z0-9._-]+@[^:]+:.+?(?:\.git)?)(#(.+))?$/,
  );
  if (sshMatch?.[1]) {
    const gitAvailable = await checkGitAvailable();
    if (!gitAvailable) {
      return {
        error: 'Git is not available. Cannot use SSH URLs without git.',
      };
    }
    const url = sshMatch[1];
    const ref = sshMatch[3];
    return ref ? { source: 'git', url, ref } : { source: 'git', url };
  }

  // Handle URLs
  // http(s) の URL を扱う（# 以降は ref として切り離す）
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const fragmentMatch = trimmed.match(/^([^#]+)(#(.+))?$/);
    const urlWithoutFragment = fragmentMatch?.[1] || trimmed;
    const ref = fragmentMatch?.[3];

    // Detect git repos: .git suffix or Azure DevOps /_git/ pattern
    // git リポジトリの検出: 末尾が .git、または Azure DevOps の /_git/ パターン
    if (
      urlWithoutFragment.endsWith('.git') ||
      urlWithoutFragment.includes('/_git/')
    ) {
      return ref
        ? { source: 'git', url: urlWithoutFragment, ref }
        : { source: 'git', url: urlWithoutFragment };
    }

    // Parse URL to check hostname for GitHub
    // URL を解析してホスト名が GitHub かを確認する
    // 【補足】https://github.com/owner/repo のような URL は .git を補って git ソースとして扱う。
    // それ以外の URL（marketplace.json を直接配信するサーバー等）は 'url' ソースになる。
    let url: URL;
    try {
      url = new URL(urlWithoutFragment);
    } catch {
      return { source: 'url', url: urlWithoutFragment };
    }

    if (url.hostname === 'github.com' || url.hostname === 'www.github.com') {
      const match = url.pathname.match(/^\/([^/]+\/[^/]+?)(\/|\.git|$)/);
      if (match?.[1]) {
        const gitUrl = urlWithoutFragment.endsWith('.git')
          ? urlWithoutFragment
          : `${urlWithoutFragment}.git`;
        return ref
          ? { source: 'git', url: gitUrl, ref }
          : { source: 'git', url: gitUrl };
      }
    }
    return { source: 'url', url: urlWithoutFragment };
  }

  // Handle local paths
  // ローカルパスを扱う
  // 【補足】`~` はホームディレクトリに展開してから絶対パス化する。存在しなければエラー。
  // ファイルなら marketplace.json（.json）であること、ディレクトリならそのまま directory ソース。
  const isWindows = process.platform === 'win32';
  const isWindowsPath =
    isWindows &&
    (trimmed.startsWith('.\\') ||
      trimmed.startsWith('..\\') ||
      /^[a-zA-Z]:[/\\]/.test(trimmed));

  if (
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    isWindowsPath
  ) {
    const resolvedPath = resolve(
      trimmed.startsWith('~') ? trimmed.replace(/^~/, homedir()) : trimmed,
    );

    let stats;
    try {
      stats = await stat(resolvedPath);
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException).code;
      return {
        error:
          code === 'ENOENT'
            ? `Path does not exist: ${resolvedPath}`
            : `Cannot access path: ${resolvedPath} (${code ?? e})`,
      };
    }

    if (stats.isFile()) {
      if (resolvedPath.endsWith('.json')) {
        return { source: 'file', path: resolvedPath };
      }
      return {
        error: `File path must point to a .json file (marketplace.json), but got: ${resolvedPath}`,
      };
    }
    if (stats.isDirectory()) {
      return { source: 'directory', path: resolvedPath };
    }
    return {
      error: `Path is neither a file nor a directory: ${resolvedPath}`,
    };
  }

  // Handle GitHub shorthand (owner/repo, owner/repo#ref, owner/repo@ref)
  // GitHub の短縮形（owner/repo、owner/repo#ref、owner/repo@ref）を扱う
  // 【補足】先頭が @ のもの（npm のスコープ名 @scope/pkg 等）や ':' を含むものは対象外として null。
  if (trimmed.includes('/') && !trimmed.startsWith('@')) {
    if (trimmed.includes(':')) return null;
    const fragmentMatch = trimmed.match(/^([^#@]+)(?:[#@](.+))?$/);
    const repo = fragmentMatch?.[1] || trimmed;
    const ref = fragmentMatch?.[2];
    return ref ? { source: 'github', repo, ref } : { source: 'github', repo };
  }

  return null;
}
