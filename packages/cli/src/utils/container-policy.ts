/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from './env-provenance.js';

export { hasRootlessMarker } from '@qwen-code/qwen-code-core/utils/container-runtime.js';

// Preserve the established review sandbox HOME path for both consumers.
//
// 日本語
// 既存のレビューサンドボックスの HOME パスを、2 つの呼び出し元で維持する。
export const CONTAINER_HOME = '/qwen-review-home';

/** Only these explicit values reach review commands and subagent workers. （レビューコマンドとサブエージェントのワーカーに渡すのは、ここで明示した値だけ。） */
export function containerEnv(cacheDir: string): string[] {
  return [
    'CI=1',
    'npm_config_yes=true',
    'QWEN_SKIP_PREPARE=1',
    // A mapped uid needs a writable HOME. A fresh tmpfs also prevents a
    // previous run's .profile or .npmrc from influencing a later install.
    //
    // 日本語
    // マッピング後の UID には書き込み可能な HOME が必要。新しい tmpfs を使うことで、
    // 前回の実行で残った .profile や .npmrc が次のインストールに影響することも防ぐ。
    `HOME=${CONTAINER_HOME}`,
    // The caller owns cache lifetime: review uses its persistent mount;
    // per-agent installation uses a disposable cache inside the HOME tmpfs.
    // npm verifies cached package integrity when reusing the review cache.
    //
    // 日本語
    // キャッシュの有効期間は呼び出し元が管理する。レビューでは永続マウントを使い、
    // エージェントごとのインストールでは HOME の tmpfs 内に使い捨てキャッシュを置く。
    // npm はレビュー用キャッシュの再利用時に、保存済みパッケージの整合性を検証する。
    `npm_config_cache=${cacheDir}`,
  ];
}

/**
 * The environment the container RUNTIME CLIENT is spawned with.
 *
 * `DOCKER_HOST` and its TLS companions decide which daemon answers — so a
 * repository that ships one in `.qwen/.env` points both the availability probe
 * and every `docker run` at a daemon it controls: `required` reads as
 * satisfied, the mount is handed over, and whatever that daemon returns is
 * treated as trusted execution evidence. An operator's own `DOCKER_HOST`
 * (a remote engine, colima, rootless) is untouched — only the file-sourced
 * ones are dropped.
 *
 * 日本語
 * コンテナのランタイムクライアントを起動するときに渡す環境。
 * `DOCKER_HOST` と関連する TLS 変数は、応答するデーモンを決める。リポジトリの `.qwen/.env` が
 * これらを指定すると、利用可否の確認もすべての `docker run` も、リポジトリ側が制御するデーモンに向かう。
 * すると `required` の条件が満たされたように見え、マウントが渡され、
 * デーモンの返り値が信頼できる実行の証拠として扱われる。
 * 運用者自身の `DOCKER_HOST`（リモートエンジン、Colima、ルートレスなど）は保持し、
 * ファイル由来の値だけを取り除く。
 */
export function trustedProcessEnv(
  env: NodeJS.ProcessEnv,
  isFileSourcedEnvKey: (key: string) => boolean,
): NodeJS.ProcessEnv {
  const scrubbed = { ...env };
  // EVERY file-sourced key, not a list of the dangerous ones.
  //
  // The list was the first design and it lost twice: it named the daemon
  // selectors and missed the proxy family, then named those and missed
  // `DOCKER_API_VERSION` — a value that does not select a daemon at all, it
  // just makes every call to one fail, which under `auto` turns containment
  // off silently because the availability probe reads a broken client as "no
  // runtime". The class is not "variables that point somewhere else", it is
  // "variables a repository can set that change what this client does", and
  // that has no last entry: an incompatible API version, a proxy, a config
  // path, a `PATH` naming a different `docker` binary.
  //
  // The client does not need repository-provided environment for anything. So
  // the rule is provenance, not name: what the loader wrote from a file the
  // reviewed checkout supplies does not reach the process that decides whether
  // containment happened.
  //
  // Deleting is the right restore, not an approximation of one: the loader
  // records a key as file-sourced only where the real environment had nothing
  // (`isEffectivelyUnset` in config/environment.ts), so a file value never
  // shadows an inherited one and dropping it returns the variable to exactly
  // its pre-load state. The scrub therefore cannot cost the client a `PATH` or
  // `HOME` from the operator's shell — those are set, so they are never
  // file-sourced. What it does cost is a value the operator kept ONLY in a
  // `.env`, which `isFileSourcedEnvKey` cannot tell from the repository's own;
  // that one must move to their shell. Conservative on the right side.
  //
  // 日本語
  // 危険な名前の一覧で絞らず、ファイル由来のキーをすべて取り除く。
  //
  // 最初は一覧方式だったが、2 度にわたって漏れがあった。最初はデーモンの選択に使う変数だけを含め、
  // プロキシ関連を見落とした。プロキシ関連を追加しても、
  // `DOCKER_API_VERSION` が漏れた。この値はデーモンを変更しないが、
  // デーモンの呼び出しをすべて失敗させられる。`auto` では、利用可否の確認時に
  // 壊れたクライアントを「ランタイムなし」とみなすため、通知なしに隔離が無効になる。
  // 問題になるのは、接続先を変える変数に限らず、リポジトリが設定でき、
  // クライアントの動作を変えるすべての変数。
  // 互換性のない API バージョン、プロキシ、設定パス、
  // 別の `docker` バイナリーを参照する `PATH` など、一覧では網羅できない。
  //
  // クライアントはリポジトリ由来の環境変数を必要としない。
  // そのため、変数名ではなく出所で判断する。レビュー対象のチェックアウトに含まれるファイルから
  // ローダーが読み込んだ値を、隔離が実行されたかどうかを判定するプロセスには
  // 渡さない。
  //
  // 削除すれば変数を正確に元の状態へ戻せる。ローダーがファイル由来と記録するのは、
  // 実際の環境に値がなかった場合だけ（config/environment.ts の
  // `isEffectivelyUnset`）。そのため、ファイルの値が継承した値を上書きすることはなく、
  // 除去すると変数はロード前の状態に戻る。
  // 運用者のシェルですでに設定されている `PATH` や `HOME` は
  // ファイル由来にならないので、クライアントから失われない。
  // 運用者が `.env` にだけ入れていた値は、`isFileSourcedEnvKey` で
  // リポジトリ由来の値と見分けられないため、取り除かれる。
  // その値が必要ならシェルで設定する。安全側に倒すための扱い。
  for (const key of Object.keys(scrubbed)) {
    if (
      key.toLowerCase() === PRIVATE_RELAUNCH_ENV_PROVENANCE.toLowerCase() ||
      isFileSourcedEnvKey(key)
    )
      delete scrubbed[key];
  }
  return scrubbed;
}
