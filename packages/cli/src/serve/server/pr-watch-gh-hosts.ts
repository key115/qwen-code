/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { parseDocument } from 'yaml';
import { readRegularFile } from '../../commands/autofix-pr/state.js';
import { HOSTNAME_RE } from '../../commands/review/lib/gh.js';
import { normalizeWatchHost } from './pr-watch-observation.js';

// 【補足】このファイルの役割: PR ウォッチ（PR watch: daemon が GitHub の PR を監視する機能）で、
// 監視を許可するホスト（github.com や GitHub Enterprise のホスト）を決めるために、
// daemon 自身の `gh`（GitHub CLI）設定ファイル hosts.yml からログイン済みホスト名を読む。
// 呼び出し元: packages/cli/src/serve/server/pr-watch-deps.ts（許可ホスト集合の組み立て）。
// セキュリティ上の要点: hosts.yml の値には OAuth トークンが入っているため、
// キー（ホスト名）以外は一切返さず、ログにも出さない設計になっている。

/**
 * gh's own config directory, in go-gh's precedence order: `GH_CONFIG_DIR`,
 * `XDG_CONFIG_HOME/gh`, `%AppData%\GitHub CLI` on Windows, `HOME/.config/gh`.
 * The adapter documents the same order when it names the directory in an
 * auth failure; this is the read side of it.
 *
 * 日本語
 * gh 自身の設定ディレクトリを、go-gh（gh の Go ライブラリ）と同じ優先順位で求める:
 * `GH_CONFIG_DIR` → `XDG_CONFIG_HOME/gh` → Windows では `%AppData%\GitHub CLI` → `HOME/.config/gh`。
 * アダプターは認証失敗時にディレクトリ名を示す際に同じ順序を記載しており、
 * こちらはその「読み取り側」にあたる。
 * 【補足】env は引数で受け取る（process.env を直接読まない）ため、テストで任意の環境変数を注入できる。
 * どれも決まらなければ undefined を返す。
 */
export function ghConfigDir(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const explicit = env['GH_CONFIG_DIR'];
  if (explicit) return explicit;
  const xdg = env['XDG_CONFIG_HOME'];
  if (xdg) return path.join(xdg, 'gh');
  if (process.platform === 'win32') {
    const appData = env['APPDATA'];
    if (appData) return path.join(appData, 'GitHub CLI');
  }
  const home = env['HOME'];
  return home ? path.join(home, '.config', 'gh') : undefined;
}

/**
 * The hosts the daemon's own `gh` configuration lists, normalised for the
 * watch's allowed-host comparison. Only the mapping's KEYS are read: the
 * values carry oauth tokens and must never be returned or logged.
 *
 * A port is dropped because the watch identity comes from `pullRequestKey`,
 * which drops it too — keeping it here would make an enterprise host with a
 * port never match. An absent file yields an empty set silently (gh is simply
 * not logged in anywhere); an unreadable, non-regular or unparseable one yields
 * an empty set with a log line. A YAML warning still yields the host names, with
 * a sanitized log line. The caller composes the final allowed set and always
 * includes `github.com`, so a failure here can never silently disable every
 * view.
 *
 * 日本語
 * daemon 自身の `gh` 設定に列挙されたホスト一覧を、ウォッチの許可ホスト比較用に
 * 正規化して返す。読むのはマッピングの「キー」だけ: 値には OAuth トークンが入っており、
 * 決して返したりログに出したりしてはならない。
 *
 * ポート番号は落とす。ウォッチの識別子は `pullRequestKey` から作られ、そちらもポートを
 * 落とすため、ここで残すとポート付きのエンタープライズホストが永遠に一致しなくなる。
 * ファイルが無い場合は黙って空集合を返す（gh がどこにもログインしていないだけ）。
 * 読めない・通常ファイルでない・パースできない場合はログを 1 行出して空集合を返す。
 * YAML の警告（warning）だけならホスト名は返し、サニタイズしたログを 1 行出す。
 * 最終的な許可集合は呼び出し側が組み立て、常に `github.com` を含めるので、
 * ここでの失敗によってすべての表示が黙って無効化されることはない。
 *
 * 【補足】処理の流れ:
 *   1. ghConfigDir() で設定ディレクトリを決め、hosts.yml のパスを作る。
 *   2. readRegularFile() で「通常ファイルのみ・シンボリックリンク不可」で読む（ENOENT なら null）。
 *   3. yaml ライブラリの parseDocument() でパースし、エラーなら空集合、警告ならログのみ。
 *   4. トップレベルがオブジェクトならそのキーを HOSTNAME_RE で検証し、ポートを除去・正規化して集合に追加。
 * 戻り値の ReadonlySet は「呼び出し側で変更しない」ことを型で示す（Java の Collections.unmodifiableSet に近いが、
 * TypeScript では型チェック上の制約のみで実行時の保護はない）。
 */
export function readGhConfiguredHosts(
  env: Readonly<Record<string, string | undefined>>,
  log: (message: string) => void = () => {},
): ReadonlySet<string> {
  const dir = ghConfigDir(env);
  if (!dir) return new Set();
  const filePath = path.join(dir, 'hosts.yml');
  let text: string | null;
  try {
    // Guarded open: a FIFO planted under the name would block the refresh
    // thread, and a link is no config gh wrote.
    // 保護付きのオープン: 同名で仕込まれた FIFO（名前付きパイプ）は更新処理のスレッドを
    // ブロックしうるし、リンクは gh が書いた設定ではない。
    // 【補足】readRegularFile() は O_NOFOLLOW | O_NONBLOCK で開き、通常ファイルでなければ例外を投げる
    // （packages/cli/src/commands/autofix-pr/state.ts）。ファイルが無ければ null を返す。
    text = readRegularFile(filePath);
  } catch (error) {
    log(
      `PR watch: cannot read gh hosts ${filePath}; using the default allowed hosts: ${String(error)}`,
    );
    return new Set();
  }
  if (text === null) return new Set();
  // A YAML diagnostic quotes the offending source line, and a hosts.yml line
  // carries an oauth token. Only the non-echoing code and line number may ever
  // reach the log — for warnings as much as for errors.
  // YAML の診断メッセージは問題のあるソース行を引用し、hosts.yml の行には OAuth トークンが
  // 含まれる。ログに出してよいのは、原文を含まないエラーコードと行番号だけ
  // — エラーでも警告でも同様。
  // 【補足】そのため error.message は使わず、code と linePos だけを取り出して文字列化する。
  const diagnostic = (error: unknown): string => {
    const detail = error as {
      code?: unknown;
      linePos?: Array<{ line: number }>;
    };
    const code = typeof detail.code === 'string' ? detail.code : 'unknown';
    const line = detail.linePos?.[0]?.line;
    return `${code}${line !== undefined ? ` at line ${line}` : ''}`;
  };
  let parsed: unknown;
  try {
    // parseDocument at logLevel 'error', not parse: the library emits its own
    // process.emitWarning with the offending source text attached, bypassing
    // both this catch and the caller's log. Two paths do that — an unresolved
    // tag on a token line, and `toJS()` stringifying a collection-valued
    // mapping key — and neither lands in doc.errors/doc.warnings. 'error'
    // closes the whole class while still collecting errors and warnings here.
    // Not 'silent': that also drops the MULTIPLE_DOCS error.
    // parse ではなく logLevel 'error' 付きの parseDocument を使う: ライブラリは問題のソース
    // テキストを添えて独自に process.emitWarning を出し、この catch も呼び出し側のログも
    // 経由しない。そうなる経路は 2 つ — トークン行の未解決タグと、コレクション値の
    // マッピングキーを `toJS()` が文字列化する場合 — で、どちらも doc.errors/doc.warnings に入らない。
    // 'error' はこの種の経路をまとめて塞ぎつつ、エラーと警告はここで収集できる。
    // 'silent' にしないのは、それだと MULTIPLE_DOCS エラーまで落ちてしまうため。
    const doc = parseDocument(text, { logLevel: 'error' });
    if (doc.errors.length > 0) {
      log(
        `PR watch: cannot parse gh hosts ${filePath} (${diagnostic(
          doc.errors[0],
        )}); using the default allowed hosts`,
      );
      return new Set();
    }
    if (doc.warnings.length > 0) {
      log(
        `PR watch: gh hosts ${filePath} has a YAML warning (${diagnostic(
          doc.warnings[0],
        )}); reading host names only`,
      );
    }
    parsed = doc.toJS();
  } catch (error) {
    log(
      `PR watch: cannot parse gh hosts ${filePath} (${diagnostic(
        error,
      )}); using the default allowed hosts`,
    );
    return new Set();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return new Set();
  }
  // 【補足】キーを HOSTNAME_RE（英数字・ドット・ハイフン＋任意のポート）で検証し、不正なキーは無視する。
  // ポートを除去したうえで normalizeWatchHost()（小文字化・先頭の www. 除去）で正規化する。
  const hosts = new Set<string>();
  for (const key of Object.keys(parsed)) {
    if (!HOSTNAME_RE.test(key)) continue;
    const withoutPort = key.replace(/:\d+$/, '');
    hosts.add(normalizeWatchHost(withoutPort));
  }
  return hosts;
}
