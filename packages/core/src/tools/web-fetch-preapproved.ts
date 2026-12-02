/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// A curated list of official code-documentation domains. This list is NOT a
// permission grant: WebFetch requires per-domain user approval for every host,
// because a GET discloses its full path/query to a third party and is an
// exfiltration channel regardless of how trusted the host is. The list's only
// job is a content optimization — a text/markdown response from one of these
// hosts may be returned to the model verbatim, skipping the summarization
// side-query — and that decision is made AFTER the fetch has already been
// permitted and completed.
//
// SECURITY WARNING: even as a passthrough gate, this list must never feed a
// sandbox/network allowlist — several of these domains (e.g. huggingface.co,
// kaggle.com, nuget.org) accept file uploads, so unrestricted network access
// to them would enable data exfiltration.
//
// 日本語
// 公式のコードドキュメント用ドメインを厳選したリスト。このリストは権限付与（permission grant）
// ではない。WebFetch はすべてのホストについてドメイン単位のユーザー承認を必要とする。GET リクエスト
// はフルパス/クエリを第三者に開示するため、ホストがどれほど信頼できても情報流出（exfiltration）の
// 経路になりうるからである。このリストの唯一の役割はコンテンツの最適化である。これらのホストからの
// text/markdown 応答は、要約用のサイドクエリを省略してモデルにそのまま返してよい。この判断は、
// fetch が既に許可され完了した「後」に行われる。
//
// セキュリティ警告: パススルー判定用であっても、このリストをサンドボックス/ネットワークの許可リスト
// に流用してはならない。いくつかのドメイン（例: huggingface.co, kaggle.com, nuget.org）はファイル
// アップロードを受け付けるため、無制限のネットワークアクセスを与えるとデータ流出が可能になる。
//
// 【補足】このファイルの役割: 上記の「要約を省略してよいドキュメントサイト」の一覧と判定関数を提供する。
// - packages/core/src/tools/web-fetch.ts が isPreapprovedUrl() を import し、リダイレクト後の
//   最終 URL が一覧に一致し、かつ応答が text/markdown なら LLM 要約を飛ばして本文を直接返す。
// - エントリは「ホスト名のみ」と「ホスト名 + パス接頭辞（例: github.com/QwenLM）」の 2 種類。

// 【補足】ReadonlySet<string> は読み取り専用ビューの型（Java の Collections.unmodifiableSet に近いが、
// 実行時ではなくコンパイル時のみの制約）。
export const PREAPPROVED_HOSTS: ReadonlySet<string> = new Set([
  // Qwen ecosystem
  // Qwen エコシステム
  'qwenlm.github.io',
  'qwen.readthedocs.io',
  'github.com/QwenLM',
  // Matches QwenLM raw files whether requested directly or via a github.com
  // blob URL (the tool rewrites those to this host before fetching).
  // QwenLM の raw ファイルに、直接リクエストされた場合も github.com の blob URL 経由の場合も一致させる
  // （ツールは fetch 前に blob URL をこのホストへ書き換える）。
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
  // .NET・C# フレームワーク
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

// An apex domain and its "www." form are the same site (same DNS owner), and
// several listed sites 301 one form to the other (cypress.io →
// www.cypress.io; php.net → www.php.net). This list now gates only the
// markdown passthrough, which is evaluated against the post-redirect final
// URL — so without this equivalence, fetching a listed apex host that
// canonicalizes to www would land on a www final URL that fails the match and
// needlessly fall back to summarization. Mirrors the www handling in
// isPermittedRedirect (utils/fetch.ts).
//
// 日本語
// apex ドメイン（例: cypress.io）とその "www." 形式は同じサイト（DNS の所有者が同じ）であり、いくつかの
// 掲載サイトは片方からもう片方へ 301 リダイレクトする（cypress.io → www.cypress.io、
// php.net → www.php.net）。現在このリストは markdown パススルーの判定にしか使われず、その判定は
// リダイレクト後の最終 URL に対して行われる。この同一視がないと、www に正規化される apex ホストを
// fetch した場合に最終 URL（www 付き）が一致せず、不要に要約へフォールバックしてしまう。
// utils/fetch.ts の isPermittedRedirect における www の扱いと揃えている。
const stripWww = (hostname: string): string => hostname.replace(/^www\./, '');

// Split once at module load: O(1) Set lookup for hostname-only entries, plus a
// small per-host path-prefix list for path-scoped entries like
// "github.com/QwenLM". Hosts are stored www-stripped; lookups strip too.
//
// 日本語
// モジュール読み込み時に 1 回だけ分割する: ホスト名のみのエントリは O(1) の Set 検索、
// "github.com/QwenLM" のようなパス限定エントリはホストごとの小さなパス接頭辞リストで扱う。
// ホストは www を除去して保存し、検索時も除去する。
// 【補足】`(() => { ... })()` は即時実行関数（IIFE）。結果を分割代入（destructuring）で 2 つの定数に
// 受け取っている。Java の static 初期化ブロックに相当する。
const { HOSTNAME_ONLY, PATH_PREFIXES } = (() => {
  const hosts = new Set<string>();
  const paths = new Map<string, string[]>();
  for (const entry of PREAPPROVED_HOSTS) {
    const slash = entry.indexOf('/');
    if (slash === -1) {
      hosts.add(stripWww(entry));
    } else {
      const host = stripWww(entry.slice(0, slash));
      // Stored lowercased; lookups lowercase too. GitHub owner names are
      // case-insensitive and unique regardless of case, so this cannot match
      // a different owner — and a casing mismatch would only cost the
      // passthrough optimization (an unnecessary summarization pass).
      // 小文字化して保存し、検索時も小文字化する。GitHub のオーナー名は大文字小文字を区別せず、
      // 大小にかかわらず一意なので、別のオーナーに誤一致することはない。また大小の不一致が起きても
      // 失うのはパススルー最適化だけ（不要な要約が 1 回走る）である。
      const prefix = entry.slice(slash).toLowerCase();
      const prefixes = paths.get(host);
      if (prefixes) {
        prefixes.push(prefix);
      } else {
        paths.set(host, [prefix]);
      }
    }
  }
  return { HOSTNAME_ONLY: hosts, PATH_PREFIXES: paths };
})();

// 【補足】ホスト名とパスがリストに一致するか判定する。ホスト名のみのエントリはホスト一致で true、
// パス限定エントリは「パスが接頭辞と完全一致」または「接頭辞 + '/' で始まる」ときだけ true。
export function isPreapprovedHost(hostname: string, pathname: string): boolean {
  const host = stripWww(hostname.toLowerCase());
  if (HOSTNAME_ONLY.has(host)) {
    return true;
  }
  const prefixes = PATH_PREFIXES.get(host);
  if (prefixes) {
    const path = pathname.toLowerCase();
    for (const prefix of prefixes) {
      // Path-segment boundary: "/QwenLM" must not match "/QwenLM-evil/x".
      // パスセグメント境界で判定する: "/QwenLM" が "/QwenLM-evil/x" に一致してはならない。
      if (path === prefix || path.startsWith(prefix + '/')) {
        return true;
      }
    }
  }
  return false;
}

// 【補足】URL 文字列版の判定。packages/core/src/tools/web-fetch.ts から呼ばれる。
// URL として解析できない場合は false（例外を外に出さない）。
export function isPreapprovedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    // Preapproval only ever applies over https: plaintext http (an explicit
    // non-default port, or a TLS-failure fallback) is trivially injectable
    // by an on-path attacker and must go through user confirmation.
    // 事前承認は https の場合にしか適用しない: 平文の http（明示的な非デフォルトポートや、TLS 失敗時の
    // フォールバック）は経路上の攻撃者が容易に内容を差し込めるため、ユーザー確認を経なければならない。
    // 【注意: 実装との差異】ファイル冒頭のコメントにあるとおり、現在このリストはユーザー確認の省略には
    // 使われず、markdown パススルー（要約の省略）の判定にのみ使われる。ここでの「ユーザー確認を経る」は
    // 古い用途の名残で、現状では「要約経路を通す」という意味になる【推測】。
    return (
      parsed.protocol === 'https:' &&
      isPreapprovedHost(parsed.hostname, parsed.pathname)
    );
  } catch {
    return false;
  }
}
