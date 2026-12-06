/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WebFetch ツールで「ユーザーの確認なしに取得してよい」
// 事前承認（preapproved）済みのドキュメント系ホスト一覧と、その判定関数を提供する。
// - 利用元: ./web-fetch.ts（取得時のプロンプト方針の切り替え等）と、
//   ./tool-checkers/checker-registry.ts（WebFetch の権限チェッカーに isPreapprovedHost を渡す）
// - 一覧にあるホストへの GET は確認ダイアログを省略できる。それ以外は通常の許可フローに従う。
// - エントリは "host" または "host/path" 形式。後者はそのパス配下だけを許可する
//   （例: 'github.com/QwenLM' は github.com 全体ではなく QwenLM 組織配下のみ）。

/** WebFetch (GET) preapproval does not authorize other network operations. （WebFetch（GET）の事前承認は、それ以外のネットワーク操作を許可するものではない） */
// 【補足】判定関数の型。TypeScript では関数の型を type エイリアスで表せる
// （Java なら BiPredicate<String, String> 相当）。
export type PreapprovedHostChecker = (
  hostname: string,
  pathname: string,
) => boolean;

/** Build an independent matcher, indexing entries once at creation time. （独立した判定関数を作る。エントリは生成時に一度だけ索引化する） */
// 【補足】処理の流れ:
// 1. エントリを "/" の有無で分け、ホストのみ → hosts（Set）、ホスト+パス → paths（ホスト→パス接頭辞の Map）
// 2. 返す関数（クロージャ）は、ホスト完全一致なら true、そうでなければ該当ホストのパス接頭辞を照合
// 毎回リストを走査しないよう、生成時に索引を作っておくのが目的。
export function createPreapprovedHostChecker(
  entries: ReadonlySet<string>,
): PreapprovedHostChecker {
  const hosts = new Set<string>();
  const paths = new Map<string, string[]>();
  for (const entry of entries) {
    const slash = entry.indexOf('/');
    if (slash === -1) {
      hosts.add(entry);
    } else {
      const host = entry.slice(0, slash);
      const path = entry.slice(slash);
      const prefixes = paths.get(host);
      if (prefixes) prefixes.push(path);
      else paths.set(host, [path]);
    }
  }

  return (hostname, pathname) => {
    if (hosts.has(hostname)) return true;
    const prefixes = paths.get(hostname);
    if (prefixes) {
      for (const prefix of prefixes) {
        // Match the path itself or descendants, preserving segment boundaries.
        // パスそのもの、またはその配下に一致させる。区切り（/）の境界は守る。
        // 【補足】例: 接頭辞 '/QwenLM' は '/QwenLM' と '/QwenLM/qwen-code' に一致するが、
        // '/QwenLMevil' には一致しない（単純な startsWith だと誤って許可してしまう）。
        if (pathname === prefix || pathname.startsWith(prefix + '/'))
          return true;
      }
    }
    return false;
  };
}

// 【補足】事前承認するホスト（とパス）の一覧。主要言語・フレームワーク・クラウド等の
// 公式ドキュメントサイトが中心。ReadonlySet 型にして外部から変更できないようにしている。
const PREAPPROVED_HOSTS: ReadonlySet<string> = new Set([
  // Qwen ecosystem
  // Qwen 関連のサイト
  'qwenlm.github.io',
  'qwen.readthedocs.io',
  'github.com/QwenLM',
  // Matches QwenLM raw files whether requested directly or via a github.com
  // blob URL (the tool rewrites those to this host before fetching).
  // QwenLM の生ファイルに一致する。直接要求された場合も、github.com の blob URL
  // 経由の場合も対象（ツールが取得前に blob URL をこのホストへ書き換えるため）。
  'raw.githubusercontent.com/QwenLM',
  'modelcontextprotocol.io',

  // Top programming languages
  // 主要プログラミング言語
  'docs.python.org',
  'en.cppreference.com',
  'docs.oracle.com',
  'learn.microsoft.com',
  'developer.mozilla.org',
  'go.dev',
  'pkg.go.dev',
  'www.php.net',
  'docs.swift.org',
  'kotlinlang.org',
  'ruby-doc.org',
  'doc.rust-lang.org',
  'www.typescriptlang.org',

  // Web & JavaScript frameworks/libraries
  // Web・JavaScript のフレームワーク/ライブラリ
  'react.dev',
  'angular.io',
  'vuejs.org',
  'nextjs.org',
  'expressjs.com',
  'nodejs.org',
  'bun.sh',
  'jquery.com',
  'getbootstrap.com',
  'tailwindcss.com',
  'd3js.org',
  'threejs.org',
  'redux.js.org',
  'webpack.js.org',
  'jestjs.io',
  'reactrouter.com',

  // Python frameworks & libraries
  // Python のフレームワーク・ライブラリ
  'docs.djangoproject.com',
  'flask.palletsprojects.com',
  'fastapi.tiangolo.com',
  'pandas.pydata.org',
  'numpy.org',
  'www.tensorflow.org',
  'pytorch.org',
  'scikit-learn.org',
  'matplotlib.org',
  'requests.readthedocs.io',
  'jupyter.org',

  // PHP frameworks
  // PHP フレームワーク
  'laravel.com',
  'symfony.com',
  'wordpress.org',

  // Java frameworks & libraries
  // Java のフレームワーク・ライブラリ
  'docs.spring.io',
  'hibernate.org',
  'tomcat.apache.org',
  'gradle.org',
  'maven.apache.org',

  // .NET & C# frameworks
  // .NET・C# のフレームワーク
  'asp.net',
  'dotnet.microsoft.com',
  'nuget.org',
  'blazor.net',

  // Mobile development
  // モバイル開発
  'reactnative.dev',
  'docs.flutter.dev',
  'developer.apple.com',
  'developer.android.com',

  // Data science & machine learning
  // データサイエンス・機械学習
  'keras.io',
  'spark.apache.org',
  'huggingface.co',
  'www.kaggle.com',

  // Databases
  // データベース
  'www.mongodb.com',
  'redis.io',
  'www.postgresql.org',
  'dev.mysql.com',
  'www.sqlite.org',
  'graphql.org',
  'prisma.io',

  // Cloud & DevOps
  // クラウド・DevOps
  'docs.aws.amazon.com',
  'cloud.google.com',
  'kubernetes.io',
  'www.docker.com',
  'www.terraform.io',
  'www.ansible.com',
  'vercel.com/docs',
  'docs.netlify.com',
  'devcenter.heroku.com',

  // Testing & monitoring
  // テスト・監視
  'cypress.io',
  'selenium.dev',

  // Game development
  // ゲーム開発
  'docs.unity.com',
  'docs.unrealengine.com',

  // Other essential tools
  // その他の必須ツール
  'git-scm.com',
  'nginx.org',
  'httpd.apache.org',
]);

// 【補足】既定の一覧で作った判定関数。web-fetch.ts と checker-registry.ts から使われる。
export const isPreapprovedHost =
  createPreapprovedHostChecker(PREAPPROVED_HOSTS);
