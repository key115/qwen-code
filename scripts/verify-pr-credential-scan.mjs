#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Refuses credential-shaped ignored files in a `/verify-pr` round tree.
 *
 * The isolation gate checks known environment names and home-relative paths,
 * and `verify-pr-prepare.mjs` refuses untracked files; a gitignored credential
 * file is invisible to both. This scan lists ignored files one by one (git
 * status collapses ignored directories into one line, which is why a widened
 * pathspec set used to refuse every installed tree) and matches the basenames
 * a provider key or certificate typically uses.
 *
 * Installed dependencies and build output are excluded at any depth: a
 * workspace package's own `node_modules` and `dist` are as irrelevant as the
 * root ones, and `node_modules` alone ships hundreds of `credentials*` files.
 * The pathspecs both restrict enumeration to credential-shaped names and
 * exclude those directories, so an installed tree's multi-megabyte ignored
 * listing never reaches the output buffer. A credential file placed in the
 * project (including a nested ignored directory) is still reported. Two
 * exclusions are deliberate: credentials inside `node_modules`/`dist` are
 * accepted as installed/build content, and a nested git repository is refused
 * outright because git will not descend into it — scan that clone separately.
 *
 * 日本語
 * `/verify-pr` のラウンド用ツリーに、認証情報（credential）らしき名前の
 * gitignore 済みファイルがあれば拒否する。
 *
 * 隔離ゲート（isolation gate）は既知の環境変数名とホーム相対パスを確認し、
 * `verify-pr-prepare.mjs` は未追跡（untracked）ファイルを拒否するが、
 * gitignore された認証情報ファイルはどちらからも見えない。このスキャンは
 * ignored ファイルを 1 件ずつ列挙し（git status は ignored ディレクトリを 1 行に
 * まとめてしまうため。以前はパススペックを広げた結果、依存をインストール済みの
 * ツリーをすべて拒否してしまっていた）、プロバイダーのキーや証明書がよく使う
 * ファイル名（basename）と照合する。
 *
 * インストール済み依存とビルド出力はどの深さでも除外する。ワークスペース
 * パッケージ内の `node_modules` や `dist` もルートのものと同じく無関係で、
 * `node_modules` だけでも `credentials*` という名前のファイルが数百個ある。
 * パススペック（pathspec）は列挙対象を認証情報らしい名前に絞りつつ、これらの
 * ディレクトリを除外するので、数 MB に及ぶ ignored 一覧が出力バッファに
 * 届くことはない。プロジェクト内（ignored のネストしたディレクトリも含む）に
 * 置かれた認証情報ファイルは引き続き報告される。意図的な除外は 2 つ:
 * `node_modules`/`dist` 内の認証情報はインストール/ビルド成果物として許容し、
 * ネストした git リポジトリは git がその中に降りていかないため丸ごと拒否する
 * （そのクローンは別途スキャンすること）。
 *
 * 【補足】このファイルの役割: `/verify-pr` スキル（.qwen/skills/verify-pr/SKILL.md）が
 * コンテナ内で `node /trusted-scripts/verify-pr-credential-scan.mjs /work` として実行し、
 * 失敗したら隔離ゲート（verify-pr-prepare.mjs --require-isolation）へ進まない。
 * PR のコードを LLM エージェントに検証させる前に「秘密情報が作業ツリーに紛れ込んで
 * いないか」を確かめる最後の砦で、チェックは次の 3 段階:
 *   1. nestedGitRepos(): ネストした git リポジトリ（中身を git が見ない）を拒否
 *   2. credentialBearingConfig(): .git/config 内のトークン入り URL や認証ヘッダーを拒否
 *   3. gitScanArgs() + isCredentialShaped(): 認証情報らしい名前の ignored ファイルを列挙
 * テストは scripts/tests/verify-pr-credential-scan.test.js。
 *
 * Usage:
 *   node scripts/verify-pr-credential-scan.mjs <root>
 *
 * 使い方: 上記。引数 <root> は検査対象の git 作業ツリーのルート。
 * 終了コード: 0 = 問題なし、1 = 認証情報らしきエントリを検出（または git 失敗）、2 = 使い方の誤り。
 *
 * Exit codes: 0 clean, 1 credential-shaped entries found, 2 usage error.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';

// 【補足】認証情報らしいファイル名（basename）の正規表現。.env 系、秘密鍵・証明書
// （.pem/.key/.p12/.pfx、id_rsa 等の SSH 鍵）、名前に credentials を含むもの、
// .npmrc/.netrc（レジストリ・ホストのトークンを持てる）、GitHub Actions の
// google-github-actions/auth が書く gha-creds-*.json などを対象にする。
// 下の CREDENTIAL_PATHSPECS（git 側の絞り込み）と対になっており、こちらは JS 側の最終判定。
const CREDENTIAL_BASENAME =
  /^(?:\.env.*|.*\.env|.*\.env~|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|.*credentials.*|\.git-credentials|\.npmrc|\.netrc|gha-creds-.*\.json)$/;

// Git applies these pathspecs while enumerating, before any output is
// buffered: a full ignored listing of an installed checkout is several MB and
// used to overflow spawnSync's buffer before the JS filter could run.
//
// 日本語
// git はこれらのパススペックを列挙中（出力をバッファする前）に適用する。
// インストール済みチェックアウトの ignored 一覧は全体で数 MB になり、以前は
// JS 側のフィルターが動く前に spawnSync のバッファ（maxBuffer）を溢れさせていた。
// 【補足】`:(glob)` は git のパススペック「マジック」で、`**` を glob として解釈させる。
// `:(exclude,glob)` は除外指定。末尾 2 行で node_modules と dist を丸ごと除外する。
const CREDENTIAL_PATHSPECS = [
  ':(glob)**/.env',
  ':(glob)**/.env*',
  ':(glob)**/*.env',
  ':(glob)**/*.env~',
  ':(glob)**/*.pem',
  ':(glob)**/*.key',
  ':(glob)**/*.p12',
  ':(glob)**/*.pfx',
  ':(glob)**/id_rsa*',
  ':(glob)**/id_ed25519*',
  ':(glob)**/id_ecdsa*',
  ':(glob)**/id_dsa*',
  ':(glob)**/*credentials*',
  ':(glob)**/.git-credentials',
  ':(glob)**/.npmrc',
  ':(glob)**/.netrc',
  ':(glob)**/gha-creds-*.json',
  ':(exclude,glob)**/node_modules/**',
  ':(exclude,glob)**/dist/**',
];

// A nested clone is a repository git does not descend into, so a credential
// file inside it would silently pass an ignored-file scan. Dependencies and
// build output keep their own exclusion: a vendored `.git` is no more a
// project credential than a vendored `.env`.
//
// 日本語
// ネストしたクローンは git が中に降りていかないリポジトリなので、その中の
// 認証情報ファイルは ignored ファイルのスキャンを黙って通過してしまう。
// 依存とビルド出力は同じく除外する。同梱（vendored）された `.git` は、
// 同梱された `.env` と同様にプロジェクトの認証情報ではない。
const NESTED_REPO_PATHSPECS = [
  ':(glob)**/.git',
  ':(exclude,glob)**/node_modules/**',
  ':(exclude,glob)**/dist/**',
];

// 【補足】パスの各セグメントにこの名前が含まれていれば除外する（JS 側での除外判定用。
// nestedGitRepos() の excluded() で使う）。
const EXCLUDED_SEGMENTS = new Set(['node_modules', 'dist']);

/** True for a path whose basename is credential-shaped. （basename が認証情報らしい名前なら true） */
export function isCredentialShaped(path) {
  const name = basename(path);
  // A public key is not a credential; refusing id_rsa.pub would be noise.
  // 公開鍵は認証情報ではない。id_rsa.pub まで拒否するのはノイズになる。
  if (name.endsWith('.pub')) return false;
  return CREDENTIAL_BASENAME.test(name);
}

// 【補足】ignored ファイル列挙用の `git ls-files` 引数を組み立てる。
//   --others --ignored --exclude-standard: 追跡外かつ .gitignore 等で無視されたファイル
//   -z: NUL 区切り出力（改行を含むファイル名でも安全に分割できる）
// export しているのはテストから引数を検証するため【推測】。
export function gitScanArgs(root) {
  return [
    '-C',
    root,
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
    '--',
    ...CREDENTIAL_PATHSPECS,
  ];
}

/**
 * Returns the nested repositories found under `root`, sorted. Three surfaces
 * are enumerated, because git collapses a nested working tree to a directory
 * entry on each of them: an ignored clone, an untracked NON-ignored clone
 * (the shape a round's own `git clone` leaves behind), and a populated
 * submodule (a mode-160000 gitlink whose directory carries a `.git`).
 * Dependencies and build output keep their exclusion on every surface: a
 * vendored `.git` is no more a project credential than a vendored `.env`.
 *
 * 日本語
 * `root` 配下で見つかったネストした git リポジトリをソートして返す。git は
 * ネストした作業ツリーをどの経路でもディレクトリ 1 件にまとめてしまうため、
 * 3 つの経路を列挙する: ignored なクローン、ignored でない未追跡クローン
 * （ラウンド中の `git clone` が残す形）、中身のあるサブモジュール（`.git` を持つ
 * mode-160000 の gitlink）。どの経路でも依存とビルド出力は除外する。
 *
 * 【補足】`{ maxBuffer = ... } = {}` は「オプションオブジェクトの分割代入＋既定値」。
 * Java のオーバーロードの代わりに、省略可能な名前付き引数として使う TypeScript/JS の定石。
 * maxBuffer は spawnSync が受け取る標準出力の上限（既定 8 MiB）で、超えると失敗する。
 * 戻り値が空配列ならネストなし。git が失敗したら例外を投げ、呼び出し元
 * scanIgnoredCredentials() で「拒否」として扱われる（失敗を「問題なし」にしない設計）。
 */
export function nestedGitRepos(root, { maxBuffer = 8 * 1024 * 1024 } = {}) {
  const git = (args) => {
    const result = spawnSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer,
    });
    if (result.status !== 0) {
      throw new Error(
        `could not list nested repositories: ${(result.stderr || '').trim() || 'git failed'}`,
      );
    }
    return result.stdout;
  };
  // 【補足】パスのどこかに node_modules / dist セグメントがあれば除外対象。
  const excluded = (path) =>
    path.split('/').some((segment) => EXCLUDED_SEGMENTS.has(segment));
  const found = new Set();
  // 【補足】経路 1: ignored なネスト・クローン（`.git` を含むパスを列挙）。
  // 末尾の `/`（ディレクトリ表記）を取り除いて正規化する。
  const ignored = git([
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '-z',
    '--',
    ...NESTED_REPO_PATHSPECS,
  ]);
  for (const path of ignored.split('\0')) {
    if (!path || excluded(path)) continue;
    found.add(path.replace(/\/$/, ''));
  }
  // 【補足】経路 2: ignored でない未追跡のクローン。git はネストしたリポジトリを
  // `dir/` という末尾スラッシュ付き 1 件で返すので、その中に `.git` があるか確認する。
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
  for (const entry of untracked.split('\0')) {
    if (!entry.endsWith('/') || excluded(entry)) continue;
    if (existsSync(join(root, entry, '.git'))) {
      found.add(entry.replace(/\/$/, ''));
    }
  }
  // 【補足】経路 3: サブモジュール。`ls-files --stage` の各行は
  // `<mode> <object> <stage>\t<path>` 形式で、mode 160000 が gitlink（サブモジュール）。
  const staged = git(['ls-files', '--stage', '-z']);
  for (const record of staged.split('\0')) {
    if (!record.startsWith('160000 ')) continue;
    const tab = record.indexOf('\t');
    const path = tab === -1 ? '' : record.slice(tab + 1);
    if (!path || excluded(path)) continue;
    // An unpopulated gitlink has no working tree to read; its URL is covered
    // by the config value scan instead.
    // 中身のない（未初期化の）gitlink には読むべき作業ツリーがない。その URL は
    // 代わりに config の値スキャン（credentialBearingConfig）でカバーされる。
    if (existsSync(join(root, path, '.git'))) found.add(path);
  }
  return [...found].sort();
}

/**
 * Returns local config entries that carry a credential PR code could read
 * with plain `git config`. The scan inspects VALUES, not a list of keys: any
 * config value can hold a URL with a token (`http.proxy`, a novel mirror
 * key, tomorrow's sibling of `pushurl`), so a key allowlist never converges.
 * A value hits when it embeds http(s) userinfo or when it is an
 * `Authorization` / `Proxy-Authorization` header (the RFC 7235 pair GitHub
 * Actions writes into `http.*.extraheader`); other header names stay clean.
 * The two URL-bearing KEY families are judged too: `url.*.insteadOf` /
 * `url.*.pushInsteadOf` rewrites and `http.<url>.*` sections carry their URL
 * in the key, not the value. On an http(s) URL any userinfo counts — a token
 * used as the username (`https://<pat>@…`) is as readable as `user:pass@` —
 * except the bare conventional account name `git@` in any spelling, which
 * carries no secret, matching `ssh://git@…`. `--includes` follows
 * `include.path` the way the `git config --get` PR code uses does, and
 * `--list --null` frames each `key\nvalue` record so a multi-line value
 * cannot forge entries. When `extensions.worktreeConfig` is set, ordinary
 * `git config --get` also reads `.git/config.worktree`, so that scope (with
 * its includes) is enumerated too — `--local` alone would report a
 * credential there as clean. The file is optional: absent means an empty
 * scope, while an existing but unreadable or malformed one refuses. A
 * `credential.helper` COMMAND is out of this
 * URL/header contract by design (see the design record); prepare disables
 * helpers for its own reads.
 *
 * 日本語
 * PR のコードが素の `git config` で読めてしまう認証情報を含むローカル config
 * エントリを返す。スキャンはキーの一覧ではなく「値」を調べる。どの config 値でも
 * トークン付き URL を保持し得る（`http.proxy`、未知のミラー用キー、将来の
 * `pushurl` の兄弟キーなど）ため、キーの許可リスト方式では網羅しきれない。
 * 値が http(s) の userinfo（`user:pass@` 部分）を含むか、`Authorization` /
 * `Proxy-Authorization` ヘッダー（GitHub Actions が `http.*.extraheader` に書く
 * RFC 7235 の 2 つ）であればヒットとする。他のヘッダー名は対象外。
 * URL を「キー側」に持つ 2 系統も判定する: `url.*.insteadOf` /
 * `url.*.pushInsteadOf` の書き換えと、`http.<url>.*` セクション。http(s) URL では
 * userinfo は何であれヒット扱い（ユーザー名にトークンを入れた `https://<pat>@…` も
 * `user:pass@` と同様に読める）。ただし慣例のアカウント名 `git@`（大文字小文字問わず）
 * だけは秘密を含まないので除外する（`ssh://git@…` と同じ扱い）。
 * `--includes` は PR コードが使う `git config --get` と同じく `include.path` を辿り、
 * `--list --null` は各レコードを `key\nvalue` 形式に区切るので、複数行の値で
 * 偽のエントリを捏造できない。`extensions.worktreeConfig` が有効なら、通常の
 * `git config --get` は `.git/config.worktree` も読むため、そのスコープ
 * （と include）も列挙する。`--local` だけだとそこにある認証情報を見逃す。
 * このファイルは任意で、無ければ空スコープ扱い、存在するが読めない/壊れている
 * 場合は拒否する。`credential.helper` のコマンドは設計上この URL/ヘッダー契約の
 * 対象外（設計記録参照）で、prepare は自身の読み取りではヘルパーを無効化する。
 *
 * 【補足】戻り値はヒットしたキー名の配列（重複なし）。空なら問題なし。
 * 呼び出し元は scanIgnoredCredentials()。
 */
export function credentialBearingConfig(
  root,
  { maxBuffer = 8 * 1024 * 1024 } = {},
) {
  // 【補足】指定スコープ（--local / --worktree）の config を NUL 区切りで全件取得する。
  // git が失敗したら例外（＝拒否）にする。
  const readScope = (scope) => {
    const result = spawnSync(
      'git',
      ['-C', root, 'config', scope, '--includes', '--list', '--null'],
      { encoding: 'utf8', maxBuffer },
    );
    if (result.status !== 0) {
      throw new Error(
        `could not read local git config: ${(result.stderr || '').trim() || 'git failed'}`,
      );
    }
    return result.stdout;
  };
  // 【補足】extensions.worktreeConfig が true かどうかを確認する。
  // こちらは失敗しても例外にせず、「無効」とみなして --local だけを読む。
  const worktreeConfig = spawnSync(
    'git',
    [
      '-C',
      root,
      'config',
      '--local',
      '--includes',
      '--bool',
      'extensions.worktreeConfig',
    ],
    { encoding: 'utf8', maxBuffer },
  );
  const scopes = ['--local'];
  if (worktreeConfig.status === 0 && worktreeConfig.stdout.trim() === 'true') {
    // Enabling the extension does not require the file to exist: an absent
    // optional config.worktree is an EMPTY scope (explicit `--worktree
    // --list` would exit 128 on it and false-refuse a clean repo). An
    // existing but unreadable or malformed file still refuses, because
    // readScope throws on any git error.
    //
    // 日本語
    // 拡張を有効にしてもファイルの存在は必須ではない。任意の config.worktree が
    // 無いのは「空のスコープ」である（明示的に `--worktree --list` を実行すると
    // 終了コード 128 になり、クリーンなリポジトリを誤って拒否してしまう）。
    // 存在するが読めない/壊れたファイルは、readScope が git エラーで例外を
    // 投げるので引き続き拒否される。
    const gitDir = spawnSync(
      'git',
      ['-C', root, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8', maxBuffer },
    );
    if (gitDir.status !== 0) {
      throw new Error(
        `could not read local git config: ${(gitDir.stderr || '').trim() || 'git failed'}`,
      );
    }
    if (existsSync(join(gitDir.stdout.trim(), 'config.worktree'))) {
      scopes.push('--worktree');
    }
  }
  // 【補足】`https://xxx@host` 形式で @ の前（userinfo）があるかを判定する。
  // 例: `https://ghp_abc@github.com/o/r` → true、`https://git@github.com/...` → false。
  const hasUserinfo = (value) => {
    const match = /^https?:\/\/([^/@\s]+)@/i.exec(value);
    // `git` is the conventional account name, not a secret, and account
    // names are case-insensitive; any other username-only userinfo may be
    // a token, so it stays refused.
    //
    // 日本語
    // `git` は慣例のアカウント名で秘密ではなく、アカウント名は大文字小文字を
    // 区別しない。それ以外のユーザー名のみの userinfo はトークンかもしれないので拒否のまま。
    return match !== null && match[1].toLowerCase() !== 'git';
  };
  // 【補足】値が `Authorization:` / `Proxy-Authorization:` ヘッダーかどうか。
  const isAuthHeader = (value) =>
    /^\s*(?:proxy-)?authorization\s*:/i.test(value);
  const hits = [];
  for (const scope of scopes) {
    for (const record of readScope(scope).split('\0')) {
      if (!record) continue;
      const newline = record.indexOf('\n');
      const key = newline === -1 ? record : record.slice(0, newline);
      const value = newline === -1 ? '' : record.slice(newline + 1);
      // 【補足】URL をキー側に持つケース。git config --list はキーを小文字化して出すので
      // insteadof は小文字で照合している。
      //   url.<URL>.insteadof      → rewrite[1] が URL
      //   http.<URL>.<変数名>       → httpSection[1] が URL（例: http.https://tok@host/.extraheader）
      const rewrite = /^url\.(.*)\.(insteadof|pushinsteadof)$/.exec(key);
      const httpSection = /^http\.(.+)\.[^.]+$/.exec(key);
      if (
        hasUserinfo(value) ||
        isAuthHeader(value) ||
        (rewrite && hasUserinfo(rewrite[1])) ||
        (httpSection && hasUserinfo(httpSection[1]))
      ) {
        if (!hits.includes(key)) hits.push(key);
      }
    }
  }
  return hits;
}

/**
 * Returns the ignored credential-shaped files under `root`, sorted. An empty
 * array is the clean state; a git failure is thrown so the caller can refuse
 * rather than treat it as clean, and a nested repository is refused because a
 * scan of the outer tree cannot see into it.
 *
 * 日本語
 * `root` 配下の、認証情報らしい名前の ignored ファイルをソートして返す。空配列が
 * クリーンな状態。git の失敗は例外として投げ、呼び出し元が「クリーン」と誤認せず
 * 拒否できるようにする。ネストしたリポジトリは外側のツリーのスキャンでは中が
 * 見えないため拒否する。
 *
 * 【補足】処理順は (1) ネストしたリポジトリ → (2) config の認証情報 → (3) ignored
 * ファイル。(1)(2) で見つかった場合はファイル一覧を返さず例外にする（main() で終了コード 1）。
 */
export function scanIgnoredCredentials(
  root,
  { maxBuffer = 8 * 1024 * 1024 } = {},
) {
  const nested = nestedGitRepos(root, { maxBuffer });
  if (nested.length > 0) {
    throw new Error(
      `nested git repository under ${nested[0]} — scan that clone separately or remove it`,
    );
  }
  const configHits = credentialBearingConfig(root, { maxBuffer });
  if (configHits.length > 0) {
    throw new Error(
      `credential-bearing git config in ${configHits[0]} — remove the credential from .git/config`,
    );
  }
  const result = spawnSync('git', gitScanArgs(root), {
    encoding: 'utf8',
    maxBuffer,
  });
  if (result.status !== 0) {
    throw new Error(
      `could not list ignored files: ${(result.stderr || '').trim() || 'git failed'}`,
    );
  }
  return result.stdout
    .split('\0')
    .filter(Boolean)
    .filter((path) => isCredentialShaped(path))
    .sort();
}

// 【補足】CLI エントリポイント。戻り値をそのまま終了コードにする。
// 例外（git 失敗・ネスト・config ヒット）は stderr に出して 1、検出ファイルは stdout に 1 行ずつ出す。
function main(argv) {
  const root = argv[0];
  if (!root || argv.length > 1) {
    process.stderr.write(
      'Usage: node scripts/verify-pr-credential-scan.mjs <root>\n',
    );
    return 2;
  }
  let found;
  try {
    found = scanIgnoredCredentials(root);
  } catch (error) {
    process.stderr.write(`verify-pr credential scan: ${error.message}\n`);
    return 1;
  }
  for (const path of found) {
    process.stdout.write(`credential-shaped ignored entry: ${path}\n`);
  }
  return found.length === 0 ? 0 : 1;
}

// 【補足】直接 `node verify-pr-credential-scan.mjs` で実行されたときだけ main() を動かす。
// テストから import された場合は動かない（Java の `public static void main` の判定に相当）。
// process.exit() ではなく exitCode を設定するのは、出力のフラッシュを待ってから終了させるため。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
