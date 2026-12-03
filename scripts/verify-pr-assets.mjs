/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PR 検証（verify-pr）で作った証拠スクリーンショット（PNG）を、専用の
// 公開アセット用 GitHub リポジトリの専用ブランチへ GitHub Contents API でコミットし、
// PR コメントに貼れる raw.githubusercontent.com の URL（コミット SHA 固定）を標準出力に返す CLI。
// 呼び出し元: .qwen/skills/verify-pr/SKILL.md、.github/workflows/qwen-triage.yml。
// テストは scripts/tests/verify-pr-assets.test.js（api 引数に偽の関数を注入して検証）。
// 本体リポジトリ（QwenLM/qwen-code やレビュー対象リポジトリ）や既定ブランチへの書き込みは拒否する
// （検証用画像で本体の履歴を汚したり、誤って保護すべきブランチに書いたりしないため）。

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// 【補足】`gh api` コマンドで GitHub REST API を呼ぶ関数を作って返す（クロージャ）。
// 戻り値の関数は (method, endpoint, payload) を受け取り、JSON をパースして返す。
// deadline（全体の締め切り時刻）を共有し、各呼び出しのタイムアウトを「最大 20 秒、かつ残り時間以内」にする。
// 失敗時は stderr から "HTTP 404" などのステータスを抜き出して error.status に入れ、
// 呼び出し側が 404（存在しない）/ 409・422（競合）を区別できるようにする。
function githubApi(deadline) {
  return (method, endpoint, payload) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Screenshot upload timed out');
    const args = [
      'api',
      '--hostname',
      'github.com',
      '--method',
      method,
      endpoint,
    ];
    if (payload) args.push('--input', '-');
    try {
      return JSON.parse(
        execFileSync('gh', args, {
          input: payload ? JSON.stringify(payload) : undefined,
          encoding: 'utf8',
          timeout: Math.min(20_000, remaining),
          stdio: ['pipe', 'pipe', 'pipe'],
          maxBuffer: 4 * 1024 * 1024,
        }),
      );
    } catch (error) {
      const detail = String(error.stderr || error.message).trim();
      const failure = new Error(`${method} ${endpoint}: ${detail}`);
      failure.status = Number(detail.match(/HTTP (\d{3})/)?.[1]);
      throw failure;
    }
  };
}

// 【補足】画像をアップロードして公開 URL のプレフィックスを返す。処理の流れ:
// 1. 入力検証: repo は "owner/name" 形式で本体リポジトリでないこと、branch/prefix は安全な文字だけで
//    ".." や "." 始まり・".lock" 終わりの要素を含まないこと（パス走査や不正な git ref 名を防ぐ）
// 2. 画像検証: 1〜8 枚、ファイル名が安全、重複なし、通常ファイル、2 MiB 以下、PNG のマジックナンバー一致
// 3. リポジトリ確認: 公開リポジトリで、トークンに書き込み権限があり、branch が既定ブランチでないこと
// 4. ブランチが無ければ既定ブランチの先頭から作成（422 = 他プロセスが同時に作成済みなら、再取得して続行）
// 5. 各画像を Contents API で PUT。既存ファイルなら sha を付けて更新。409/422（同時更新の競合）なら最大 3 回まで再試行
// 6. 最後のコミット SHA を使った URL を返す（ブランチ名ではなく SHA なので、後で上書きされても内容が変わらない）
// api 引数は既定で 240 秒の締め切り付き githubApi。テストでは偽物を渡す。
export function publishAssets(
  { repo, branch, prefix, files, reviewedRepo },
  api = githubApi(Date.now() + 240_000),
) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo || '') ||
    [reviewedRepo, 'QwenLM/qwen-code'].some(
      (source) => source && source.toLowerCase() === repo.toLowerCase(),
    )
  ) {
    throw new Error(
      'Set QWEN_VERIFY_ASSETS_REPO to a dedicated external assets repository',
    );
  }
  for (const value of [branch, prefix]) {
    if (
      !/^[\w-][\w./-]*$/.test(value || '') ||
      value.includes('..') ||
      value
        .split('/')
        .some(
          (part) =>
            !part ||
            part.startsWith('.') ||
            part.endsWith('.') ||
            part.endsWith('.lock'),
        )
    )
      throw new Error('Invalid assets branch or path prefix');
  }
  if (!files.length || files.length > 8)
    throw new Error('Expected 1–8 PNG images');
  const names = new Set();
  const images = files.map((file) => {
    const name = basename(file);
    const stat = lstatSync(file);
    if (
      !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,75}\.png$/.test(name) ||
      names.has(name) ||
      !stat.isFile() ||
      stat.size > 2097152
    ) {
      throw new Error(
        'Images must be unique regular PNG files, at most 2 MiB each',
      );
    }
    const data = readFileSync(file);
    // 【補足】PNG ファイルの先頭 8 バイトのシグネチャ（\x89PNG\r\n\x1a\n）で本当に PNG かを確認する。
    if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
      throw new Error(`Invalid PNG: ${name}`);
    }
    names.add(name);
    return { name, content: data.toString('base64') };
  });
  const root = `repos/${repo}`;
  const metadata = api('GET', root);
  if (metadata.private !== false)
    throw new Error('Assets repository must be public');
  if (metadata.permissions?.push === false)
    throw new Error('Token cannot write to assets repository');
  if (branch === metadata.default_branch)
    throw new Error('Use a dedicated assets branch, not the default branch');
  const ref = `${root}/git/ref/heads/${branch}`;
  try {
    api('GET', ref);
  } catch (error) {
    if (error.status !== 404) throw error;
    const base = api('GET', `${root}/git/ref/heads/${metadata.default_branch}`);
    try {
      api('POST', `${root}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: base.object.sha,
      });
    } catch (createError) {
      if (createError.status !== 422) throw createError;
      api('GET', ref);
    }
  }
  let commit;
  for (const { name, content } of images) {
    const endpoint = `${root}/contents/${prefix}/${name}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      let sha;
      try {
        sha = api('GET', `${endpoint}?ref=${encodeURIComponent(branch)}`).sha;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      try {
        const result = api('PUT', endpoint, {
          message: `ci: publish verification evidence (${prefix})\n\nCo-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>`,
          branch,
          content,
          ...(sha ? { sha } : {}),
        });
        commit = result.commit.sha;
        break;
      } catch (error) {
        if (attempt === 2 || ![409, 422].includes(error.status)) throw error;
      }
    }
  }
  if (!/^[a-f0-9]{40}$/.test(commit || ''))
    throw new Error('Missing uploaded commit SHA');
  return `https://raw.githubusercontent.com/${repo}/${commit}/${prefix}`;
}

// 【補足】直接実行されたときだけ動く CLI 部分。オプションが無ければ環境変数
// QWEN_VERIFY_ASSETS_REPO / QWEN_VERIFY_ASSETS_BRANCH（既定 'pr-assets'）/ GITHUB_REPOSITORY を使う。
// 位置引数がアップロードする PNG ファイルのパス。成功すると URL のプレフィックスを 1 行出力する。
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        'assets-repo': { type: 'string' },
        'assets-branch': { type: 'string' },
        'reviewed-repo': { type: 'string' },
        prefix: { type: 'string' },
      },
      allowPositionals: true,
    });
    console.log(
      publishAssets({
        repo: (
          values['assets-repo'] ||
          process.env.QWEN_VERIFY_ASSETS_REPO ||
          ''
        ).trim(),
        branch: (
          values['assets-branch'] ||
          process.env.QWEN_VERIFY_ASSETS_BRANCH ||
          'pr-assets'
        ).trim(),
        reviewedRepo: values['reviewed-repo'] || process.env.GITHUB_REPOSITORY,
        prefix: values.prefix,
        files: positionals,
      }),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
