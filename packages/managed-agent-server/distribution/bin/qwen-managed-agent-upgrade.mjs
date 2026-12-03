#!/usr/bin/env node
/* global AbortSignal, Buffer, URL, console, fetch, process, setTimeout */

/**
 * Upgrades a systemd deployment of the reference distribution in phases.
 *
 * Run every phase as root from the extracted new distribution, in order:
 * check, stop, backup, install, start and verify. Each phase reads the units,
 * their environment and the installed release again, and refuses unless the
 * previous phase left the deployment as it expects, so an interrupted upgrade
 * resumes at the phase that failed. Stopping ingress and installing Qwen Code
 * stay with the operator; check prints where they fall.
 *
 * 日本語
 * systemd で動かしているリファレンス配布物（reference distribution）の
 * デプロイを、フェーズ（phase）ごとに段階的にアップグレードする。
 *
 * 展開した新しい配布物の中から root で、check → stop → backup → install →
 * start → verify の順に各フェーズを実行する。各フェーズは毎回 unit 定義・
 * その環境変数・インストール済みリリースを読み直し、前のフェーズが想定どおりの
 * 状態を残していなければ実行を拒否する。そのため途中で中断しても、失敗した
 * フェーズからやり直せる。入口（ingress）トラフィックの停止と Qwen Code 本体の
 * インストールはオペレーターの作業として残しており、check がそれらをどの
 * タイミングで行うべきかを表示する。
 *
 * 【補足】このファイルの役割:
 * - managed-agent-server（Java 製のコントロールプレーン）と Hosted Harness の
 *   2 つの systemd unit を、新リリースへ安全に入れ替える運用 CLI（Node.js 製）。
 * - 配布物の bin/ に同梱され、オペレーターが
 *   `qwen-managed-agent-upgrade <phase>` として手で実行する。ファイル末尾の
 *   runUpgrade() が引数を解析し、RUNNERS 表でフェーズ名から各 phase* 関数へ振り分ける。
 * - export されている純粋関数（parseEnvironmentFile, compareVersions など）は
 *   scripts/tests/managed-agent-upgrade.test.mjs から直接検証される。配布物への
 *   同梱は scripts/package-managed-agent-reference.mjs が行う。
 * - 運用手順は distribution/systemd/README.md と
 *   docs/users/managed-agent-reference-deployment.md に書かれている。
 * - 関連: systemd/*.service（unit テンプレート）、bin/qwen-managed-agent-server
 *   （ランチャー）、Java 側の ResolvedConfiguration.java（解決済み設定の出力）。
 * - 「拒否（Refusal）」は想定外の状態を検出したときに投げる例外で、
 *   中途半端な状態で先へ進まないための安全装置になっている。
 */

// 【補足】2 行目の `/* global ... */` は ESLint に「これらはグローバル変数として
// 存在する」と伝える特殊コメント（Node.js のグローバル fetch や Buffer など）。
// 実行時の動作には影響しない。

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  createReadStream,
  realpathSync,
  rmSync,
} from 'node:fs';
import {
  access,
  chmod,
  chown,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateRawSync } from 'node:zlib';

// 【補足】フェーズの実行順。この順序で 1 つずつ実行することが前提になっている。
export const PHASES = ['check', 'stop', 'backup', 'install', 'start', 'verify'];
// 【補足】既定の systemd unit 名（--server-unit / --harness-unit で上書き可能）。
const SERVER_UNIT = 'qwen-managed-agent-server';
const HARNESS_UNIT = 'qwen-hosted-harness';
const SERVER_LAUNCHER = 'bin/qwen-managed-agent-server';
// The units name their templates' files whatever the installed unit is called.
// unit のテンプレートファイル名は、実際にインストールされた unit 名に関係なく固定。
const UNIT_TEMPLATES = {
  server: 'systemd/qwen-managed-agent-server.service',
  harness: 'systemd/qwen-hosted-harness.service',
};
// What a system service gets when its unit sets no PATH.
// unit が PATH を設定していない場合に、システムサービスへ与えられる既定の PATH。
// 【補足】root のシェルの PATH ではなく、サービスと同じ PATH でコマンド（java 等）を
// 探すために使う。
const SYSTEMD_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
// 【補足】backup フェーズがバックアップ先ディレクトリに書くメタデータファイル名。
// install フェーズはこれを読んで「どのバックアップから来たか」を検証する。
const BACKUP_FILE = 'backup.json';
// 【補足】--timeout 未指定時の待ち時間（秒）。フェーズごとに異なる。
const DEFAULT_TIMEOUT_SECONDS = { stop: 60, start: 300, verify: 300 };
// 【補足】`systemctl show -p ...` で取得する unit のプロパティ一覧。
// 状態（ActiveState 等）・起動コマンド（ExecStart）・環境変数・実行ユーザー・
// cgroup などを読み、デプロイの現状把握に使う。
const SHOW_PROPERTIES = [
  'LoadState',
  'ActiveState',
  'SubState',
  'NRestarts',
  'ExecStart',
  'EnvironmentFiles',
  'Environment',
  'User',
  'WorkingDirectory',
  'ControlGroup',
  'FragmentPath',
  'DropInPaths',
  'ActiveEnterTimestampMonotonic',
  'InactiveEnterTimestampMonotonic',
  'Result',
  'ExecMainStatus',
];
// The class that prints the configuration the server resolves; see
// ResolvedConfiguration.java.
// サーバーが解決した最終的な設定を出力する Java クラス。ResolvedConfiguration.java を参照。
// 【補足】環境変数・設定ファイルを Java 側と同じロジックで解釈させるため、
// このスクリプトは自前で設定を解釈せず、このクラスを java で起動して結果を読む。
const RESOLVER_MAIN =
  'com.alibaba.qwen.code.managedagent.preflight.ResolvedConfiguration';
// 【補足】上記クラスの出力行のうち、この接頭辞で始まる行が解決済み設定（JSON）。
const RESOLVED_PREFIX = 'qwen-managed-agent-configuration ';

// 【補足】--help 等で表示する使い方。各フェーズと主なオプションの説明。
// （テンプレートリテラル内の文字列は実行時の値なので訳は書き込まない）

const USAGE = `Usage: qwen-managed-agent-upgrade <phase> [options]

Run each phase as root from the new distribution, in this order:
  check                    compare this distribution with the installed one
  stop                     stop the control plane, its Runtime workers and the Harness
  backup --to <dir>        dump MySQL and archive the Runtime state and configuration
  install --backup <dir>   install this release and switch the distribution link
  start                    start the Harness, run --check, start the control plane
  verify [--tenant <id>] [--actor <id>] [--turn]
                           run --check --online and read the API

Options:
  --server-unit <name>     control-plane unit (default ${SERVER_UNIT})
  --harness-unit <name>    Hosted Harness unit (default ${HARNESS_UNIT})
  --releases <dir>         release directory (default <distribution link>-releases)
  --mysqldump <path>       check, backup: mysqldump to run (default mysqldump)
  --skip-database          check, backup: the database is backed up another way
  --runtime-state <dir>    check, backup: the Runtime state directory, or none,
                           instead of the one the server's configuration resolves to
  --server-url <url>       start, verify: control-plane URL (default: the listener
                           the server's configuration resolves to); check refuses
                           a URL they would refuse, as its plan repeats it
  --timeout <seconds>      stop, start, verify: how long to wait
  --actor <id>             verify: read Sessions as this actor, through the server's
                           trusted actor header
  --turn                   verify: in open mode, run one Turn using --actor,
                           which calls the model. In signed mode, report SKIP`;

// 【補足】「状態が想定と違うので先へ進めない」ことを表す例外。プログラムの
// バグ（通常の Error）と区別し、オペレーター向けのメッセージとして表示するために
// 専用クラスにしている（Java のカスタム例外クラスと同じ発想）。
class Refusal extends Error {}

// ---------------------------------------------------------------------------
// Parsing
// 解析（パース）処理
// 【補足】systemd の EnvironmentFile や `systemctl show` の出力など、外部ツールの
// テキストを解釈する関数群。systemd と同じ解釈をしないと、サービスが実際に
// 見る値とこのスクリプトが見る値がずれてしまう。

const WHITESPACE = ' \t\n\r';
const NEWLINE = '\n\r';
// Inside double quotes a backslash escapes only these; before any other
// character it stays, as in the shell.
// ダブルクォート内でバックスラッシュがエスケープとして働くのはこれらの文字だけ。
// それ以外の文字の前ではシェルと同様にバックスラッシュがそのまま残る。
const DOUBLE_QUOTE_ESCAPES = '"\\`$';

/**
 * Reads a systemd EnvironmentFile with systemd's own grammar, the state
 * machine of parse_env_file_internal() in src/basic/env-file.c.
 *
 * 日本語
 * systemd の EnvironmentFile を systemd 自身の文法で読む。systemd ソースの
 * src/basic/env-file.c にある parse_env_file_internal() の状態機械
 * （state machine）を移植したもの。
 * 【補足】1 文字ずつ読み、`state` 変数で「キー前・キー・値前・値・引用符内・
 * コメント」などの状態を遷移させる。戻り値は 変数名 → 値 の Map。
 * 例: `A="x y" # c\nB=1` → Map { A → 'x y', B → '1' }。
 */
export function parseEnvironmentFile(text) {
  const values = new Map();
  let state = 'pre-key';
  let key = '';
  let value = '';
  // Where trailing whitespace starts, or -1.
  // 末尾の空白が始まる位置。末尾に空白がなければ -1。
  // 【補足】キーや値の後ろの空白を最後に切り落とすために使う。
  let keyEnd = -1;
  let valueEnd = -1;
  // 【補足】読み終えた 1 組のキーと値を Map に登録する。chomp=true なら値の末尾空白を落とす
  // （引用符なしの値のときだけ。引用符内の空白は保持する）。
  const push = (chomp) => {
    const name = keyEnd >= 0 ? key.slice(0, keyEnd) : key;
    const content = chomp && valueEnd >= 0 ? value.slice(0, valueEnd) : value;
    // systemd skips, with a warning, a name a shell could not export.
    // シェルで export できない名前は、systemd も警告を出して無視する。
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      values.set(name, content);
    }
    key = '';
    value = '';
  };
  for (const character of text) {
    switch (state) {
      case 'pre-key':
        if (character === '#' || character === ';') {
          state = 'comment';
        } else if (!WHITESPACE.includes(character)) {
          state = 'key';
          key = character;
          keyEnd = -1;
        }
        break;
      case 'key':
        if (NEWLINE.includes(character)) {
          state = 'pre-key';
          key = '';
        } else if (character === '=') {
          state = 'pre-value';
          value = '';
          valueEnd = -1;
        } else {
          if (!WHITESPACE.includes(character)) {
            keyEnd = -1;
          } else if (keyEnd < 0) {
            keyEnd = key.length;
          }
          key += character;
        }
        break;
      case 'pre-value':
        if (NEWLINE.includes(character)) {
          state = 'pre-key';
          push(false);
        } else if (character === "'") {
          state = 'single-quote';
        } else if (character === '"') {
          state = 'double-quote';
        } else if (character === '\\') {
          state = 'value-escape';
        } else if (!WHITESPACE.includes(character)) {
          state = 'value';
          value += character;
        }
        break;
      case 'value':
        if (NEWLINE.includes(character)) {
          state = 'pre-key';
          push(true);
        } else if (character === '\\') {
          state = 'value-escape';
          valueEnd = -1;
        } else {
          if (!WHITESPACE.includes(character)) {
            valueEnd = -1;
          } else if (valueEnd < 0) {
            valueEnd = value.length;
          }
          value += character;
        }
        break;
      case 'value-escape':
        // An escaped newline continues the line.
        // バックスラッシュでエスケープされた改行は、行の継続（次の行も同じ値）を意味する。
        state = 'value';
        if (!NEWLINE.includes(character)) {
          value += character;
        }
        break;
      case 'single-quote':
        if (character === "'") {
          state = 'pre-value';
        } else {
          value += character;
        }
        break;
      case 'double-quote':
        if (character === '"') {
          state = 'pre-value';
        } else if (character === '\\') {
          state = 'double-quote-escape';
        } else {
          value += character;
        }
        break;
      case 'double-quote-escape':
        state = 'double-quote';
        if (DOUBLE_QUOTE_ESCAPES.includes(character)) {
          value += character;
        } else if (character !== '\n') {
          value += `\\${character}`;
        }
        break;
      case 'comment':
        if (character === '\\') {
          state = 'comment-escape';
        } else if (NEWLINE.includes(character)) {
          state = 'pre-key';
        }
        break;
      case 'comment-escape':
        state = NEWLINE.includes(character) ? 'pre-key' : 'comment';
        break;
      default:
        throw new Error(`unknown state ${state}`);
    }
  }
  // The last assignment needs no newline, and an open quote runs to the end.
  // 最後の代入は改行で終わらなくてよく、閉じられていない引用符はファイル末尾まで続く。
  // 【補足】ループ終了時に値を読んでいる途中の状態なら、その値を確定させる。
  if (!['pre-key', 'key', 'comment', 'comment-escape'].includes(state)) {
    push(state === 'value');
  }
  return values;
}

/**
 * EnvironmentFile= text that systemd, like parseEnvironmentFile, reads back as
 * exactly these values: inside double quotes only a backslash, a double
 * quote, a backtick and a dollar sign need a backslash, and a newline stands
 * for itself.
 *
 * 日本語
 * systemd（および parseEnvironmentFile）が読み戻したときに、まさにこの値に
 * なる EnvironmentFile= 形式のテキストを作る。ダブルクォート内でバックスラッシュが
 * 必要なのはバックスラッシュ・ダブルクォート・バッククォート・ドル記号だけで、
 * 改行はそのまま改行として扱われる。
 * 【補足】parseEnvironmentFile の逆変換。entries は [キー, 値] の組の反復可能
 * オブジェクト（Map など）。
 */
export function formatEnvironmentFile(entries) {
  return [...entries]
    .map(
      ([key, value]) =>
        key + '="' + String(value).replace(/[\\"`$]/g, '\\$&') + '"\n',
    )
    .join('');
}

/**
 * The arguments ExecStart passes after the program, or undefined when the
 * text systemctl prints cannot tell them apart: it joins the words with
 * spaces and quotes none of them.
 *
 * 日本語
 * ExecStart がプログラムの後ろに渡す引数。systemctl の出力からそれらを区別
 * できないときは undefined を返す（systemctl は単語を空白でつなぐだけで
 * 引用符を付けないため）。
 * 【補足】実装上は「argv が 1 語だけ＝追加引数なし」のときだけ [] を返し、
 * それ以外は判別不能として undefined にしている。unit が想定外の引数付きで
 * ランチャーを起動していないかの判定に使う。
 */
export function execStartArguments(value) {
  const argv = /\bargv\[\]=(.*?) ; /.exec(value ?? '')?.[1];
  return argv !== undefined && !argv.includes(' ') ? [] : undefined;
}

/** Splits `systemctl show` output; a property listed more than once keeps every value. */
// `systemctl show` の出力（KEY=VALUE の行）を分解する。複数回出てくるプロパティは
// すべての値を保持する（戻り値は キー → 値の配列 の Map）。
export function parseShow(text) {
  const properties = new Map();
  for (const line of text.split('\n')) {
    const separator = line.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator);
    const values = properties.get(key) ?? [];
    values.push(line.slice(separator + 1));
    properties.set(key, values);
  }
  return properties;
}

// 【補足】systemctl show の ExecStart 表記
// （例: `{ path=/opt/x/bin/server ; argv[]=... ; ... }`）から実行ファイルのパスを取り出す。
// `?.[1]` はマッチしなければ undefined を返すオプショナルチェーン（Java の null チェック省略形）。
export function execStartPath(value) {
  return /(?:^|[{;]\s*)path=([^\s;]+)/.exec(value ?? '')?.[1];
}

/** `/etc/x.env (ignore_errors=no)` → { path, optional } */
// 【補足】EnvironmentFiles プロパティの 1 エントリを、パスと「任意ファイルか」
// （unit で `-/etc/x.env` と書くと ignore_errors=yes ＝存在しなくてもよい）に分ける。
export function environmentFileEntry(value) {
  const match = /^(.*) \(ignore_errors=(yes|no)\)$/.exec(value);
  return match
    ? { path: match[1], optional: match[2] === 'yes' }
    : { path: value, optional: false };
}

/** Splits `Environment=` as `systemctl show` prints it: `"A=1 2" B=x`. */
// `systemctl show` が表示する形式の `Environment=` を分解する（例: `"A=1 2" B=x`）。
// 【補足】空白区切り・ダブルクォートで空白を含められる・`\xNN` の 16 進エスケープ
// に対応する。unit に直接書かれた環境変数（EnvironmentFile ではない方）を読むのに使う。
export function parseEnvironmentAssignments(value) {
  const values = new Map();
  let current = '';
  let quoted = false;
  let started = false;
  const flush = () => {
    const separator = current.indexOf('=');
    if (started && separator > 0) {
      values.set(current.slice(0, separator), current.slice(separator + 1));
    }
    current = '';
    started = false;
  };
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '\\' && index + 1 < value.length) {
      const next = value[index + 1];
      if (
        next === 'x' &&
        /^[0-9a-fA-F]{2}$/.test(value.slice(index + 2, index + 4))
      ) {
        current += String.fromCharCode(
          parseInt(value.slice(index + 2, index + 4), 16),
        );
        index += 3;
      } else {
        current += next;
        index += 1;
      }
      started = true;
    } else if (character === '"') {
      quoted = !quoted;
      started = true;
    } else if (/\s/.test(character) && !quoted) {
      flush();
    } else {
      current += character;
      started = true;
    }
  }
  flush();
  return values;
}

/** Semantic-version precedence, prerelease identifiers included. */
// セマンティックバージョン（semver）の優先順位で比較する。プレリリース識別子も考慮する。
// 【補足】戻り値は Java の Comparator と同じく -1 / 0 / 1。数値は BigInt で比較するので
// 巨大な数でも桁あふれしない。semver の規則どおり、プレリリース付き（1.0.0-rc.1）は
// 付いていないもの（1.0.0）より小さい。新旧リリースの比較（ダウングレード防止など）に使う。
export function compareVersions(left, right) {
  const parse = (version) => {
    const match =
      /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
        version,
      );
    if (!match) {
      throw new Error(`${JSON.stringify(version)} is not a semantic version.`);
    }
    return {
      core: match.slice(1, 4).map(BigInt),
      prerelease: match[4] ? match[4].split('.') : [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) {
      return a.core[index] < b.core[index] ? -1 : 1;
    }
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return Math.sign(b.prerelease.length - a.prerelease.length);
  }
  for (let index = 0; ; index += 1) {
    if (index === a.prerelease.length || index === b.prerelease.length) {
      return Math.sign(a.prerelease.length - b.prerelease.length);
    }
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    const numeric = [x, y].map((part) => /^\d+$/.test(part));
    if (numeric[0] && numeric[1]) {
      if (BigInt(x) !== BigInt(y)) {
        return BigInt(x) < BigInt(y) ? -1 : 1;
      }
    } else if (numeric[0] !== numeric[1]) {
      return numeric[0] ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
}

/** True, false, or undefined when the range is not a plain `>=` bound. */
// バージョンが下限を満たせば true、満たさなければ false。range が単純な `>=` 指定で
// なければ判定できないので undefined。
// 【補足】例: meetsMinimum('>=22', 'v22.3.0') → true。package.json の engines.node
// のような要求と、実際に入っている Node.js 等のバージョンを照合する用途【推測】。
export function meetsMinimum(range, version) {
  const bound = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(range ?? '');
  const actual = /(\d+(?:\.\d+){0,2})/.exec(version ?? '');
  if (!bound || !actual) {
    return undefined;
  }
  const wanted = bound[1].split('.').map(Number);
  const have = actual[1].split('.').map(Number);
  for (let index = 0; index < wanted.length; index += 1) {
    if ((have[index] ?? 0) !== wanted[index]) {
      return (have[index] ?? 0) > wanted[index];
    }
  }
  return true;
}

/** `java -version` output → the feature release, reading 1.8 as 8. */
// `java -version` の出力からフィーチャーリリース番号（17, 21 など）を取り出す。
// 古い表記の 1.8 は 8 として読む。
export function javaFeatureVersion(output) {
  const match = /version "(\d+)(?:\.(\d+))?/.exec(output ?? '');
  if (!match) {
    return undefined;
  }
  return match[1] === '1' && match[2] ? match[2] : match[1];
}

/** `jdbc:mysql://host[:port]/database[?…]` for one host, or undefined. */
// 単一ホストの `jdbc:mysql://host[:port]/database[?…]` を { host, port, database } に
// 分解する。形式が違えば（複数ホスト指定など）undefined。
// 【補足】backup フェーズで mysqldump に渡す接続先を、サーバーの JDBC URL から得るために使う。
export function parseMysqlJdbcUrl(url) {
  const match =
    /^jdbc:mysql:\/\/(\[[^\]]+\]|[^/:?,@[\]]+)(?::(\d+))?\/([^/?#]+)(?:\?.*)?$/.exec(
      url ?? '',
    );
  if (!match) {
    return undefined;
  }
  let database;
  try {
    database = decodeURIComponent(match[3]);
  } catch {
    return undefined;
  }
  return {
    host: match[1].replace(/^\[|\]$/g, ''),
    port: match[2] ?? '3306',
    database,
  };
}

// 【補足】MySQL のオプションファイル（my.cnf 形式、mysqldump の --defaults-extra-file）
// に書く値を、ダブルクォートで囲みエスケープする。パスワードをコマンドライン引数に
// 出さない（ps で見えてしまう）ためにファイル経由で渡す。
function optionFileValue(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * The files Spring reads for SPRING_CONFIG_ADDITIONAL_LOCATION, and the
 * entries that are not files this command can read.
 *
 * 日本語
 * SPRING_CONFIG_ADDITIONAL_LOCATION に対して Spring が読むファイル一覧と、
 * このコマンドでは読めない（file: 以外の）エントリの一覧を返す。
 * 【補足】カンマ区切りの各エントリについて:
 * 1. `optional:` 接頭辞は外す。
 * 2. `file:` で始まらない（classpath: など）ものは unread へ。
 * 3. `/` で終わるディレクトリ指定なら、その中の application.properties /
 *    .yaml / .yml を対象にする（Spring の既定名）。
 * 4. それ以外は単一ファイルとして files へ。
 * backup で設定ファイルもアーカイブ対象に含めるために使う。
 */
export function configurationFiles(value) {
  const files = [];
  const unread = [];
  for (const entry of (value ?? '').split(',')) {
    const location = entry.trim().replace(/^optional:/, '');
    if (!location) {
      continue;
    }
    if (!location.startsWith('file:')) {
      unread.push(location);
    } else if (location.endsWith('/')) {
      // A directory location: the default names within it.
      // ディレクトリ指定: その中の既定ファイル名を対象にする。
      files.push(
        ...[
          'application.properties',
          'application.yaml',
          'application.yml',
        ].map((name) => path.join(location.slice('file:'.length), name)),
      );
    } else {
      files.push(location.slice('file:'.length));
    }
  }
  return { files, unread };
}

// The control plane as server.env alone places it, for a configuration the
// server jar cannot resolve.
// server.env の値だけから見たコントロールプレーンの URL。サーバー jar で設定を
// 解決できない場合の代替として使う。
// 【補足】待ち受けアドレスがワイルドカード（0.0.0.0 / ::）なら、接続先としては
// ループバック（127.0.0.1 / ::1）に置き換える。IPv6 は URL 用に [] で囲む。
export function serverBaseUrl(environment) {
  let host =
    environment.get('QWEN_MANAGED_AGENT_SERVER_ADDRESS') || '127.0.0.1';
  if (host === '0.0.0.0') {
    host = '127.0.0.1';
  } else if (host === '::' || host === '[::]') {
    host = '::1';
  }
  if (host.includes(':') && !host.startsWith('[')) {
    host = `[${host}]`;
  }
  return `http://${host}:${environment.get('SERVER_PORT') || '8080'}`;
}

// The ports fetch refuses to dial over http and https, as the Fetch standard
// lists them (https://fetch.spec.whatwg.org/#bad-port) and Node's fetch reads
// them.
// fetch が http/https での接続を拒否するポート一覧。Fetch 標準
// （https://fetch.spec.whatwg.org/#bad-port）の一覧で、Node.js の fetch もこれに従う。
// 【補足】--server-url にこのポートが指定されると verify 等の HTTP 確認が必ず失敗する
// ため、check の段階で前もって拒否するのに使う（fetchRefusal 参照）。
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

/**
 * Why fetch refuses every request to `url`, or undefined when it dials it: not
 * a URL, as a link-local IPv6 address with its zone is not; a scheme other
 * than http and https, as `proxy.test:8443` has; a user name or password,
 * which a request may not carry; or a port the Fetch standard blocks.
 *
 * 日本語
 * fetch が `url` へのリクエストをすべて拒否する理由。接続できるなら undefined。
 * 理由は次のいずれか: URL として解釈できない（ゾーン ID 付きのリンクローカル
 * IPv6 アドレスなど）／http・https 以外のスキーム（`proxy.test:8443` は
 * `proxy.test:` がスキームと解釈される）／ユーザー名やパスワードを含む
 * （fetch はそれを許さない）／Fetch 標準が禁止するポート。
 */
export function fetchRefusal(url) {
  if (!URL.canParse(url)) {
    return `is not a URL${/\[[^\]]*%/.test(url) ? ': a URL cannot carry an IPv6 zone' : ''}`;
  }
  const { protocol, username, password, port } = new URL(url);
  if (protocol !== 'http:' && protocol !== 'https:') {
    return 'is not an http or https URL';
  }
  if (username || password) {
    return 'carries a user name or password, so fetch refuses it';
  }
  if (FETCH_BLOCKED_PORTS.has(Number(port))) {
    return `is on port ${port}, so fetch refuses to dial it`;
  }
  return undefined;
}

/**
 * `url` as a refusal or report row may print it: its user information, a
 * password or a token in the user-name position, shows as `***`.
 *
 * 日本語
 * 拒否メッセージやレポート行に表示してよい形の `url`。ユーザー情報部分
 * （パスワードや、ユーザー名の位置に置かれたトークン）は `***` で隠す。
 * 【補足】ログや端末出力への資格情報（credential）漏えいを防ぐためのもの。
 */
export function withoutCredentials(url) {
  let shown = url;
  if (URL.canParse(url)) {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '';
      shown = parsed.href;
    }
  }
  // Past what the parser reads as user information, a value may still spell
  // some before an @: one the parser rejects or reads without an authority,
  // and one whose password holds a / ? or # that ends the authority early.
  // Such a value does not parse, unless the password starts with digits, as
  // in http://svc:2024#Secret@harness:4170, which the parser and
  // java.net.URI both read as port 2024 with the rest of the password in
  // the fragment. So everything up to the last @ shows as ***: of a URL
  // dialled with an @ in its path, as a base path the configuration sets
  // may give one, the host and port too, which could as well be the front
  // of such a password.
  //
  // 日本語
  // URL パーサーがユーザー情報と認識する範囲の外でも、@ の前に資格情報が
  // 書かれていることがある。パーサーが拒否する値や、権限部（authority）なしと
  // 解釈される値、パスワードに / ? # が含まれて権限部が途中で終わってしまう値
  // などだ。こうした値は通常パースできないが、パスワードが数字で始まる場合は例外で、
  // http://svc:2024#Secret@harness:4170 はパーサーも java.net.URI も
  // 「ポート 2024、残りのパスワードはフラグメント」と読んでしまう。
  // そこで最後の @ までをすべて *** として表示する。設定のベースパスなどで
  // パスに @ を含む URL の場合はホストとポートも隠れるが、それも上のような
  // パスワードの前半である可能性があるので、安全側に倒している。
  return shown.replace(
    /^([a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/)?|\/\/)?[\s\S]*@/,
    '$1***@',
  );
}

// ---------------------------------------------------------------------------
// Host access
// ホスト（OS）へのアクセス
// 【補足】プロセス起動・ファイル・ネットワーク・時刻・シグナルなど、OS に触れる操作を
// 1 つのオブジェクト（system）にまとめる層。各フェーズはこの system 経由で OS を操作
// するので、テストでは偽物の system を渡して systemctl などを実際に動かさずに検証できる
// （Java でいう依存性注入 DI と同じ狙い）。

// 【補足】本番用の system オブジェクトを作る。テストでは代わりにモックを渡す。
export function createSystem() {
  return {
    uid: () => process.getuid?.(),
    // Who owns what this process creates.
    // このプロセスが作るファイルの所有者（実効ユーザー ID）。
    euid: () => process.geteuid?.(),
    // 【補足】外部コマンドを同期実行する（spawnSync）。出力は文字列、最大 64MiB。
    run: (command, args, options = {}) =>
      spawnSync(command, args, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        ...options,
      }),
    fetch: (url, init) => fetch(url, init),
    // 【補足】TCP 接続できるかだけを確認する（2 秒でタイムアウト）。接続できれば true。
    // Promise は reject せず必ず true/false で resolve する。ポートが使用中かの確認などに使う。
    connect: (host, port) =>
      new Promise((resolve) => {
        const socket = net.connect({ host, port });
        socket.setTimeout(2000);
        socket.once('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.once('timeout', () => {
          socket.destroy();
          resolve(false);
        });
        socket.once('error', () => resolve(false));
      }),
    sleep: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now: () => Date.now(),
    // 【補足】カーネルの起動ごとに変わる ID。systemd の Monotonic タイムスタンプは
    // 再起動をまたぐと比較できないため、「同じ起動の中での記録か」を確かめるのに使う【推測】。
    bootId: async () =>
      (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    cgroupRoot: '/sys/fs/cgroup',
    readCgroup: (file) => readFile(file, 'utf8'),
    // The distribution this script came from: the release being installed.
    // このスクリプトが入っている配布物（＝これからインストールするリリース）。
    // 【補足】このファイルの実パス（シンボリックリンク解決後）の 2 階層上
    // （<配布物>/bin/本ファイル → <配布物>）。import.meta.url は ESM で
    // 自ファイルの URL を得る仕組み（CommonJS の __filename 相当）。
    distribution: path.dirname(
      path.dirname(realpathSync(fileURLToPath(import.meta.url))),
    ),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    // Runs `cleanup` on SIGHUP, SIGINT or SIGTERM and exits as the signal
    // would have; returns what removes the handlers.
    // SIGHUP / SIGINT / SIGTERM を受けたら `cleanup` を実行し、そのシグナルで
    // 終了したのと同じ終了コード（128 + シグナル番号）で終わる。戻り値は
    // ハンドラーを解除する関数。
    onSignal: (cleanup) => {
      const handlers = Object.entries(SIGNALS).map(([name, number]) => {
        const handler = () => {
          cleanup(name);
          process.exit(128 + number);
        };
        process.on(name, handler);
        return [name, handler];
      });
      return () => {
        for (const [name, handler] of handlers) {
          process.off(name, handler);
        }
      };
    },
  };
}

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/**
 * What a phase removes when it fails: credential files and what a backup or
 * install has half written. Node ends on these signals without running
 * finally blocks, so the signal handler removes them too.
 *
 * 日本語
 * フェーズが失敗したときに削除するもの: 資格情報ファイルや、backup / install が
 * 書きかけたもの。Node.js はこれらのシグナルを受けると finally ブロックを
 * 実行せずに終了するため、シグナルハンドラーでも削除する。
 * 【補足】Ctrl+C で中断されてもパスワード入りの一時ファイルが残らないようにする仕組み。
 * 作成時に Set へ登録し、正常に片付けたら Set から外す。
 */
const removeOnSignal = new Set();

// 【補足】コマンドを実行し、起動失敗または終了コードが 0 以外なら Refusal を投げる。
// エラーメッセージには stderr（なければ終了コード）を入れる。
function runChecked(system, command, args, options) {
  const result = system.run(command, args, options);
  if (result.error) {
    throw new Refusal(`${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const reason =
      String(result.stderr ?? '').trim() || `exit ${result.status}`;
    throw new Refusal(`${command} ${args.join(' ')}: ${reason}`);
  }
  return result;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

// 【補足】シェルの `which` 相当。searchPath（省略時は systemd の既定 PATH）から
// 実行可能なファイルを探す。名前に / を含めばそのパスだけを確認する。
function which(name, searchPath) {
  const candidates = name.includes('/')
    ? [name]
    : (searchPath || SYSTEMD_PATH)
        .split(':')
        .filter(Boolean)
        .map((directory) => path.join(directory, name));
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

// 【補足】ファイルの SHA-256 をストリームで読みながら計算する（大きな jar でもメモリを
// 食わない）。`for await` は非同期イテレーター（ストリームのチャンク）を順に読む構文。
async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

/** Files a distribution's SHA256SUMS lists, and the ones that differ. */
// 配布物の SHA256SUMS に載っているファイル一覧と、ハッシュが一致しないファイル一覧を返す。
// 【補足】配布物が改ざん・破損していないかを確認する。絶対パスや `..` を含む行は
// 配布物の外を指しうる（パストラバーサル）ので不正な行として failed に入れる。
export async function verifyChecksums(root) {
  const text = await readFile(path.join(root, 'SHA256SUMS'), 'utf8');
  const listed = [];
  const failed = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (
      !match ||
      path.isAbsolute(match[2]) ||
      match[2].split('/').includes('..')
    ) {
      failed.push(line);
      continue;
    }
    listed.push(match[2]);
    const file = path.join(root, match[2]);
    if (!(await isFile(file)) || (await sha256(file)) !== match[1]) {
      failed.push(match[2]);
    }
  }
  return { listed, failed };
}

/**
 * Lets every account read the release's own files and enter its
 * directories, whatever umask they were extracted with: the service account
 * runs them, and they hold no secrets. Files SHA256SUMS does not list, such as
 * an operator's, keep their modes.
 *
 * 日本語
 * 展開時の umask に関係なく、リリース自身のファイルを全アカウントが読めるように、
 * ディレクトリには入れる（実行ビット）ようにする。サービスアカウントがそれらを
 * 実行し、かつ秘密情報は含まないからだ。SHA256SUMS に載っていないファイル
 * （オペレーターが置いたものなど）のモードは変えない。
 * 【補足】ファイルは読み取り権 0444（元々所有者実行可なら 0555）を足し、
 * 親ディレクトリには 0555 を足す。既存のビットは消さずに OR で加えるだけ。
 */
async function grantRead(root, files) {
  const directories = new Set([root]);
  for (const name of files) {
    const file = path.join(root, name);
    const stats = await lstat(file);
    if (!stats.isFile()) {
      continue;
    }
    const { mode } = stats;
    await chmod(file, (mode & 0o7777) | (mode & 0o100 ? 0o555 : 0o444));
    for (
      let parent = path.dirname(file);
      parent !== root;
      parent = path.dirname(parent)
    ) {
      directories.add(parent);
    }
  }
  for (const directory of directories) {
    const { mode } = await stat(directory);
    await chmod(directory, (mode & 0o7777) | 0o555);
  }
}

// Mirrors the owner and mode, so a 0600 file stays the account's own.
// 所有者とモードを引き継いでコピーする。0600 のファイルはそのアカウント専用のまま保たれる。
// 【補足】まず一時ファイルにコピーしてから rename で置き換える（rename は同一ファイル
// システム内でアトミックなので、途中状態のファイルが見えない）。失敗時は一時ファイルを消す。
async function copyPreserving(source, destination) {
  const temporary = `${destination}.tmp-${randomBytes(4).toString('hex')}`;
  const { mode, uid, gid } = await stat(source);
  await copyFile(source, temporary, constants.COPYFILE_EXCL);
  try {
    await chown(temporary, uid, gid);
    await chmod(temporary, mode & 0o7777);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The deployment
// デプロイ（現在の配置状態）の読み取り

// 【補足】`systemctl show` で unit のプロパティを読み、扱いやすいオブジェクトに変換する。
// 状態・再起動回数・ExecStart・環境変数ファイル・実行ユーザーなどを含む。
async function showUnit(system, name) {
  const result = runChecked(system, 'systemctl', [
    'show',
    name,
    ...SHOW_PROPERTIES.flatMap((property) => ['-p', property]),
  ]);
  const properties = parseShow(result.stdout);
  const first = (key) => properties.get(key)?.[0] ?? '';
  return {
    name,
    loaded: first('LoadState') === 'loaded',
    activeState: first('ActiveState'),
    subState: first('SubState'),
    restarts: Number(first('NRestarts')) || 0,
    execStart: first('ExecStart'),
    execPath: execStartPath(first('ExecStart')),
    environmentFiles: (properties.get('EnvironmentFiles') ?? [])
      .filter(Boolean)
      .map(environmentFileEntry),
    assignments: parseEnvironmentAssignments(first('Environment')),
    user: first('User'),
    workingDirectory: first('WorkingDirectory'),
    controlGroup: first('ControlGroup'),
    unitFiles: [
      first('FragmentPath'),
      ...first('DropInPaths').split(/\s+/),
    ].filter(Boolean),
    activeEnter: first('ActiveEnterTimestampMonotonic'),
    inactiveEnter: first('InactiveEnterTimestampMonotonic'),
    result: first('Result'),
    execMainStatus: first('ExecMainStatus'),
  };
}

// Environment files override Environment=, later files earlier ones.
// 環境変数ファイルは Environment= を上書きし、後のファイルは前のファイルを上書きする。
// 【補足】systemd と同じ優先順位で、サービスが実際に受け取る環境変数を再現する。
// 戻り値の missing は、必須（optional でない）なのに読めなかったファイルの一覧。
async function unitEnvironment(unit) {
  const environment = new Map(unit.assignments);
  const missing = [];
  for (const entry of unit.environmentFiles) {
    let text;
    try {
      text = await readFile(entry.path, 'utf8');
    } catch {
      if (!entry.optional) {
        missing.push(entry.path);
      }
      continue;
    }
    for (const [key, value] of parseEnvironmentFile(text)) {
      environment.set(key, value);
    }
  }
  return { environment, missing };
}

// systemd names a unit's cgroup within the hierarchy it manages: the unified
// one, or on cgroup v1 and the hybrid layout its own named hierarchy.
// systemd は unit の cgroup 名を、自分が管理する階層の中で付ける。cgroup v2 なら
// 統合（unified）階層、cgroup v1 やハイブリッド構成なら systemd 専用の名前付き階層。
// 【補足】unit 配下で動くプロセス（Runtime ワーカーを含む）を数えるために、
// どちらの階層を見ればよいかを判定する。
async function cgroupHierarchy(system) {
  const root = system.cgroupRoot;
  if (await exists(path.join(root, 'cgroup.controllers'))) {
    return root;
  }
  if (await exists(path.join(root, 'systemd', 'cgroup.procs'))) {
    return path.join(root, 'systemd');
  }
  throw new Refusal(
    `${root} holds neither the unified cgroup hierarchy nor systemd's, so the Runtime workers cannot be counted.`,
  );
}

// 【補足】unit の cgroup に属するプロセス ID 一覧を返す。stop フェーズで「サーバー本体
// だけでなく、そこから起動された Runtime ワーカーも全部止まったか」を確かめるのに使う。
async function processesOf(system, unit) {
  if (!unit.controlGroup) {
    return [];
  }
  const file = path.join(
    await cgroupHierarchy(system),
    unit.controlGroup,
    'cgroup.procs',
  );
  let text;
  try {
    text = await system.readCgroup(file);
  } catch (error) {
    // systemd removes a cgroup once its last process exits, and a cgroup
    // being removed answers ENODEV.
    // systemd は最後のプロセスが終了すると cgroup を削除し、削除中の cgroup は
    // ENODEV を返す。どちらも「プロセスなし」として扱う。
    if (error.code === 'ENOENT' || error.code === 'ENODEV') {
      return [];
    }
    throw new Refusal(
      `cannot read ${file} (${error.code ?? error.message}), so the Runtime workers of ${unit.name} cannot be counted.`,
    );
  }
  return text.split('\n').filter(Boolean);
}

// 【補足】配布物の manifest.json（バージョンや同梱コンポーネント情報）を読む。
// 読めなければ例外ではなく undefined を返し、呼び出し側で problems に積む。
async function readManifest(root) {
  try {
    return await readJson(path.join(root, 'manifest.json'));
  } catch {
    return undefined;
  }
}

// The link install renames over the distribution path, which it names
// <distribution>.upgrade-<8 hex digits>; other names are the operator's.
// install は配布物パスの上にシンボリックリンクを rename で被せる。その一時リンク名は
// <配布物>.upgrade-<16 進 8 桁>。それ以外の名前はオペレーターのものとみなす。
// 【補足】「リンクを作ってから rename で差し替える」ことで、配布物パスが一瞬も
// 存在しない時間を作らずにリリースを切り替えられる（アトミックな切り替え）。
function isInstallLink(current, entry) {
  const prefix = `${path.basename(current)}.upgrade-`;
  return (
    entry.isSymbolicLink() &&
    entry.name.startsWith(prefix) &&
    /^[0-9a-f]{8}$/.test(entry.name.slice(prefix.length))
  );
}

// A crash between moving a directory away and the rename that puts the link
// in its place leaves the link beside the missing path.
// ディレクトリを退避してから、その場所へリンクを rename するまでの間にクラッシュすると、
// 存在しない配布物パスの隣にリンクだけが残る。
// 【補足】その残ったリンクがちょうど 1 つならそのパスを返す（inspect が復旧手順
// `mv -T <link> <配布物>` を案内するのに使う）。
async function interruptedInstall(current) {
  let entries;
  try {
    entries = await readdir(path.dirname(current), { withFileTypes: true });
  } catch {
    return undefined;
  }
  const links = entries.filter((entry) => isInstallLink(current, entry));
  return links.length === 1
    ? path.join(path.dirname(current), links[0].name)
    : undefined;
}

// The names install gives a copy and a configuration file before the rename
// that puts each in place.
// install がコピー中のディレクトリと設定ファイルに、rename で所定位置へ置く前に付ける名前。
// 【補足】`.<名前>.partial-xxxxxxxx`（コピー中のリリース）と `*.tmp-xxxxxxxx`（コピー中のファイル）。
const PARTIAL_COPY = /^\..+\.partial-[0-9a-f]{8}$/;
const PARTIAL_FILE = /\.tmp-[0-9a-f]{8}$/;

/**
 * What an install that was killed left behind once the distribution path
 * exists again: partial copies, links it made, and half-copied operator
 * files in the release it will use. A later install removes them; a stray
 * link would otherwise hide the one a later interruption leaves.
 *
 * 日本語
 * 強制終了された install が、配布物パスが再び存在するようになった後に残した
 * もの: 途中までのコピー、作ったリンク、使う予定のリリース内で途中までコピーされた
 * オペレーターのファイル。次の install がこれらを削除する。余分なリンクが残って
 * いると、後でまた中断したときに残るリンクと区別できなくなる
 * （interruptedInstall は「ちょうど 1 つ」のときだけ復旧案内を出すため）。
 */
async function interruptedInstallLeftovers(deployment) {
  const found = [];
  const collect = async (directory, matches) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (matches(entry)) {
        found.push(path.join(directory, entry.name));
      }
    }
  };
  await collect(
    deployment.releases,
    (entry) => entry.isDirectory() && PARTIAL_COPY.test(entry.name),
  );
  await collect(path.dirname(deployment.current), (entry) =>
    isInstallLink(deployment.current, entry),
  );
  await collect(
    path.join(deployment.releases, deployment.manifest.version, 'config'),
    (entry) => entry.isFile() && PARTIAL_FILE.test(entry.name),
  );
  return found;
}

/** Everything a phase reads about the running deployment, read afresh. */
// 稼働中のデプロイについてフェーズが必要とする情報すべてを、毎回読み直して返す。
// 【補足】全フェーズの起点となる関数。主な処理:
// 1. 新配布物（このスクリプトのある場所）の manifest.json を読む。
// 2. server / harness unit を systemctl show で読む。
// 3. server の ExecStart から「現在の配布物パス」（current、通常はシンボリックリンク）と
//    リリース置き場（releases、既定は <current>-releases）を割り出す。
// 4. インストール済みリリースの manifest、両 unit の環境変数、Harness 資格情報ファイルを読む。
// 異常は例外にせず deployment.problems に文字列で積み、remedy に対処法を入れる。
// 各フェーズは problems を見て進めるか拒否するかを決める。
async function inspect(system, options) {
  const { distribution } = system;
  const manifest = await readManifest(distribution);
  const server = await showUnit(system, options.serverUnit);
  const harness = await showUnit(system, options.harnessUnit);
  const deployment = {
    distribution,
    manifest,
    server,
    harness,
    problems: [],
  };
  if (!manifest) {
    deployment.problems.push(`${distribution}/manifest.json is unreadable`);
    deployment.remedy = 'extract the verified archive again';
    return deployment;
  }
  for (const unit of [server, harness]) {
    if (!unit.loaded) {
      deployment.problems.push(`${unit.name} is not a loaded unit`);
    }
  }
  if (!server.execPath?.endsWith(`/${SERVER_LAUNCHER}`)) {
    deployment.problems.push(
      `${server.name} does not start ${SERVER_LAUNCHER} from a distribution`,
    );
    return deployment;
  }
  deployment.current = path.dirname(path.dirname(server.execPath));
  deployment.releases = options.releases ?? `${deployment.current}-releases`;
  try {
    const link = await lstat(deployment.current);
    deployment.currentIsLink = link.isSymbolicLink();
    deployment.currentTarget = await realpath(deployment.current);
  } catch {
    const link = await interruptedInstall(deployment.current);
    if (link) {
      deployment.problems.push(
        `${deployment.current} is missing and ${link} is left from an interrupted install`,
      );
      deployment.remedy = `finish the install with mv -T ${link} ${deployment.current}, then run start`;
    } else {
      deployment.problems.push(`${deployment.current} does not exist`);
    }
    return deployment;
  }
  deployment.installed = await readManifest(deployment.current);
  if (!deployment.installed) {
    deployment.problems.push(
      `${deployment.current}/manifest.json is unreadable`,
    );
  }
  const serverEnvironment = await unitEnvironment(server);
  const harnessEnvironment = await unitEnvironment(harness);
  deployment.serverEnvironment = serverEnvironment.environment;
  deployment.harnessEnvironment = harnessEnvironment.environment;
  for (const file of [
    ...serverEnvironment.missing,
    ...harnessEnvironment.missing,
  ]) {
    deployment.problems.push(`environment file ${file} is unreadable`);
  }
  // 【補足】サーバーが Harness へ接続するための資格情報ファイル（EnvironmentFile 形式）。
  const credentialsFile = deployment.serverEnvironment.get(
    'QWEN_MANAGED_AGENT_HARNESS_CREDENTIALS_FILE',
  );
  if (credentialsFile) {
    deployment.credentialsFile = credentialsFile;
    try {
      deployment.credentials = parseEnvironmentFile(
        await readFile(credentialsFile, 'utf8'),
      );
    } catch {
      deployment.problems.push(
        `credentials file ${credentialsFile} is unreadable`,
      );
    }
  }
  return deployment;
}

/** Operator files in the installed release's config/, which the release itself does not list. */
// インストール済みリリースの config/ にある、リリース自体が SHA256SUMS に載せていない
// （＝オペレーターが置いた）ファイル。
// 【補足】install で新リリースへ引き継ぐ設定ファイル（application.yml など）を見つける。
// files は通常ファイル、others はディレクトリ等（自動では引き継げないもの）。
async function operatorConfigFiles(root) {
  const directory = path.join(root, 'config');
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return { files: [], others: [] };
  }
  let listed = new Set(['config/application.example.yml']);
  try {
    listed = new Set(
      (await readFile(path.join(root, 'SHA256SUMS'), 'utf8'))
        .split('\n')
        .map((line) => /^[0-9a-f]{64} [ *](.+)$/.exec(line)?.[1])
        .filter(Boolean),
    );
  } catch {
    // An archive without SHA256SUMS: only the template is the release's.
    // SHA256SUMS のないアーカイブ: リリース自身のものはテンプレートだけとみなす。
  }
  const files = [];
  const others = [];
  for (const entry of entries) {
    if (listed.has(`config/${entry.name}`)) {
      continue;
    }
    (entry.isFile() ? files : others).push(entry.name);
  }
  return { files: files.sort(), others: others.sort() };
}

// ---------------------------------------------------------------------------
// Rows
// 結果行（チェック結果の表形式出力）
// 【補足】check / start / verify は結果を「STATUS CHECK DETAIL」の表で出す。
// status は OK / WARN / FAIL / SKIP など、fix は対処法。

const row = (name, status, detail, fix) => ({ name, status, detail, fix });

// Row text is display text: each control byte shows as U+FFFD, without the
// length bound printable() also applies, which a long path must not hit.
// 行のテキストは表示用なので、制御文字は U+FFFD（置換文字）で表示する。
// printable() と違って長さ制限はかけない（長いパスが切られては困るため）。
// 【補足】ファイル名などに埋め込まれた制御文字で端末表示が乱される
// （エスケープシーケンス注入）のを防ぐ。
function rowText(text) {
  // eslint-disable-next-line no-control-regex -- matching control bytes is the point
  return text.replace(/[\x00-\x1F\x7F-\x9F]/g, '\uFFFD');
}

function printRows(system, title, rows) {
  system.out(title);
  system.out(`${'STATUS'.padEnd(6)} ${'CHECK'.padEnd(14)} DETAIL`);
  for (const { name, status, detail, fix } of rows) {
    system.out(`${status.padEnd(6)} ${name.padEnd(14)} ${rowText(detail)}`);
    if (fix) {
      system.out(`${''.padEnd(6)} ${''.padEnd(14)} fix: ${rowText(fix)}`);
    }
  }
  const count = (status) =>
    rows.filter((each) => each.status === status).length;
  system.out(
    `${rows.length} check(s), ${count('WARN')} warning(s), ${count('FAIL')} failure(s)`,
  );
}

// 【補足】1 行でも FAIL があれば true（フェーズの失敗判定に使う）。
const failed = (rows) => rows.some((each) => each.status === 'FAIL');

// 【補足】`java -version` などを実行して stdout と stderr をつなげた出力を返す
// （java は stderr にバージョンを出すため両方を見る）。失敗時は undefined。
function versionOutput(system, command, args, searchPath) {
  const result = system.run(command, args, {
    env: { PATH: searchPath || SYSTEMD_PATH },
  });
  if (result.error || result.status !== 0) {
    return undefined;
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
}

// Flyway's versioned, undo and repeatable prefixes are case-sensitive; its
// suffix is not.
// Flyway のバージョン付き（V）・取り消し（U）・繰り返し（R）の接頭辞は大文字小文字を
// 区別するが、拡張子は区別しない。
// 【補足】Flyway は Java の DB マイグレーションツール。`db/.../V3__add_table.sql` の
// ようなファイルを順に適用してスキーマを更新する。
const MIGRATION_SCRIPT = /^(db\/.+\/[VUR][^/]*__[^/]*)$/;
// Flyway reads its location off the classpath: the server's own classes, and
// the nested jars of its modules, since the module that owns the schema
// ships it in one.
// Flyway はクラスパスからスクリプトを読む。つまりサーバー自身のクラス群と、
// モジュールのネストされた jar の両方を見る（スキーマを持つモジュールは
// スクリプトを自分の jar に入れて配布するため）。
const CLASSES = 'BOOT-INF/classes/';
const NESTED_JAR = /^BOOT-INF\/lib\/[^/]+\.jar$/;

/** The entries of the zip archive `read` reads, which is `size` bytes long. */
// `read` で読める、長さ `size` バイトの zip アーカイブのエントリ一覧を返す。
// 【補足】jar（＝zip）を外部ライブラリなしで最小限解析する自前実装:
// 1. 末尾（最大 22+65535 バイト）から「中央ディレクトリ終端（EOCD）」署名 PK\x05\x06 を探す。
// 2. EOCD からエントリ数・中央ディレクトリの位置とサイズを読む（ZIP64 は非対応で拒否）。
// 3. 中央ディレクトリの各レコード（署名 0x02014b50）から圧縮方式・圧縮後サイズ・
//    ローカルヘッダー位置・ファイル名を取り出す。
// read(length, position) は「position から length バイト読む」関数で、これを差し替える
// ことでネストされた jar の内部も同じ関数で読める。
async function zipEntries(read, size, label) {
  const tailLength = Math.min(size, 22 + 0xffff);
  const tail = await read(tailLength, size - tailLength);
  const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) {
    throw new Error(`${label} is not a zip archive`);
  }
  const count = tail.readUInt16LE(end + 10);
  const offset = tail.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) {
    throw new Error(`${label} is a ZIP64 archive`);
  }
  const directory = await read(tail.readUInt32LE(end + 12), offset);
  const entries = [];
  for (let at = 0, index = 0; index < count; index += 1) {
    if (directory.readUInt32LE(at) !== 0x02014b50) {
      throw new Error(`${label} has a damaged central directory`);
    }
    const nameLength = directory.readUInt16LE(at + 28);
    entries.push({
      method: directory.readUInt16LE(at + 10),
      length: directory.readUInt32LE(at + 20),
      local: directory.readUInt32LE(at + 42),
      name: directory.toString('utf8', at + 46, at + 46 + nameLength),
    });
    at +=
      46 +
      nameLength +
      directory.readUInt16LE(at + 30) +
      directory.readUInt16LE(at + 32);
  }
  return entries;
}

// Where an entry's data starts: past its local header, whose name and extra
// field may differ in length from the central directory's.
// エントリのデータの開始位置。ローカルヘッダーの後ろだが、ローカルヘッダーの
// ファイル名・拡張フィールドの長さは中央ディレクトリのものと異なりうるので、
// ローカルヘッダー自体を読んで計算する。
async function dataStart(read, entry) {
  const header = await read(30, entry.local);
  return entry.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

/** The Flyway scripts in a Spring Boot jar, by path, as SHA-256 digests. */
// Spring Boot jar に含まれる Flyway スクリプトを、パス → SHA-256 ダイジェストの Map で返す。
// 【補足】新旧 jar のマイグレーションスクリプトを比較し、「既に適用済みのスクリプトが
// 書き換えられていないか」「新リリースで追加されるスキーマ変更は何か」を check で
// 判定するために使う（Flyway は適用済みスクリプトの変更をチェックサム不一致で拒否する）。
export async function migrationScripts(jar) {
  const handle = await open(jar, 'r');
  const read = async (length, position) => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead !== length) {
      throw new Error(`${jar} ends early`);
    }
    return buffer;
  };
  const scripts = new Map();
  // Where each script was first found: BOOT-INF/classes or a nested jar.
  // 各スクリプトを最初に見つけた場所（BOOT-INF/classes かネストされた jar か）。
  const containers = new Map();
  // 【補足】1 エントリを読み、.sql なら展開（method 8 = deflate、0 = 無圧縮）して
  // ハッシュを登録する。
  const add = async (from, entry, script, label, container) => {
    if (!script || !script.toLowerCase().endsWith('.sql')) {
      return;
    }
    const data = await from(entry.length, await dataStart(from, entry));
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(
        `${entry.name} in ${label} uses compression method ${entry.method}`,
      );
    }
    const content = entry.method === 8 ? inflateRawSync(data) : data;
    const digest = createHash('sha256').update(content).digest('hex');
    // The same path in the classes and a module, or in two modules, is one
    // script to Flyway only when the copies match; otherwise which one the
    // database gets depends on the class loader, so the row cannot tell.
    // 同じパスがクラス群とモジュール、あるいは 2 つのモジュールにある場合、Flyway に
    // とって 1 つのスクリプトとみなせるのは中身が一致するときだけ。一致しなければ
    // どちらが DB に適用されるかはクラスローダー次第なので、判定できない（エラーにする）。
    if (scripts.has(script) && scripts.get(script) !== digest) {
      throw new Error(
        `${jar} ships two different copies of ${script}, in ${containers.get(script)} and in ${container}`,
      );
    }
    scripts.set(script, digest);
    containers.set(script, containers.get(script) ?? container);
  };
  try {
    const { size } = await handle.stat();
    for (const entry of await zipEntries(read, size, jar)) {
      if (entry.name.startsWith(CLASSES)) {
        const script = MIGRATION_SCRIPT.exec(
          entry.name.slice(CLASSES.length),
        )?.[1];
        await add(read, entry, script, jar, 'BOOT-INF/classes');
      } else if (NESTED_JAR.test(entry.name) && entry.method === 0) {
        // Spring Boot stores a nested jar as it is, so its own entries read
        // in place, without reading the whole jar.
        // Spring Boot はネストされた jar を無圧縮（method 0）で格納するので、
        // jar 全体を読み込まずにその場で内部エントリを読める。
        // 【補足】nested は「外側 jar 内のオフセットに変換して読む」read 関数。
        const label = `${entry.name} in ${jar}`;
        const start = await dataStart(read, entry);
        const nested = async (length, position) => {
          if (position + length > entry.length) {
            throw new Error(`${label} ends early`);
          }
          return read(length, start + position);
        };
        for (const inner of await zipEntries(nested, entry.length, label)) {
          await add(
            nested,
            inner,
            MIGRATION_SCRIPT.exec(inner.name)?.[1],
            label,
            entry.name,
          );
        }
      }
    }
    return scripts;
  } finally {
    await handle.close();
  }
}

// Flyway's version of V<version>__<description>.sql, as numbers, or
// undefined for a script that has none.
// V<バージョン>__<説明>.sql の Flyway バージョンを数値配列で返す。バージョンを
// 持たないスクリプト（U や R）は undefined。
// 【補足】例: `V1_2__init.sql` → [1n, 2n]（`_` は `.` と同じ区切り）。
function migrationVersion(name) {
  const version = /^V([^_].*?)__/.exec(name)?.[1].replaceAll('_', '.');
  if (!version || !/^\d+(\.\d+)*$/.test(version)) {
    return undefined;
  }
  return version.split('.').map(BigInt);
}

// Flyway compares versions part by part, a missing part counting as 0.
// Flyway はバージョンを要素ごとに比較し、欠けている要素は 0 とみなす（1.2 と 1.2.0 は等しい）。
// 【補足】`0n` は BigInt のリテラル。
function compareMigrationVersions(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0n;
    const b = right[index] ?? 0n;
    if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

// 【補足】manifest.json の components から role が control-plane のもの（サーバー jar）の
// パスを返す。`?.` によって manifest や components が無くても例外にならず undefined になる。
function controlPlaneJar(root, manifest) {
  const component = manifest?.components?.find(
    (each) => each.role === 'control-plane',
  );
  if (!component) {
    throw new Error(`${root}/manifest.json names no control-plane jar`);
  }
  return path.join(root, component.path);
}

// Flyway applies only scripts the database has not seen, and the server
// refuses a schema it no longer matches. Until the first formal release a
// release may rewrite its baseline in place, so the scripts are compared by
// content, not by the version the manifests name.
// Flyway は DB がまだ適用していないスクリプトだけを適用し、サーバーはもう一致しない
// スキーマを拒否する。最初の正式リリースまではリリースがベースライン（初期スクリプト）を
// その場で書き換えることがあるため、manifest のバージョンではなく中身で比較する。
// 【補足】判定の流れ（新旧 jar のスクリプトを比較）:
// 1. 読めなければ WARN（初回起動時にサーバー自身が拒否するので致命的ではない）。
// 2. 旧にあるスクリプトが新で消えた／中身が変わった（R 以外）→ FAIL
//    （Flyway の validate が失敗して起動できない）。
// 3. 新規・変更スクリプトのうち、適用済み最新バージョン以下のもの → FAIL
//    （outOfOrder 無効なので Flyway が拒否する）。
// 4. 新規適用があれば WARN（元に戻すには DB バックアップしかない）、なければ PASS。
// 引数は deployment オブジェクトを分割代入（destructuring）で受け取っている。
async function databaseRow({
  currentTarget,
  distribution,
  installed,
  manifest,
}) {
  let before;
  let after;
  try {
    [before, after] = await Promise.all(
      [
        controlPlaneJar(currentTarget, installed),
        controlPlaneJar(distribution, manifest),
      ].map(async (jar) => {
        const scripts = await migrationScripts(jar);
        // No server ships without its schema, so none found is a misread.
        // スキーマなしで出荷されるサーバーはないので、1 つも見つからないのは読み取りミス。
        if (scripts.size === 0) {
          throw new Error(`no Flyway script found in ${jar}`);
        }
        return scripts;
      }),
    );
  } catch (error) {
    return row(
      'database',
      'WARN',
      `cannot compare the Flyway scripts (${error.message}); the first start refuses a database this release cannot serve`,
    );
  }
  // Flyway runs a changed repeatable script again; any other change to a
  // script the database ran, or its removal, fails validation.
  // Flyway は変更された繰り返しスクリプト（R）は再実行するが、DB が実行済みの
  // それ以外のスクリプトが変更・削除されていると検証（validation）に失敗する。
  const repeatable = (name) => path.posix.basename(name).startsWith('R');
  const name = (each) => path.posix.basename(each);
  const rewritten = [...before.keys()]
    .filter(
      (each) =>
        !after.has(each) ||
        (!repeatable(each) && after.get(each) !== before.get(each)),
    )
    .map(name);
  if (rewritten.length > 0) {
    return row(
      'database',
      'FAIL',
      `this release changed or removed ${rewritten.join(', ')}, which the installed database ran, so it cannot start on that database`,
      'keep the installed release, or deploy this one on a new, empty database',
    );
  }
  const applied = [...after.keys()]
    .filter((each) => before.get(each) !== after.get(each))
    .map(name);
  // Flyway runs a new versioned script only above the newest one the
  // database ran, as outOfOrder stays off.
  // outOfOrder が無効なので、Flyway が新しいバージョン付きスクリプトを実行するのは、
  // DB が実行済みの最新スクリプトより新しいバージョンのものだけ。
  // 【補足】`.at(-1)` は配列の最後の要素（ソート後の最大バージョン）。
  const newest = [...before.keys()]
    .map(name)
    .filter((each) => migrationVersion(each))
    .sort((a, b) =>
      compareMigrationVersions(migrationVersion(a), migrationVersion(b)),
    )
    .at(-1);
  const below = applied.filter(
    (each) =>
      newest &&
      migrationVersion(each) &&
      compareMigrationVersions(
        migrationVersion(each),
        migrationVersion(newest),
      ) <= 0,
  );
  if (below.length > 0) {
    return row(
      'database',
      'FAIL',
      `this release adds ${below.join(', ')}, which does not sort after ${newest}, the newest script the installed database ran, so Flyway refuses it`,
      'keep the installed release; migrations out of order are not supported',
    );
  }
  return applied.length > 0
    ? row(
        'database',
        'WARN',
        `start applies ${applied.join(', ')}; only the database backup undoes it`,
      )
    : row(
        'database',
        'PASS',
        `the ${after.size} Flyway script(s) did not change`,
      );
}

// 【補足】新旧リリースのバージョン比較行。同じ製品名で新しいバージョンのときだけ PASS。
// 同一バージョン（既にインストール済み）とダウングレードは FAIL にする
// （ダウングレードはバックアップからの復元で行う運用）。
function versionRow({ current, installed, manifest }) {
  if (installed.name !== manifest.name) {
    return row(
      'version',
      'FAIL',
      `${current} holds ${installed.name}, not ${manifest.name}`,
    );
  }
  let order;
  try {
    order = compareVersions(manifest.version, installed.version);
  } catch (error) {
    return row('version', 'FAIL', error.message);
  }
  if (order > 0) {
    return row(
      'version',
      'PASS',
      `${installed.version} -> ${manifest.version}`,
    );
  }
  return order === 0
    ? row(
        'version',
        'FAIL',
        `${manifest.version} is already installed`,
        'run start or verify for this release',
      )
    : row(
        'version',
        'FAIL',
        `${manifest.version} is older than the installed ${installed.version}`,
        'a downgrade restores the backup instead; see docs/deployment.md',
      );
}

// The new release reads the Broker pair from the Harness's environment only.
// The backup must keep the files the old release reads, so this is an edit
// after backup: check warns about it, and start refuses until it is done.
// 新リリースは Broker の設定（URL とトークンの組）を Harness の環境変数からしか読まない。
// バックアップには旧リリースが読むファイルをそのまま残す必要があるので、この書き換えは
// backup の後に行う作業になる。check は警告を出し、start は書き換えが済むまで拒否する。
// 【補足】旧形式 QWEN_HOSTED_HARNESS_BROKER_ARGS が残っている、あるいは Broker トークンが
// Harness 側とサーバー側の両方に設定されている場合を WARN にする。
function harnessEnvironmentRow(deployment) {
  const credentials = deployment.credentials ?? deployment.harnessEnvironment;
  const name = deployment.credentialsFile ?? deployment.harness.name;
  if (credentials.has('QWEN_HOSTED_HARNESS_BROKER_ARGS')) {
    return row(
      'harness-env',
      'WARN',
      `${name} sets QWEN_HOSTED_HARNESS_BROKER_ARGS, which this release no longer reads`,
      'after backup, replace it with QWEN_MANAGED_RUNTIME_BROKER_URL and QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
    );
  }
  if (
    deployment.credentials?.has('QWEN_MANAGED_RUNTIME_BROKER_TOKEN') &&
    deployment.serverEnvironment.has('QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN')
  ) {
    return row(
      'harness-env',
      'WARN',
      `both ${name} and ${deployment.server.name} set the Broker token, which this release refuses`,
      `after backup, delete QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN from ${deployment.server.name}'s environment`,
    );
  }
  return row('harness-env', 'PASS', `${name} uses the current Broker settings`);
}

/** The rows that decide whether this distribution can replace the installed one. */
// この配布物でインストール済みのものを置き換えてよいかを決める結果行の一覧。
// 【補足】check フェーズの本体。次の項目を順に評価する:
// distribution（SHA256SUMS 照合）→ deployment（inspect の problems）→ version →
// database（Flyway）→ java → node → qwen-code（Harness の CLI バージョン）→
// harness-env → config（引き継ぐ設定ファイル）→ unit-files（テンプレート差分）→ layout。
// deployment に問題があれば、以降は判定できないのでそこで打ち切る。
export async function compatibilityRows(system, deployment) {
  const rows = [];
  const { manifest } = deployment;
  const sums = await verifyChecksums(deployment.distribution).catch(() => ({
    listed: [],
    failed: ['SHA256SUMS'],
  }));
  rows.push(
    sums.failed.length === 0 && sums.listed.includes('manifest.json')
      ? row(
          'distribution',
          'PASS',
          `${sums.listed.length} file(s) match SHA256SUMS`,
        )
      : row(
          'distribution',
          'FAIL',
          `${sums.failed.slice(0, 3).join(', ') || 'manifest.json'} does not match SHA256SUMS`,
          'extract the verified archive again',
        ),
  );
  if (deployment.problems.length > 0) {
    rows.push(
      row(
        'deployment',
        'FAIL',
        deployment.problems.join('; '),
        deployment.remedy ??
          'install the units as systemd/README.md shows, or pass --server-unit and --harness-unit',
      ),
    );
    return rows;
  }
  rows.push(
    row(
      'deployment',
      'PASS',
      `${deployment.server.name} runs ${deployment.current}${deployment.currentIsLink ? ` -> ${deployment.currentTarget}` : ''}`,
    ),
  );

  rows.push(versionRow(deployment));

  rows.push(await databaseRow(deployment));

  // 【補足】java はサーバー unit の PATH、node は Harness unit の PATH で探す
  // （サービスが実際に使うものを確認するため）。下限を満たさなければ FAIL、
  // 下限の書式が判定不能なら WARN。
  const javaPath = which('java', deployment.serverEnvironment.get('PATH'));
  const java = javaPath && versionOutput(system, javaPath, ['-version']);
  const javaVersion = javaFeatureVersion(java);
  const javaRange = manifest.compatibility?.java;
  const javaOk = meetsMinimum(javaRange, javaVersion);
  rows.push(
    javaOk
      ? row('java', 'PASS', `${javaPath} is Java ${javaVersion}, ${javaRange}`)
      : row(
          'java',
          javaOk === undefined && javaVersion ? 'WARN' : 'FAIL',
          javaVersion
            ? `${javaPath} is Java ${javaVersion}; this release needs ${javaRange}`
            : `no java on the control plane's PATH`,
          `install a JDK ${javaRange} first`,
        ),
  );

  const harnessPath = deployment.harnessEnvironment.get('PATH');
  const nodePath = which('node', harnessPath);
  const nodeVersion =
    nodePath && versionOutput(system, nodePath, ['--version']);
  const nodeRange = manifest.compatibility?.node;
  const nodeOk = meetsMinimum(nodeRange, nodeVersion);
  rows.push(
    nodeOk
      ? row('node', 'PASS', `${nodePath} is ${nodeVersion}, ${nodeRange}`)
      : row(
          'node',
          nodeOk === undefined && nodeVersion ? 'WARN' : 'FAIL',
          nodeVersion
            ? `${nodePath} is ${nodeVersion}; this release needs ${nodeRange}`
            : `no node on the Harness's PATH`,
          `install Node.js ${nodeRange} first`,
        ),
  );

  // 【補足】Harness が起動する Qwen Code CLI のバージョン確認。Qwen Code の
  // インストールはオペレーター作業なので、一致しなくても FAIL ではなく WARN に留める。
  const qwenWanted = manifest.compatibility?.qwenCodeVersion;
  const qwen =
    deployment.harness.execPath &&
    versionOutput(
      system,
      deployment.harness.execPath,
      ['--version'],
      harnessPath,
    );
  let newer = false;
  try {
    newer = Boolean(qwen) && compareVersions(qwen, qwenWanted) > 0;
  } catch {
    // Not a version to order, such as a build's own string.
    // 順序付けできるバージョンではない（独自ビルドの文字列など）。
  }
  if (qwen === qwenWanted) {
    rows.push(
      row('qwen-code', 'PASS', `${deployment.harness.execPath} is ${qwen}`),
    );
  } else if (newer) {
    // The manifest names the version the release was built and tested
    // with; a later one may be the operator's own patched Harness.
    // manifest に書かれているのはリリースのビルド・テストに使ったバージョン。
    // それより新しいものは、オペレーター独自のパッチ版 Harness かもしれない。
    rows.push(
      row(
        'qwen-code',
        'WARN',
        `${deployment.harness.execPath} is ${qwen}, newer than the ${qwenWanted} this release is built for`,
        `keep Qwen Code ${qwen} for the Harness only if you have tested it with this release; otherwise, after stop, install ${qwenWanted}`,
      ),
    );
  } else {
    rows.push(
      row(
        'qwen-code',
        'WARN',
        `${deployment.harness.execPath ?? 'the Harness'} is ${qwen ?? 'unknown'}; this release is built for ${qwenWanted}`,
        `after stop, install Qwen Code ${qwenWanted} for the Harness`,
      ),
    );
  }

  rows.push(harnessEnvironmentRow(deployment));

  const config = await operatorConfigFiles(deployment.currentTarget);
  rows.push(
    config.others.length > 0
      ? row(
          'config',
          'FAIL',
          `${deployment.current}/config holds ${config.others.join(', ')}, which is not a file`,
          'move it out of the distribution and point server.env at it',
        )
      : row(
          'config',
          'PASS',
          config.files.length > 0
            ? `install copies ${config.files.join(', ')} into the new release`
            : `no operator file in ${deployment.current}/config`,
        ),
  );

  // 【補足】新旧リリースで systemd unit テンプレートが変わっていれば WARN。
  // インストール済み unit はこのスクリプトでは書き換えないので、オペレーターに
  // 手で反映して daemon-reload するよう促す。
  const changed = [];
  for (const template of Object.values(UNIT_TEMPLATES)) {
    const [before, after] = await Promise.all(
      [deployment.currentTarget, deployment.distribution].map((root) =>
        readFile(path.join(root, template), 'utf8').catch(() => undefined),
      ),
    );
    if (before !== after) {
      changed.push(template);
    }
  }
  rows.push(
    changed.length > 0
      ? row(
          'unit-files',
          'WARN',
          `${changed.join(', ')} changed in this release; the installed units stay as they are`,
          'before start, carry their changes over to the installed units and run systemctl daemon-reload',
        )
      : row('unit-files', 'PASS', 'the unit templates did not change'),
  );

  rows.push(await layoutRow(deployment));
  return rows;
}

// 【補足】install が想定するディレクトリ配置（layout）を満たすかの判定行。
// - releases ディレクトリが配布物の中にあってはいけない（自分自身の中へコピーになる）。
// - current が実ディレクトリ（リンクでない）なら、install はそれを releases へ rename で
//   移すため、同じファイルシステム上（stat の dev が同じ）でなければならない。
// PASS 時の detail には install が何をするかの計画（plan）を書く。
async function layoutRow(deployment) {
  const target = path.join(deployment.releases, deployment.manifest.version);
  const inside = (parent) =>
    deployment.releases === parent ||
    deployment.releases.startsWith(`${parent}${path.sep}`);
  // install copies the new distribution into the releases directory.
  // install は新しい配布物を releases ディレクトリへコピーする。
  for (const root of [
    deployment.current,
    deployment.currentTarget,
    deployment.distribution,
  ]) {
    if (inside(root)) {
      return row(
        'layout',
        'FAIL',
        `${deployment.releases} is inside the distribution ${root}`,
        'pass --releases outside it',
      );
    }
  }
  const parent = path.dirname(deployment.current);
  const releasesParent = (await exists(deployment.releases))
    ? deployment.releases
    : path.dirname(deployment.releases);
  try {
    const [a, b] = await Promise.all([stat(parent), stat(releasesParent)]);
    if (!deployment.currentIsLink && a.dev !== b.dev) {
      return row(
        'layout',
        'FAIL',
        `${deployment.releases} is on another file system than ${deployment.current}, which install moves into it`,
        'pass --releases on the same file system',
      );
    }
  } catch {
    return row(
      'layout',
      'FAIL',
      `${releasesParent} does not exist`,
      'create it or pass --releases',
    );
  }
  const plan = deployment.currentIsLink
    ? `install adds ${target} and switches ${deployment.current} to it`
    : `install moves ${deployment.current} to ${path.join(deployment.releases, deployment.installed.version)} and links it to ${target}`;
  const leftovers = await interruptedInstallLeftovers(deployment);
  return row(
    'layout',
    'PASS',
    leftovers.length > 0
      ? `${plan}, after removing what an interrupted install left: ${leftovers.join(', ')}`
      : plan,
  );
}

// ---------------------------------------------------------------------------
// Phases
// 各フェーズの実装
// 【補足】以下の require* / refuseUnless は各フェーズ冒頭で使う前提条件チェック。
// 条件を満たさなければ Refusal を投げ、何も変更せずに終了させる。

// 【補足】root で実行されているか。unit の操作と資格情報ファイルの読み取りに必要。
function requireRoot(system) {
  if (system.uid() !== 0) {
    throw new Refusal(
      'Run the upgrade as root: it manages units and reads their credentials.',
    );
  }
}

// 【補足】inspect が問題を検出していれば、その内容と対処法をまとめて拒否する。
function refuseUnless(deployment) {
  if (deployment.problems.length > 0) {
    throw new Refusal(
      [...deployment.problems, deployment.remedy].filter(Boolean).join('; '),
    );
  }
}

// 【補足】両 unit が停止（inactive / failed）しており、サーバーの cgroup に Runtime
// ワーカーも残っていないことを確認する。backup / install の前提条件。
// next は「次に実行しようとしているフェーズ名」で、メッセージに使う。
async function requireStopped(system, deployment, next) {
  const active = [deployment.server, deployment.harness].filter(
    (unit) => !['inactive', 'failed'].includes(unit.activeState),
  );
  if (active.length > 0) {
    throw new Refusal(
      `${active.map((unit) => unit.name).join(' and ')} still ${active.length > 1 ? 'run' : 'runs'}; run stop before ${next}.`,
    );
  }
  const processes = await processesOf(system, deployment.server);
  if (processes.length > 0) {
    throw new Refusal(
      `Runtime workers of ${deployment.server.name} still run (PID ${processes.join(', ')}); run stop before ${next}.`,
    );
  }
}

// 【補足】インストール済みリリースがこの配布物のバージョンになっているか
// （install 済みか）。start / verify の前提条件。
function requireInstalled(deployment) {
  if (deployment.installed?.version !== deployment.manifest.version) {
    throw new Refusal(
      `${deployment.current} holds ${deployment.installed?.version ?? 'no release'}, not ${deployment.manifest.version}; run install first.`,
    );
  }
}

/** The configuration files the server's launcher hands to Spring. */
// サーバーのランチャーが Spring に渡す設定ファイル一覧。
function serverConfigurationFiles(deployment) {
  const locations = deployment.serverEnvironment.get(
    'SPRING_CONFIG_ADDITIONAL_LOCATION',
  );
  // The launcher's default when the variable is unset.
  // 変数が未設定のときのランチャーの既定値（<配布物>/config/application.yml）。
  return locations === undefined
    ? {
        files: [path.join(deployment.current, 'config/application.yml')],
        unread: [],
      }
    : configurationFiles(locations);
}

/**
 * Where the server keeps its Runtime state: the directory its configuration
 * resolves to, or the one --runtime-state names instead.
 *
 * 日本語
 * サーバーが Runtime の状態を保存する場所。サーバーの設定から解決される
 * ディレクトリか、--runtime-state で指定されたディレクトリ。
 * 【補足】戻り値の形で状況を表す（Java なら判別用の enum + フィールドにするところ）:
 * `{ none: true }` = --runtime-state none（保存しない）／
 * `{ directory, source }` = 対象ディレクトリと、その出どころ／
 * `{ unresolved }` = 設定を解決できなかった理由／`{}` = 設定に指定なし。
 */
async function runtimeState(system, deployment, options) {
  if (options.runtimeState === 'none') {
    return { none: true };
  }
  if (options.runtimeState) {
    return { directory: options.runtimeState, source: '--runtime-state' };
  }
  const resolved = await resolvedConfiguration(system, deployment);
  if (resolved.error) {
    return { unresolved: resolved.error };
  }
  return resolved.runtimeStateDirectory
    ? {
        directory: resolved.runtimeStateDirectory,
        source: resolved.runtimeStateOrigin,
      }
    : {};
}

// 【補足】Runtime 状態ディレクトリを backup できるかの判定行。PASS のときは
// 行オブジェクトに directory を追加で持たせ（スプレッド構文 `...row()` で合成）、
// phaseBackup がそのディレクトリをアーカイブ対象として使う。
async function runtimeStateRow(system, deployment, options) {
  const state = await runtimeState(system, deployment, options);
  const name = 'runtime-state';
  if (state.none) {
    return row(
      name,
      'SKIP',
      'backup archives no Runtime state, as --runtime-state none asks',
    );
  }
  if (state.unresolved) {
    return row(
      name,
      'FAIL',
      `cannot resolve the Runtime state directory: ${state.unresolved}`,
      'pass --runtime-state <the directory the server uses>, or none when it keeps no Runtime state, to check and backup',
    );
  }
  if (!state.directory) {
    return row(
      name,
      'SKIP',
      "the server's configuration names no Runtime state directory, so backup archives none",
    );
  }
  let directory = false;
  try {
    directory = (await stat(state.directory)).isDirectory();
  } catch {
    // Reported below.
    // 下で報告する。
  }
  if (directory) {
    return {
      ...row(
        name,
        'PASS',
        `backup archives ${state.directory} (${state.source})`,
      ),
      directory: state.directory,
    };
  }
  return state.source === '--runtime-state'
    ? row(
        name,
        'FAIL',
        `${state.directory} is not a directory`,
        'pass the directory the server keeps its Runtime state in',
      )
    : row(
        name,
        'WARN',
        `${state.directory} (${state.source}) does not exist, so backup archives no Runtime state`,
        `correct ${state.source} if the server keeps its Runtime state elsewhere`,
      );
}

// 【補足】DB ダンプに必要なもの（単一ホストの MySQL JDBC URL と mysqldump コマンド）が
// そろっているかの判定行。mysqldump はサービスではなくオペレーター（root）の PATH で探す。
function backupToolsRow(deployment, options) {
  if (options.skipDatabase) {
    return row(
      'backup-tools',
      'SKIP',
      'backup dumps no database, as --skip-database asks',
    );
  }
  if (
    !parseMysqlJdbcUrl(
      deployment.serverEnvironment.get('SPRING_DATASOURCE_URL'),
    )
  ) {
    return row(
      'backup-tools',
      'FAIL',
      'SPRING_DATASOURCE_URL is not a single-host jdbc:mysql URL',
      'back the database up yourself and pass --skip-database',
    );
  }
  const mysqldump = which(options.mysqldump, process.env.PATH);
  return mysqldump
    ? row('backup-tools', 'PASS', `backup dumps the database with ${mysqldump}`)
    : row(
        'backup-tools',
        'FAIL',
        `${options.mysqldump} is not installed`,
        'install a MySQL client or pass --mysqldump <path>; with another database backup, pass --skip-database',
      );
}

/** The rows that decide whether backup can stand for the deployment. */
// backup がデプロイ全体のバックアップとして成立するかを決める結果行。
// 【補足】check では表示用に、backup では前提条件チェックとして再利用される。
async function backupRows(system, deployment, options) {
  return [
    backupToolsRow(deployment, options),
    await runtimeStateRow(system, deployment, options),
  ];
}

// 【補足】文字列を、シェルにそのまま貼り付けて実行できる 1 単語に変換する（クォート）。
// check が表示する「次に実行するコマンド」の計画で、パスやオプション値を安全に表示する
// ために使う。安全な文字だけならそのまま、制御文字があれば $'...' 形式、
// それ以外はシングルクォートで囲む（中の ' は '\'' に置き換え）。
function shellWord(word) {
  if (/^[\w@%+=:,./-]+$/.test(word)) {
    return word;
  }
  // Quoted, a control character would still reach the terminal; $'...'
  // spells each as the three-digit octal escapes of its UTF-8 bytes, which
  // bash, zsh and ksh turn back into it. ksh would read a \x escape on
  // through a hex digit after it.
  //
  // 日本語
  // クォートしても制御文字はそのまま端末に届いてしまう。$'...' 形式なら各文字を
  // UTF-8 バイトごとの 3 桁 8 進エスケープ（\NNN）で表せ、bash・zsh・ksh が元の文字に
  // 戻してくれる。\x（16 進）エスケープを使わないのは、ksh が後続の 16 進数字まで
  // 続けて読んでしまうため。
  // eslint-disable-next-line no-control-regex -- matching control bytes is the point
  if (/[\u0000-\u001F\u007F-\u009F]/.test(word)) {
    return `$'${word.replace(
      // eslint-disable-next-line no-control-regex -- as above
      /[\\'\u0000-\u001F\u007F-\u009F]/g,
      (character) =>
        character === '\\' || character === "'"
          ? `\\${character}`
          : [...Buffer.from(character)]
              .map((byte) => `\\${byte.toString(8).padStart(3, '0')}`)
              .join(''),
    )}'`;
  }
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The options a phase was given that the printed plan must repeat. */
// フェーズに渡されたオプションのうち、表示する計画（後続フェーズのコマンド例）でも
// 繰り返し指定すべきもの。
// 【補足】既定値と同じものは省き、names で指定されたオプションだけを
// ` --name value` 形式の文字列にする。値が true のものはフラグだけ出す。
function planFlags(options, names) {
  const flags = {
    'server-unit':
      options.serverUnit !== SERVER_UNIT ? options.serverUnit : undefined,
    'harness-unit':
      options.harnessUnit !== HARNESS_UNIT ? options.harnessUnit : undefined,
    releases: options.releases,
    mysqldump:
      options.mysqldump !== 'mysqldump' ? options.mysqldump : undefined,
    'skip-database': options.skipDatabase || undefined,
    'runtime-state': options.runtimeState,
    // check has refused a --server-url that would print a password.
    // パスワードを表示してしまうような --server-url は check で既に拒否済み。
    'server-url': options.serverUrl,
  };
  return names
    .filter((name) => flags[name] !== undefined)
    .map((name) =>
      flags[name] === true
        ? ` --${name}`
        : ` --${name} ${shellWord(flags[name])}`,
    )
    .join('');
}

// 【補足】check フェーズ。何も変更せず、互換性と backup の前提条件を表で表示し、
// その後に実行すべき手順（計画）を番号付きで表示する。
// 終了コード: FAIL 行があれば 1、なければ 0（シェルスクリプトから判定できる）。
async function phaseCheck(system, deployment, options) {
  // The plan repeats --server-url, so check judges it as start and verify
  // will, an empty one too, as "$CONTROL_PLANE" leaves with it unset.
  // 計画は --server-url を繰り返すので、check も start / verify と同じ基準でそれを
  // 判定する。"$CONTROL_PLANE" が未設定のまま展開されると空文字になるので、空の値も対象。
  if (options.serverUrl !== undefined) {
    refuseServerUrl(options.serverUrl);
  }
  const rows = await compatibilityRows(system, deployment);
  const backup =
    deployment.problems.length === 0
      ? await backupRows(system, deployment, options)
      : [];
  printRows(
    system,
    `Managed Agent upgrade check: ${deployment.installed?.version ?? '?'} -> ${deployment.manifest?.version ?? '?'}`,
    [...rows, ...backup],
  );
  const self = shellWord(
    path.join(deployment.distribution, 'bin/qwen-managed-agent-upgrade'),
  );
  // The steps this command leaves to the operator, where they fall.
  // このコマンドがオペレーターに任せる手作業を、計画中の適切な位置に差し込む。
  // 【補足】qwen-code / harness-env / unit-files 行が PASS でなく fix を持つ場合、
  // その fix を「(manual)」付きの手順として install と start の間に入れる。
  const manual = (name) => {
    const found = rows.find((each) => each.name === name);
    return found && found.status !== 'PASS' && found.fix
      ? [`${found.fix[0].toUpperCase()}${found.fix.slice(1)} (manual).`]
      : [];
  };
  const units = ['server-unit', 'harness-unit'];
  const steps = [
    'Stop new ingress and let admitted work settle (manual).',
    `${self} stop${planFlags(options, [...units, 'releases'])}`,
    `${self} backup --to <new empty directory>${planFlags(options, [...units, 'releases', 'mysqldump', 'skip-database', 'runtime-state'])}`,
    `${self} install --backup <that directory>${planFlags(options, [...units, 'releases'])}`,
    ...manual('qwen-code'),
    ...manual('harness-env'),
    ...manual('unit-files'),
    `${self} start${planFlags(options, [...units, 'server-url'])}`,
    `${self} verify --tenant <tenant> [--actor <id>] [--turn]${planFlags(options, [...units, 'server-url'])}, then reopen ingress (manual).`,
  ];
  system.out('');
  if (failed(rows)) {
    system.out('stop refuses until the FAIL rows pass. Then the plan is:');
  } else if (failed(backup)) {
    system.out(
      'backup refuses until the FAIL rows pass; pass them before stop. Then the plan is:',
    );
  } else {
    system.out('Plan:');
  }
  steps.forEach((step, index) => system.out(`  ${index + 1}. ${step}`));
  return failed(rows) || failed(backup) ? 1 : 0;
}

// 【補足】stop フェーズ。手順:
// 1. （未インストールなら）互換性チェックを再実行し、FAIL があれば何も止めずに中止。
// 2. サーバー unit を停止。KillMode=process の unit では Runtime ワーカーが cgroup に
//    残るので、systemctl kill --kill-whom=all で SIGTERM を送る。
// 3. タイムアウトまで 500ms 間隔でポーリングし、ワーカーが消えるのを待つ。
// 4. Harness unit を停止。
// サーバーより先に Harness を止めないのは、【推測】ワーカーの終了処理が Harness に
// 依存している可能性があるため。
async function phaseStop(system, deployment, options) {
  refuseUnless(deployment);
  // Once this release is installed, stop is how a failed start is undone,
  // and the comparison it guards has already been made.
  // このリリースがインストール済みなら、stop は失敗した start を元に戻す手段であり、
  // ここで守るべき比較（互換性チェック）は既に済んでいる。
  if (deployment.installed?.version !== deployment.manifest.version) {
    const rows = await compatibilityRows(system, deployment);
    if (failed(rows)) {
      printRows(system, 'Managed Agent upgrade stop refused', rows);
      return 1;
    }
  }
  const { server, harness } = deployment;
  system.out(`Stopping ${server.name}`);
  runChecked(system, 'systemctl', ['stop', server.name]);
  // KillMode=process leaves the Runtime workers in the stopped unit's cgroup.
  // KillMode=process だと、停止した unit の cgroup に Runtime ワーカーが残る
  // （systemd がメインプロセスにしかシグナルを送らないため）。
  let stopped = await showUnit(system, server.name);
  if ((await processesOf(system, stopped)).length > 0) {
    system.out(`Stopping the Runtime workers of ${server.name}`);
    runChecked(system, 'systemctl', [
      'kill',
      '--kill-whom=all',
      '-s',
      'TERM',
      server.name,
    ]);
  }
  const deadline = system.now() + options.timeout * 1000;
  let remaining = await processesOf(system, stopped);
  while (remaining.length > 0 && system.now() < deadline) {
    await system.sleep(500);
    stopped = await showUnit(system, server.name);
    remaining = await processesOf(system, stopped);
  }
  if (remaining.length > 0) {
    throw new Refusal(
      `Runtime workers still run after ${options.timeout}s (PID ${remaining.join(', ')}); stop them with systemctl kill --kill-whom=all -s KILL ${server.name} and run stop again.`,
    );
  }
  system.out(`Stopping ${harness.name}`);
  runChecked(system, 'systemctl', ['stop', harness.name]);
  system.out(
    `Stopped ${server.name}, its Runtime workers and ${harness.name}.`,
  );
  if (stopped.activeState === 'failed') {
    // A JVM stopped by SIGTERM exits 143, which a unit installed before
    // SuccessExitStatus=143 counts as a failed exit code. A stop that ends
    // a start command instead fails with the signal, whatever the status.
    // SIGTERM で止めた JVM は終了コード 143（128+15）で終わり、
    // SuccessExitStatus=143 を持たない古い unit ではこれが失敗扱いになる。
    // 起動コマンドの最中に止めた場合は、終了コードに関係なくシグナルによる失敗になる。
    // 【補足】どちらの場合も実害はないので、エラーにせず説明メッセージだけ出す。
    system.out(
      stopped.result === 'exit-code' && stopped.execMainStatus === '143'
        ? `${server.name} shows as failed: its unit counts the exit status 143 of a stopped JVM as a failure. This release's unit template adds SuccessExitStatus=143; carry it over before start, then systemctl reset-failed ${server.name} clears the state.`
        : `${server.name} shows as failed (${stopped.result || 'no result'}, status ${stopped.execMainStatus || 'unknown'}); see journalctl -u ${server.name}. start runs it again.`,
    );
  }
  return 0;
}

// 【補足】mysqldump で DB を <directory>/database.sql にダンプする。手順:
// 1. 一時ディレクトリに接続情報（ユーザー・パスワード・ホスト・ポート）を書いた
//    オプションファイルを 0600・新規作成専用（flag 'wx'）で作る。
// 2. 出力ファイル database.sql を新規作成専用で開き、そのファイル記述子を
//    mysqldump の stdout に直接つなぐ（stdio 指定）。
// 3. 一貫性のあるダンプ（--single-transaction）を取る。
// 4. finally で必ず一時ディレクトリ（パスワード入り）を削除する。
async function dumpDatabase(system, deployment, options, directory) {
  const environment = deployment.serverEnvironment;
  const database = parseMysqlJdbcUrl(environment.get('SPRING_DATASOURCE_URL'));
  // Outside the backup, which the operator copies elsewhere: a killed dump
  // must not leave the password in it.
  // 資格情報ファイルはバックアップ先の外に置く。バックアップはオペレーターが
  // 別の場所へコピーするので、ダンプが強制終了されてもパスワードがそこに残ってはいけない。
  const scratch = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-agent-upgrade-'),
  );
  const credentials = path.join(scratch, 'mysqldump.cnf');
  let handle;
  removeOnSignal.add(scratch);
  try {
    await writeFile(
      credentials,
      [
        '[client]',
        `user=${optionFileValue(environment.get('SPRING_DATASOURCE_USERNAME') ?? '')}`,
        `password=${optionFileValue(environment.get('SPRING_DATASOURCE_PASSWORD') ?? '')}`,
        `host=${optionFileValue(database.host)}`,
        `port=${database.port}`,
        '',
      ].join('\n'),
      { mode: 0o600, flag: 'wx' },
    );
    handle = await open(path.join(directory, 'database.sql'), 'wx', 0o600);
    const version = system.run(options.mysqldump, ['--version']);
    system.out(
      `Dumping ${database.database} from ${database.host}:${database.port}`,
    );
    runChecked(
      system,
      options.mysqldump,
      [
        // mysqldump reads this option only in the first position. Only this
        // file: one read after it, such as root's ~/.my.cnf, would otherwise
        // replace the service's account, password or host.
        // mysqldump はこのオプションを先頭位置でしか読まない。また読むのはこのファイル
        // だけにする。そうしないと後から読まれるファイル（root の ~/.my.cnf など）が
        // サービスのアカウント・パスワード・ホストを上書きしてしまう。
        `--defaults-file=${credentials}`,
        '--protocol=TCP',
        '--single-transaction',
        '--routines',
        '--triggers',
        '--hex-blob',
        '--no-tablespaces',
        // MariaDB's mysqldump has no such option; MySQL's otherwise writes a
        // GTID_PURGED that a restore into the same server refuses.
        // MariaDB の mysqldump にはこのオプションがない。MySQL のものは指定しないと
        // GTID_PURGED を書き出し、同じサーバーへの復元時に拒否されてしまう。
        ...(/MariaDB/i.test(String(version.stdout ?? ''))
          ? []
          : ['--set-gtid-purged=OFF']),
        '--databases',
        database.database,
      ],
      {
        stdio: ['ignore', handle.fd, 'pipe'],
        // MySQL reads ~/.mylogin.cnf even then, from this variable's path.
        // それでも MySQL は ~/.mylogin.cnf を読むが、その場所はこの変数で決まる。
        // 【補足】存在しないパスを指定して、root のログインパス設定を読ませないようにする。
        env: {
          ...process.env,
          MYSQL_TEST_LOGIN_FILE: path.join(scratch, 'no-login-path'),
        },
      },
    );
  } finally {
    await handle?.close();
    await rm(scratch, { recursive: true, force: true });
    removeOnSignal.delete(scratch);
  }
  return 'database.sql';
}

/** What a dump is of, without credentials; a backup holds for that database only. */
// ダンプがどの DB のものかを資格情報抜きで表す。バックアップはその DB に対してのみ有効。
// 【補足】backup.json に記録し、後でバックアップと現在の DB 接続先が一致するかの照合に使う。
// 単一ホスト形式でない URL は、内容を出さないよう SHA-256 ハッシュで記録する。
function datasourceIdentity(environment) {
  const url = environment.get('SPRING_DATASOURCE_URL') ?? '';
  return (
    parseMysqlJdbcUrl(url) ?? {
      urlSha256: createHash('sha256').update(url).digest('hex'),
    }
  );
}

// Where install leaves the installed release.
// install 後に、現在インストール済みのリリースが置かれる場所。
// 【補足】current がリンクならそのリンク先のまま、実ディレクトリなら
// releases/<旧バージョン> へ移される（ロールバック先になる）。
function previousRelease(deployment) {
  return deployment.currentIsLink
    ? deployment.currentTarget
    : path.join(deployment.releases, deployment.installed.version);
}

/** Paths below a release root, relative to it, or undefined. */
// file がリリースのルート配下にあれば、ルートからの相対パスを返す。なければ undefined。
// 【補足】設定ファイルがリリース内（install で置き換わる場所）にあるかを判定するのに使う。
function releasePath(deployment, file) {
  for (const root of [deployment.current, deployment.currentTarget]) {
    const relative = path.relative(root, file);
    if (
      relative &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      return relative;
    }
  }
  return undefined;
}

// 【補足】backup フェーズ。サービス停止後に、ロールバックに必要なものを --to の
// 新しい空ディレクトリ（0700）へ保存する:
// - database.sql（mysqldump、--skip-database なら省略）
// - runtime-state.tar（Runtime 状態ディレクトリ）
// - configuration.tar / release-config.tar（unit・環境変数ファイル・設定ファイル）
// - backup.json（何をどこから保存したかのメタデータ。install が検証に使う）
// 途中で失敗・シグナル中断したら、書きかけのファイルを削除する。
async function phaseBackup(system, deployment, options) {
  refuseUnless(deployment);
  // It would record this release as the one to roll back to, and the
  // database as start may have migrated it.
  // （インストール済みだと）このリリースをロールバック先として記録し、しかも DB は
  // start がマイグレーション済みかもしれない状態で保存してしまう。だから拒否する。
  if (deployment.installed?.version === deployment.manifest.version) {
    throw new Refusal(
      `${deployment.manifest.version} is already installed at ${deployment.current}; roll back with the backup install was given.`,
    );
  }
  await requireStopped(system, deployment, 'backup');
  if (!options.to) {
    throw new Refusal('backup needs --to <new empty directory>.');
  }
  const preconditions = await backupRows(system, deployment, options);
  for (const each of preconditions) {
    if (each.status === 'FAIL') {
      throw new Refusal(`${each.detail}; ${each.fix}.`);
    }
  }
  const [, stateRow] = preconditions;
  const state = stateRow.directory;
  const directory = path.resolve(options.to);
  const created = !(await exists(directory));
  if (!created && (await readdir(directory)).length > 0) {
    throw new Refusal(`${directory} is not empty; choose a new directory.`);
  }
  // Its owner could read the archives while they are written and replace
  // them before the rollback extracts them as root.
  // （他人が所有するディレクトリだと）その所有者が書き込み中のアーカイブを読んだり、
  // ロールバックで root が展開する前に差し替えたりできてしまう。
  const owner = !created && (await stat(directory)).uid;
  if (!created && owner !== system.euid()) {
    throw new Refusal(
      `${directory} belongs to uid ${owner}, not to this account; choose a new directory.`,
    );
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  // What the catch below removes, should a signal end the backup instead.
  // 下の catch が削除するもの。シグナルで backup が終了した場合はシグナルハンドラーが削除する。
  // 【補足】新規作成したディレクトリならディレクトリごと、既存の空ディレクトリなら
  // 作る予定のファイルだけを対象にする（既存ディレクトリ自体は消さない）。
  const pending = created
    ? [directory]
    : [
        'database.sql',
        'runtime-state.tar',
        'configuration.tar',
        'release-config.tar',
        BACKUP_FILE,
      ].map((name) => path.join(directory, name));
  for (const each of pending) {
    removeOnSignal.add(each);
  }
  const files = [];
  const previous = previousRelease(deployment);
  try {
    if (options.skipDatabase) {
      system.out('Skipping the database, as --skip-database asks.');
    } else {
      files.push('database.sql');
      await dumpDatabase(system, deployment, options, directory);
    }

    if (stateRow.status === 'PASS') {
      system.out(`Archiving ${state}`);
      files.push('runtime-state.tar');
      runChecked(system, 'tar', [
        '--create',
        '--numeric-owner',
        '--file',
        path.join(directory, 'runtime-state.tar'),
        '--directory',
        state,
        '.',
      ]);
    }

    // 【補足】アーカイブ対象の設定パス: 両 unit の unit ファイル・drop-in・
    // 環境変数ファイル、Spring 設定ファイル、Harness 資格情報ファイル、
    // インストール済みリリースの config/。Set で重複を除く。
    const configuration = new Set([
      ...[deployment.server, deployment.harness].flatMap((unit) => [
        ...unit.unitFiles,
        ...unit.environmentFiles.map((entry) => entry.path),
      ]),
      ...serverConfigurationFiles(deployment).files,
      ...(deployment.credentialsFile ? [deployment.credentialsFile] : []),
      path.join(deployment.currentTarget, 'config'),
    ]);
    // Files under the release go in by their path within it: after install
    // the distribution path is a link to the new release, and the old one is
    // at `previous`.
    // リリース配下のファイルは、リリース内の相対パスでアーカイブする。install 後は
    // 配布物パスが新リリースへのリンクになり、旧リリースは `previous` に移るため
    // （絶対パスのままだと復元時に新リリース側へ展開されてしまう）。
    // 【補足】リリース外のものは configuration.tar（ルート / 基準）、リリース内のものは
    // release-config.tar（旧リリース基準）に分けて保存する。
    const outside = [];
    const inside = [];
    for (const file of configuration) {
      if (!(await exists(file))) {
        continue;
      }
      // tar stores a link as a link, so what it names goes in as well: the
      // rollback then restores the content, not only the link.
      // tar はシンボリックリンクをリンクとして保存するので、リンク先も一緒に入れる。
      // そうすればロールバック時にリンクだけでなく中身も復元される。
      const paths = [path.resolve(file)];
      if ((await lstat(file)).isSymbolicLink()) {
        paths.push(await realpath(file));
      }
      for (const resolved of paths) {
        const relative = releasePath(deployment, resolved);
        if (relative === undefined) {
          outside.push(resolved.slice(1));
        } else {
          inside.push(relative);
        }
      }
    }
    // 【補足】既に親ディレクトリ（例: config）がアーカイブ対象なら、その配下のファイル
    // （config/application.yml）は重複になるので除外する。
    const covered = (relative) =>
      inside.some(
        (other) =>
          other !== relative && relative.startsWith(`${other}${path.sep}`),
      );
    const release = [...new Set(inside)].filter((each) => !covered(each));
    const absolute = [...new Set(outside)];
    system.out(
      `Archiving ${absolute.length + release.length} configuration path(s)`,
    );
    for (const [name, root, members] of [
      ['configuration.tar', '/', absolute],
      ['release-config.tar', deployment.currentTarget, release],
    ]) {
      if (members.length === 0) {
        continue;
      }
      files.push(name);
      runChecked(system, 'tar', [
        '--create',
        '--numeric-owner',
        '--file',
        path.join(directory, name),
        '--directory',
        root,
        ...members,
      ]);
    }

    // 【補足】backup.json の内容。install の staleBackup() がこれを読み、
    // 「バックアップ後にサーバーが起動していないか（bootId と systemd の
    // Active/InactiveEnter タイムスタンプ）」「同じ DB か」「アーカイブが改変されて
    // いないか（size と sha256）」などを照合する。
    const record = {
      schemaVersion: 1,
      createdAt: new Date(system.now()).toISOString(),
      bootId: await system.bootId(),
      distribution: deployment.current,
      from: {
        version: deployment.installed.version,
        release: previous,
      },
      to: { version: deployment.manifest.version },
      server: {
        unit: deployment.server.name,
        activeEnter: deployment.server.activeEnter,
        inactiveEnter: deployment.server.inactiveEnter,
      },
      harness: { unit: deployment.harness.name },
      datasource: datasourceIdentity(deployment.serverEnvironment),
      database: options.skipDatabase ? 'skipped' : 'database.sql',
      runtimeState: state ?? null,
      files: [],
    };
    for (const name of files) {
      const file = path.join(directory, name);
      await chmod(file, 0o600);
      record.files.push({
        name,
        size: (await stat(file)).size,
        sha256: await sha256(file),
      });
    }
    // Written last, so a backup that stopped halfway never looks complete.
    // 最後に書くので、途中で止まったバックアップが完了済みに見えることはない。
    await writeFile(
      path.join(directory, BACKUP_FILE),
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: 0o600, flag: 'wx' },
    );
  } catch (error) {
    for (const name of files) {
      await rm(path.join(directory, name), { force: true });
    }
    if (created) {
      await rmdir(directory).catch(() => {});
    }
    throw error;
  } finally {
    for (const each of pending) {
      removeOnSignal.delete(each);
    }
  }
  system.out(`Backed up ${files.join(', ')} to ${directory}.`);
  if (stateRow.status !== 'PASS') {
    system.out(`No Runtime state archived: ${stateRow.detail}.`);
  }
  system.out(
    deployment.currentIsLink
      ? `The previous release stays at ${previous}.`
      : `install moves the previous release to ${previous}.`,
  );
  return 0;
}

/** Why a backup cannot stand for the deployment as it is now, or undefined. */
// バックアップが現在のデプロイのバックアップとして通用しない理由。通用するなら undefined。
// 【補足】install の直前に呼ばれ、「古い・別物のバックアップ」で先へ進むのを防ぐ。
// バックアップ後に start されていれば DB が変わっている可能性があるので無効とする。
export async function staleBackup(system, deployment, directory) {
  let record;
  try {
    record = await readJson(path.join(directory, BACKUP_FILE));
  } catch {
    return `${directory} holds no completed backup`;
  }
  const installed = deployment.installed?.version;
  if (record.from?.version !== installed) {
    return `the backup is of ${record.from?.version}, but ${installed} is installed`;
  }
  if (record.to?.version !== deployment.manifest.version) {
    return `the backup was taken for ${record.to?.version}, not ${deployment.manifest.version}`;
  }
  // The rollback restores the old release's files to where install put it.
  // ロールバックは、install が旧リリースを置いた場所へそのファイルを復元する。
  if (record.from?.release !== previousRelease(deployment)) {
    return `the backup expects the previous release at ${record.from?.release}, not ${previousRelease(deployment)}; pass the --releases backup had`;
  }
  // A start since the backup could have written to the database.
  // バックアップ後に起動していれば、DB に書き込みがあった可能性がある。
  // 【補足】OS 再起動（bootId 変化）か unit の起動・停止時刻の変化で検出する。
  if (
    record.bootId !== (await system.bootId()) ||
    record.server?.unit !== deployment.server.name ||
    record.server?.activeEnter !== deployment.server.activeEnter ||
    record.server?.inactiveEnter !== deployment.server.inactiveEnter
  ) {
    return `${deployment.server.name} has started since the backup`;
  }
  // start migrates the database the unit names, which the dump must be of.
  // start は unit が指す DB をマイグレーションするので、ダンプはその DB のものでなければならない。
  if (
    JSON.stringify(record.datasource) !==
    JSON.stringify(datasourceIdentity(deployment.serverEnvironment))
  ) {
    return `SPRING_DATASOURCE_URL names another database than the backup's`;
  }
  for (const file of record.files ?? []) {
    const location = path.join(directory, file.name);
    if (
      !(await isFile(location)) ||
      (await stat(location)).size !== file.size ||
      (await sha256(location)) !== file.sha256
    ) {
      return `${file.name} in the backup changed`;
    }
  }
  return undefined;
}

// 【補足】install フェーズ。手順:
// 1. 前提確認（未インストール・停止済み・有効なバックアップ・互換性 FAIL なし）。
// 2. 中断された install の残骸を削除。
// 3. 新配布物を releases/<version> へコピー（一時名 .partial-xxx にコピー →
//    SHA256SUMS 検証 → 読み取り権付与 → rename）。既にあれば同一ビルドか確認して再利用。
// 4. オペレーターの config ファイルを新リリースへコピー。
// 5. 配布物パス（current）を新リリースへのシンボリックリンクに切り替える
//    （実ディレクトリだった場合は releases/<旧バージョン> へ移してから）。
async function phaseInstall(system, deployment, options) {
  refuseUnless(deployment);
  // The rename that installs the release is its last step: a second run
  // finds it done, and start comes next, not another backup.
  // リリースをインストールする rename は最後の手順なので、2 回目の実行では完了済みと
  // 判定される。次に行うべきは start であり、もう一度 backup することではない。
  if (deployment.installed?.version === deployment.manifest.version) {
    throw new Refusal(
      `${deployment.manifest.version} is already installed at ${deployment.current}; run start or verify for this release.`,
    );
  }
  await requireStopped(system, deployment, 'install');
  if (!options.backup) {
    throw new Refusal('install needs --backup <directory backup wrote>.');
  }
  const stale = await staleBackup(
    system,
    deployment,
    path.resolve(options.backup),
  );
  if (stale) {
    throw new Refusal(`${stale}; run backup again.`);
  }
  const rows = await compatibilityRows(system, deployment);
  if (failed(rows)) {
    printRows(system, 'Managed Agent upgrade install refused', rows);
    return 1;
  }
  const { version } = deployment.manifest;
  const target = path.join(deployment.releases, version);
  // After the gate above: with the distribution path missing, inspect has
  // refused, so the one link that finishes the install is never removed here.
  // 上のゲートの後なので、配布物パスが無い状態なら inspect が既に拒否している。
  // そのため install を完了させるための唯一のリンクがここで消されることはない。
  for (const leftover of await interruptedInstallLeftovers(deployment)) {
    await rm(leftover, { recursive: true, force: true });
    system.out(`Removed ${leftover}, which an interrupted install left`);
  }
  await mkdir(deployment.releases, { recursive: true, mode: 0o755 });

  if (await exists(target)) {
    // An earlier install of this release, or the archive extracted there:
    // the same SHA256SUMS, and files that still match it, make it this build.
    // 以前のこのリリースの install か、そこへ展開されたアーカイブ。SHA256SUMS が同じで、
    // ファイルもそれに一致していれば、このビルドと同一とみなす。
    const sums = await verifyChecksums(target).catch(() => ({
      listed: [],
      failed: ['SHA256SUMS'],
    }));
    if ((await realpath(target)) !== deployment.distribution) {
      const [ours, theirs] = await Promise.all(
        [deployment.distribution, target].map((root) =>
          readFile(path.join(root, 'SHA256SUMS'), 'utf8').catch(
            () => undefined,
          ),
        ),
      );
      if (theirs === undefined || theirs !== ours || sums.failed.length > 0) {
        throw new Refusal(
          `${target} exists but is not this release; remove it and run install again.`,
        );
      }
    }
    // An archive extracted there keeps the extraction's modes, which a copy
    // made here would not.
    // そこに展開されたアーカイブは展開時のモードのままなので（ここでコピーした場合と
    // 違って）読み取り権を付け直す。
    await grantRead(target, sums.listed);
    system.out(`Using ${target}`);
  } else {
    const partial = path.join(
      deployment.releases,
      `.${version}.partial-${randomBytes(4).toString('hex')}`,
    );
    system.out(`Copying ${deployment.distribution} to ${target}`);
    removeOnSignal.add(partial);
    try {
      await cp(deployment.distribution, partial, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
      const sums = await verifyChecksums(partial);
      if (sums.failed.length > 0) {
        throw new Refusal(
          `The copy at ${partial} does not match SHA256SUMS (${sums.failed.join(', ')}).`,
        );
      }
      await grantRead(partial, sums.listed);
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { recursive: true, force: true });
      throw error;
    } finally {
      removeOnSignal.delete(partial);
    }
  }

  // 【補足】オペレーターの設定ファイルを新リリースの config/ へ引き継ぐ。
  // 既に同名ファイルがあり中身が違えば、どちらが正しいか判断できないので拒否する。
  const config = await operatorConfigFiles(deployment.currentTarget);
  for (const name of config.files) {
    const source = path.join(deployment.currentTarget, 'config', name);
    const destination = path.join(target, 'config', name);
    if (await exists(destination)) {
      if ((await sha256(source)) !== (await sha256(destination))) {
        throw new Refusal(
          `${destination} differs from ${source}; reconcile them and run install again.`,
        );
      }
      continue;
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await copyPreserving(source, destination);
    system.out(`Copied config/${name}`);
  }

  const previous = previousRelease(deployment);
  if (!deployment.currentIsLink && (await exists(previous))) {
    throw new Refusal(
      `${previous} exists, so ${deployment.current} cannot move there.`,
    );
  }
  // The link exists before anything moves; rename() over the old link
  // swaps it in one step, and a directory leaves only between two renames.
  // A crash between them leaves the link behind, which inspect reports.
  // 何かを動かす前にリンクを作っておく。古いリンクの上への rename() は 1 ステップで
  // 入れ替わり、ディレクトリの場合だけ 2 回の rename の間に配布物パスが消える。
  // その間にクラッシュするとリンクが残り、inspect がそれを報告する。
  // 【補足】rename の 2 段階:
  // (a) 実ディレクトリ current → previous へ移動（リンクの場合は不要）
  // (b) 一時リンク → current へ rename（リンクの差し替えはアトミック）
  // (b) が失敗したら (a) を戻す。戻すのにも失敗したら、手動復旧のコマンドを示して
  // 一時リンクを残す（stranded）。
  const link = `${deployment.current}.upgrade-${randomBytes(4).toString('hex')}`;
  await symlink(target, link);
  let stranded = false;
  try {
    if (!deployment.currentIsLink) {
      system.out(`Moving ${deployment.current} to ${previous}`);
      await rename(deployment.current, previous);
    }
    try {
      await rename(link, deployment.current);
    } catch (error) {
      if (!deployment.currentIsLink) {
        try {
          await rename(previous, deployment.current);
        } catch (undo) {
          // The link is then all that says where the release went.
          // その場合、リリースの行き先を示すのはこのリンクだけなので削除しない。
          stranded = true;
          throw new Refusal(
            `${link} did not replace ${deployment.current} (${error.message}), and ${previous} did not move back (${undo.message}); finish the install with mv -T ${link} ${deployment.current}, or undo it with mv -T ${previous} ${deployment.current}.`,
          );
        }
      }
      throw error;
    }
  } finally {
    if (!stranded) {
      await rm(link, { force: true });
    }
  }
  system.out(`${deployment.current} -> ${await readlink(deployment.current)}`);
  system.out(`The previous release stays at ${previous}.`);
  const wanted = deployment.manifest.compatibility?.qwenCodeVersion;
  system.out(
    `Install Qwen Code ${wanted} for the Harness now if check's qwen-code row asked for it, then run start.`,
  );
  return 0;
}

// A directory for the files one command hands to systemd, removed after it.
// 1 つのコマンドが systemd に渡すファイル用の一時ディレクトリ。コマンド後に削除する。
// 【補足】task(scratch) を実行し、成功・失敗に関わらず finally で片付ける
// （Java の try-with-resources に近い使い方）。
async function withScratch(task) {
  const scratch = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-agent-upgrade-'),
  );
  removeOnSignal.add(scratch);
  try {
    // The service account opens a file in it by name; it lists nothing.
    // サービスアカウントはこの中のファイルを名前で開くだけで、一覧は取得しない
    // （0711 = 他者は通過のみ可、一覧不可）。
    await chmod(scratch, 0o711);
    return await task(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
    removeOnSignal.delete(scratch);
  }
}

/**
 * systemd-run options that run a command the way the server unit runs its
 * own: as its account, in its working directory, with its environment.
 * Environment= assignments travel in a file, since every local user can read
 * a command line. `launcher` adds what the launcher exports before Java runs.
 *
 * 日本語
 * サーバー unit 自身と同じ条件（同じアカウント・作業ディレクトリ・環境変数）で
 * コマンドを実行するための systemd-run オプション。Environment= の代入は
 * ファイル経由で渡す。コマンドラインはローカルの全ユーザーが読めるため。
 * `launcher` は、ランチャーが Java 起動前に export する変数を追加する。
 * 【補足】root のまま java を動かすと、権限やファイル所有者、環境変数がサービスと
 * 異なり、結果が実運用とずれる。systemd-run --uid=... --pipe --wait で一時的な
 * unit として実行することで、本番と同じ条件を再現する。
 */
async function asServerUnit(deployment, scratch, launcher = new Map()) {
  const { server } = deployment;
  const args = ['--wait', '--pipe', '--collect', '--quiet'];
  if (server.user) {
    args.push(`--uid=${server.user}`);
  }
  if (server.workingDirectory) {
    args.push(`--working-directory=${server.workingDirectory}`);
  }
  const write = async (name, entries) => {
    const file = path.join(scratch, name);
    await writeFile(file, formatEnvironmentFile(entries), { mode: 0o600 });
    return file;
  };
  // systemd applies Environment= first, then each EnvironmentFile= in turn.
  // systemd はまず Environment= を適用し、次に各 EnvironmentFile= を順に適用する。
  // 【補足】同じ優先順位を再現するため、unit.env → 元の環境変数ファイル群 →
  // launcher.env の順に EnvironmentFile として並べる（先頭の '-' は任意ファイルの印）。
  const files = [];
  if ([...server.assignments].length > 0) {
    files.push(await write('unit.env', server.assignments));
  }
  files.push(
    ...server.environmentFiles.map(
      (entry) => `${entry.optional ? '-' : ''}${entry.path}`,
    ),
  );
  if (launcher.size > 0) {
    files.push(await write('launcher.env', launcher));
  }
  return [
    ...args,
    ...files.map((file) => `--property=EnvironmentFile=${file}`),
  ];
}

/** Runs the installed launcher's preflight as the service account, with the unit's environment. */
// インストール済みランチャーの事前チェック（preflight、`--check`）を、サービスアカウントと
// unit の環境変数で実行する。成功なら true。
// 【補足】start（起動前）と verify（`--online` 付き）から呼ばれる。出力は端末にそのまま流す。
async function preflight(system, deployment, extra) {
  return withScratch(async (scratch) => {
    const result = system.run(
      'systemd-run',
      [
        ...(await asServerUnit(deployment, scratch)),
        path.join(deployment.current, SERVER_LAUNCHER),
        '--check',
        ...extra,
      ],
      { stdio: 'inherit' },
    );
    return !result.error && result.status === 0;
  });
}

/**
 * The settings the server's configuration resolves to, read once per phase:
 * this release's jar prepares Spring's environment the way the server does,
 * run as the server unit runs it and with the launcher's default, so imports,
 * profiles, every configuration file and relaxed names count as they do
 * there. On a failure, `error` says why.
 *
 * 日本語
 * サーバーの設定が最終的に解決される値（フェーズごとに 1 回だけ読む）。この
 * リリースの jar が、サーバーと同じ方法で Spring の Environment を準備する。
 * サーバー unit と同じ条件・ランチャーの既定値で実行するので、import・プロファイル・
 * すべての設定ファイル・緩い名前解決（relaxed binding）がサーバー本番と同じように効く。
 * 失敗時は `error` に理由が入る。
 * 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。これで
 * deployment.resolved にキャッシュし、java の起動を 1 フェーズ 1 回に抑える。
 */
async function resolvedConfiguration(system, deployment) {
  deployment.resolved ??= await resolveConfiguration(system, deployment);
  return deployment.resolved;
}

// 【補足】resolvedConfiguration の実処理。手順:
// 1. ExecStart の引数が判別できなければ諦める（サーバーと同じ引数を渡せないため）。
// 2. サーバー unit の PATH から java を探す。
// 3. ランチャーと同じく、SPRING_CONFIG_ADDITIONAL_LOCATION 未設定なら
//    config/application.yml を指定する。
// 4. インストール済みならその jar、未インストールなら新配布物の jar を一時ディレクトリへ
//    コピー（サービスアカウントが読めるように 0644）して使う。
// 5. systemd-run でサービスアカウントとして Spring Boot の PropertiesLauncher を起動し、
//    -Dloader.main で ResolvedConfiguration をメインクラスに差し替える。
// 6. 出力から RESOLVED_PREFIX の行を探して JSON としてパースする。
async function resolveConfiguration(system, deployment) {
  const { server } = deployment;
  const args = execStartArguments(server.execStart);
  if (!args) {
    return {
      error: `${server.name} passes arguments to ${SERVER_LAUNCHER}, which systemctl does not print exactly`,
    };
  }
  const java = which('java', deployment.serverEnvironment.get('PATH'));
  if (!java) {
    return { error: "no java on the control plane's PATH" };
  }
  // The launcher names config/application.yml unless the variable is set
  // and not empty.
  // ランチャーは、この変数が設定済みかつ空でない場合を除き config/application.yml を指定する。
  const launcher = new Map();
  const config = path.join(deployment.current, 'config/application.yml');
  if (
    !deployment.serverEnvironment.get('SPRING_CONFIG_ADDITIONAL_LOCATION') &&
    (await isFile(config))
  ) {
    launcher.set('SPRING_CONFIG_ADDITIONAL_LOCATION', `file:${config}`);
  }
  return withScratch(async (scratch) => {
    let jar;
    if (deployment.installed?.version === deployment.manifest.version) {
      jar = controlPlaneJar(deployment.currentTarget, deployment.installed);
    } else {
      // A copy the service account can read wherever the archive was extracted.
      // アーカイブがどこに展開されていても、サービスアカウントが読めるコピーを作る。
      jar = path.join(scratch, 'server.jar');
      await copyFile(
        controlPlaneJar(system.distribution, deployment.manifest),
        jar,
      );
      await chmod(jar, 0o644);
    }
    const result = system.run('systemd-run', [
      ...(await asServerUnit(deployment, scratch, launcher)),
      java,
      `-Dloader.main=${RESOLVER_MAIN}`,
      '-cp',
      jar,
      'org.springframework.boot.loader.launch.PropertiesLauncher',
      ...args,
    ]);
    const line = String(result.stdout ?? '')
      .split('\n')
      .find((each) => each.startsWith(RESOLVED_PREFIX));
    if (result.error || result.status !== 0 || !line) {
      const stderr = String(result.stderr ?? '')
        .trim()
        .split('\n');
      return {
        error:
          result.error?.message ??
          (stderr.find((each) => each.startsWith('cannot resolve')) ||
            stderr[0] ||
            `exit ${result.status}`),
      };
    }
    try {
      return JSON.parse(line.slice(RESOLVED_PREFIX.length));
    } catch {
      return { error: `unreadable output: ${line}` };
    }
  });
}

/**
 * Where start and verify reach the control plane, its health endpoint and the
 * Harness: the listeners the server's configuration resolves to, with the
 * control plane at --server-url when that is given. When the configuration
 * does not resolve, the URLs server.env names, and a line that says so. A
 * listener without a fixed port, or at a URL fetch refuses, is refused before
 * anything runs. verify, which does not reach the Harness, passes
 * `reachesHarness: false`, and then leaves the configuration alone when
 * --server-url names the control plane.
 *
 * 日本語
 * start と verify がコントロールプレーン・その health エンドポイント・Harness に
 * 接続する先。サーバーの設定が解決する待ち受け先（listener）を使い、--server-url が
 * 指定されていればコントロールプレーンはそちらを使う。設定が解決できないときは
 * server.env が指す URL を使い、その旨を 1 行表示する。固定ポートを持たない
 * 待ち受け先や、fetch が拒否する URL は、何かを実行する前に拒否する。Harness に
 * 接続しない verify は `reachesHarness: false` を渡し、--server-url で
 * コントロールプレーンが指定されていれば設定の解決自体を行わない。
 * 【補足】戻り値 { server, health, harness, harnessOrigin } は phaseStart / phaseVerify
 * で使う。readsApi=true（verify --tenant）のときだけ API の URL も検査対象になる。
 */
async function listeners(
  system,
  deployment,
  options,
  { reachesHarness = true, readsApi = false } = {},
) {
  let urls = {};
  const named = options.serverUrl !== undefined;
  if (reachesHarness || !named) {
    const resolved = await resolvedConfiguration(system, deployment);
    if (resolved.error) {
      const environment = deployment.serverEnvironment;
      const server = serverBaseUrl(environment);
      urls = {
        server,
        health: `${server}/actuator/health`,
        harness:
          environment.get('QWEN_MANAGED_AGENT_HARNESS_BASE_URL') ??
          'http://127.0.0.1:4170',
      };
      system.out(
        `Cannot resolve the server's listeners: ${resolved.error}; ${named ? 'using the Harness URL server.env names' : 'using the URLs server.env names, or pass --server-url'}.`,
      );
    } else {
      urls = {
        server: resolved.serverUrl,
        health: resolved.healthUrl,
        harness: resolved.harnessBaseUrl,
        // 'false' when the server would refuse the Harness URL, 'skip' when
        // it does not read it.
        // サーバーが Harness URL を拒否するなら 'false'、そもそも読まないなら 'skip'。
        harnessOrigin: resolved.harnessOrigin,
      };
    }
  }
  if (named) {
    refuseServerUrl(options.serverUrl);
    urls.server = options.serverUrl;
    urls.health = `${options.serverUrl}/actuator/health`;
  }
  // A phase is refused only over a URL it dials: both probe the health
  // endpoint, and only verify --tenant reads the API.
  // フェーズを拒否するのは、実際に接続する URL に問題があるときだけ。start も verify も
  // health エンドポイントは確認し、API を読むのは verify --tenant だけ。
  const dialled = [
    ...(readsApi ? [['the control plane', urls.server]] : []),
    ['the health endpoint', urls.health],
  ];
  const serves = 'a URL that serves the API and /actuator/health';
  for (const [name, url] of dialled) {
    if (!url) {
      throw new Refusal(
        `The server's configuration gives ${name} no fixed port: 0 picks one at start, and a negative one opens none. Pass --server-url <${serves}>.`,
      );
    }
  }
  // fetch would fail on each probe until the timeout, so say why up front.
  // --server-url has been judged already.
  // そのままだと fetch はタイムアウトまで毎回失敗し続けるので、理由を先に伝える。
  // --server-url は既に判定済み。
  for (const [name, url] of dialled) {
    const refusal = fetchRefusal(url);
    if (refusal) {
      throw new Refusal(
        `The server's configuration puts ${name} at ${quoted(withoutCredentials(url))}, which ${refusal}. Bind it where fetch can reach it, or pass --server-url <${serves}>.`,
      );
    }
  }
  return urls;
}

/**
 * Refuses a --server-url no phase can dial as given, as check does for the
 * later phases it prints. Past fetchRefusal the URL parser reads no user
 * information, so a ? or # starts a query or a fragment, which would take in
 * the paths appended to the URL: http://proxy.test/?a probes
 * /?a/actuator/health, and fetch drops a fragment with the path after it.
 * An @ left after that can be the rest of a password that starts with
 * digits, as in https://svc:12/s3cret@cp.example.com, which the parser reads
 * as host svc and port 12: dialling it would reach the wrong host, and
 * naming it would print the password. Such an @ cannot be told from one a
 * path holds, which the operator writes as %40.
 *
 * 日本語
 * どのフェーズも指定どおりには接続できない --server-url を拒否する（check も、
 * 表示する後続フェーズのために同じ判定をする）。fetchRefusal を通過した URL は
 * パーサーがユーザー情報を読み取らないので、? や # はクエリやフラグメントの始まりと
 * なり、URL の後ろに付け足すパスまで飲み込んでしまう。例えば http://proxy.test/?a は
 * /?a/actuator/health を確認することになり、fetch はフラグメント以降をパスごと捨てる。
 * その後に残る @ は、数字で始まるパスワードの残りかもしれない。
 * https://svc:12/s3cret@cp.example.com はパーサーにホスト svc・ポート 12 と
 * 読まれるので、接続すれば別のホストへ行き、表示すればパスワードが出てしまう。
 * こうした @ はパス中の @ と区別できないため、パス中の @ は %40 と書いてもらう。
 */
function refuseServerUrl(serverUrl) {
  // The value itself first: https:, which --server-url "https://$HOST"
  // leaves with HOST unset, is no URL, though https:/actuator/health is one,
  // of host actuator.
  // まず値そのものを検査する。HOST 未設定で --server-url "https://$HOST" を
  // 展開すると https: になり、これは URL ではない。ところが
  // https:/actuator/health は（ホスト actuator の）URL として通ってしまう。
  const reason =
    fetchRefusal(serverUrl) ??
    fetchRefusal(`${serverUrl}/actuator/health`) ??
    (/[?#]/.test(serverUrl)
      ? 'carries a query or a fragment, where the /actuator/health and API paths appended to it would land'
      : serverUrl.includes('@')
        ? 'carries an @, as a user name or password would before its host; write an @ in a path as %40'
        : undefined);
  if (reason) {
    throw new Refusal(
      `--server-url ${quoted(withoutCredentials(serverUrl))} ${reason}.`,
    );
  }
}

/**
 * Whether a unit start started has exited since `started`, how it showed
 * right after the start: it failed, waits to be run again, which the shipped
 * units' Restart=on-failure does instead of failing, or was run again. The
 * restarts count from that start, so a counter it did not reset is no exit.
 *
 * 日本語
 * start が起動した unit が、起動直後の状態 `started` 以降に終了したかどうか。
 * 終了とは、失敗した（failed）、再実行待ち（auto-restart。同梱 unit の
 * Restart=on-failure は失敗扱いにせずこの状態になる）、または再実行された、のいずれか。
 * 再起動回数はその起動時点からの増分で見るので、リセットされていないカウンターの
 * 値そのものは終了とみなさない。
 */
function exitedSinceStart(unit, started) {
  return (
    unit.activeState === 'failed' ||
    unit.subState === 'auto-restart' ||
    unit.restarts > started.restarts
  );
}

// The probe's own answer, or undefined once the deadline passes.
// probe 自身の答え。期限を過ぎたら undefined。
// 【補足】汎用のポーリング関数。probe(残り時間) を 1 秒間隔で呼び、
// undefined 以外（true = 成功、false = 確定的な失敗）が返ればそれを返す。
// 「まだ分からない」を undefined、「もう待っても無駄」を false で表す三値の設計。
async function waitFor(system, deadline, probe) {
  for (;;) {
    const outcome = await probe(Math.max(deadline - system.now(), 1));
    if (outcome !== undefined) {
      return outcome;
    }
    if (system.now() >= deadline) {
      return undefined;
    }
    await system.sleep(1000);
  }
}

// One probe of a polling loop waits at most this long, so a listener that
// never answers cannot hold the loop past its --timeout; a request made once
// waits for the whole budget.
// ポーリングループ中の 1 回の確認は最大でこの時間だけ待つ。応答しない待ち受け先が
// ループを --timeout 以上引き止めないようにするため。1 回きりのリクエストは
// 持ち時間全体を待つ。
const PROBE_TIMEOUT_MS = 5000;

// Endpoint text stops at this many code points.
// エンドポイント由来のテキストは、このコードポイント数で打ち切る。
const PRINTABLE_LIMIT = 200;

// Endpoint-supplied text — a health body's status, a fetch error's message —
// is interpolated into single-line terminal reports. Neutralize control bytes
// so a queryable endpoint cannot drive the terminal that reports it: moving
// the cursor to repaint a FAIL verdict as PASS, splitting a row with a newline,
// or writing the clipboard through OSC-52. Replacing every C0 control, DEL and
// C1 byte with U+FFFD breaks the escape introducer (ESC) and keeps the row on
// one line, while leaving the readable text intact.
//
// 日本語
// エンドポイントが返すテキスト（health 応答の status、fetch エラーのメッセージ）は
// 1 行の端末レポートに埋め込まれる。制御バイトを無害化し、問い合わせ先の
// エンドポイントがレポートを表示する端末を操れないようにする。例えば、カーソルを
// 動かして FAIL の判定を PASS に上書き表示する、改行で行を分割する、OSC-52 で
// クリップボードに書き込む、といった攻撃だ。C0 制御文字・DEL・C1 バイトを
// すべて U+FFFD に置き換えれば、エスケープの開始（ESC）が壊れて行も 1 行に保たれ、
// 読めるテキストはそのまま残る。
function printable(text) {
  let shown = text;
  if (typeof text !== 'string') {
    // A JSON value that is no string prints as its JSON: String() throws on
    // an object whose own toString is no function, as {"toString":1} has,
    // and JSON.stringify() on one nested deeper than its stack.
    // 文字列でない JSON 値は JSON として表示する。String() は toString が関数でない
    // オブジェクト（{"toString":1} など）で例外を投げ、JSON.stringify() は
    // スタックより深くネストした値で例外を投げるので、どちらも try で守る。
    try {
      shown = JSON.stringify(text) ?? String(text);
    } catch {
      shown = '[unprintable]';
    }
  }
  // Nor can an endpoint scroll the report away: the text stops at
  // PRINTABLE_LIMIT code points. One pass counts them and keeps the head, so
  // a status of many megabytes costs no copy of itself; each control byte is
  // one code point, as its replacement is, so the count is the shown text's.
  // また、エンドポイントがレポートを画面外へ押し流すこともできないよう、テキストは
  // PRINTABLE_LIMIT コードポイントで打ち切る。1 回の走査で数えつつ先頭だけを保持するので、
  // 何 MB もある status でも丸ごとコピーはしない。制御バイトも置換文字も 1 コードポイント
  // なので、数えた値は表示テキストの長さと一致する。
  // 【補足】`for...of` で文字列を回すと UTF-16 のコード単位ではなくコードポイント
  // （サロゲートペアを 1 文字）単位になる。
  let head = '';
  let points = 0;
  for (const point of shown) {
    if (points < PRINTABLE_LIMIT) {
      head += point;
    }
    points += 1;
  }
  // eslint-disable-next-line no-control-regex -- matching control bytes is the point
  const flat = head.replace(/[\u0000-\u001F\u007F-\u009F]/g, '\uFFFD');
  return points > PRINTABLE_LIMIT ? `${flat}… (${points} characters)` : flat;
}

/** A URL as a report prints it: user information masked, controls neutralized. */
// レポートに表示する形の URL（ユーザー情報は伏せ、制御文字は無害化）。
function shown(url) {
  return printable(withoutCredentials(url));
}

// A value a refusal or a row quotes, as JSON, which escapes C0 controls but
// not DEL or C1 bytes, such as the CSI introducer U+009B: printable() takes
// those, and bounds the text.
// 拒否メッセージや結果行で引用する値を JSON で表す。JSON は C0 制御文字は
// エスケープするが、DEL や C1 バイト（CSI 開始の U+009B など）はしないので、
// それらは printable() が処理し、長さも制限する。
function quoted(value) {
  return printable(JSON.stringify(value));
}

// Why fetch rejected: fetch itself words every failure as "fetch failed", and
// the cause says why, or, for a connection refused on each address of a name,
// only its code.
// fetch が失敗した理由。fetch 自体はどの失敗も "fetch failed" と表現し、
// 本当の理由は cause にある（名前の全アドレスで接続拒否された場合はコードだけ）。
// 【補足】Node.js の fetch（undici 実装）は error.cause に下位のエラーを入れる。
function fetchFailure(error) {
  return printable(error.cause?.message || error.cause?.code || error.message);
}

/**
 * Whether the health endpoint reports UP, and what it answered when it does
 * not: its status, or why fetch failed, which fetch itself words only as
 * "fetch failed"; and whether the probe ran out of its time.
 *
 * 日本語
 * health エンドポイントが UP を報告しているか。そうでなければ何と答えたか
 * （status、または fetch が失敗した理由。fetch 自身は "fetch failed" としか言わない）と、
 * 確認が時間切れになったかどうか。
 * 【補足】Spring Boot Actuator の /actuator/health は `{"status":"UP"}` を返す。
 * AbortSignal.timeout() で一定時間後に自動で中断される中断シグナル（AbortSignal）を作り、
 * fetch に渡してタイムアウトを実現している。
 */
async function health(system, url, budgetMs, capMs = PROBE_TIMEOUT_MS) {
  let response;
  try {
    response = await system.fetch(url, {
      signal: AbortSignal.timeout(Math.min(budgetMs, capMs)),
    });
  } catch (error) {
    return {
      up: false,
      answer: fetchFailure(error),
      // How fetch rejects once the timeout signal fires.
      // タイムアウトシグナルが発火したとき、fetch はこの名前のエラーで reject する。
      timedOut: error.name === 'TimeoutError',
    };
  }
  const status = `HTTP ${response.status}`;
  let body;
  try {
    body = await response.json();
  } catch (error) {
    // A proxy's error page is no JSON, and its status says enough.
    // プロキシのエラーページは JSON ではないが、HTTP ステータスで十分に分かる。
    return {
      up: false,
      answer: response.ok ? `${status}, ${printable(error.message)}` : status,
      // The signal ends a body that stalls after its headers as well.
      // ヘッダーの後で本文が止まった場合も、同じシグナルで中断される。
      timedOut: error.name === 'TimeoutError',
    };
  }
  // Any status the body carries is shown, 0, false or an empty string too,
  // which a test of its truth would drop; an empty one shows as its JSON, so
  // the row does not end in a bare "status". A null one, like none, names
  // nothing.
  // 本文の status は 0・false・空文字でも表示する（真偽値で判定すると落ちてしまう）。
  // 空文字は JSON 表記で表示し、行が "status" で終わって見えないようにする。
  // null は、無い場合と同様に何も示さない。
  // 【補足】`??` は null/undefined のときだけ右辺を使う（`||` と違い 0 や '' は残る）。
  const answered = body?.status ?? undefined;
  return response.ok && answered === 'UP'
    ? { up: true }
    : {
        up: false,
        answer:
          answered === undefined
            ? status
            : `${status}, status ${answered === '' ? '""' : printable(answered)}`,
      };
}

// What a Harness base URL shows that the server's Harness connector refuses:
// a user name or password, a query or a fragment, or an @ in an authority
// that java.net.URI reads, which takes // right after the scheme and ends at
// a /, ? or #. Each is a reason the server gives too; none predicts how the
// JVM reads the rest.
// Harness のベース URL のうち、サーバーの Harness コネクターが拒否する点:
// ユーザー名・パスワード、クエリ・フラグメント、または java.net.URI が読む権限部
// （スキーム直後の // から /, ?, # までの範囲）にある @。どれもサーバー自身も
// 挙げる理由だが、それ以外の部分を JVM がどう読むかまでは予測しない。
function harnessUrlReason(text, url) {
  if (url.username || url.password) {
    return 'carries a user name or password';
  }
  if (/[?#]/.test(text)) {
    return 'carries a query or a fragment';
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\\]*@/.test(text)) {
    return 'carries an @ before its host';
  }
  return undefined;
}

// The Harness base URLs start takes when the server gives no verdict: an
// http(s) URL whose authority is a host name as java.net.URI reads one, labels
// of letters, digits and inner hyphens whose last starts with a letter unless
// it is the only one, with or without the final dot of a fully qualified name,
// a dotted-quad IPv4 address or a bracketed IPv6 address, which may end in an
// IPv4 one, as ::ffff:127.0.0.1 does, and an optional port, which may be empty,
// and whose path holds only the characters a URI path may, untrimmed, a % only
// as the start of an escape. It is narrower than the server's rule, never
// wider, by the hosts the URL parser fetch uses reads as another address: a
// name of one label that it reads as a number, of digits, as 1234 is 0.0.4.210,
// or of 0x and hex digits, and an octet with a leading zero, which it reads as
// octal, as 010.0.0.1 is 8.0.0.1.
//
// 日本語
// サーバーの判定が得られないときに start が受け入れる Harness ベース URL の条件:
// - http(s) の URL で、権限部が java.net.URI の読むホスト名であること。ホスト名は
//   英数字と内部のハイフンからなるラベルの並びで、ラベルが 1 つだけの場合を除き
//   最後のラベルは英字で始まる（FQDN の末尾ドットは有っても無くてもよい）。
//   または 4 つ組の IPv4 アドレス、または [] で囲んだ IPv6 アドレス
//   （::ffff:127.0.0.1 のように末尾が IPv4 表記でもよい）。
// - ポートは任意（空でもよい）。
// - パスは URI のパスに使える文字だけで、前後の空白も許さず、% はエスケープの
//   開始としてのみ使える。
// これはサーバーの規則より狭く、決して広くはない。fetch が使う URL パーサーが別の
// アドレスとして読むホストを除外しているからだ: 数値と解釈される 1 ラベルの名前
// （数字のみ: 1234 は 0.0.4.210 になる、または 0x + 16 進数）や、先頭ゼロ付きの
// オクテット（8 進数として読まれ、010.0.0.1 は 8.0.0.1 になる）。
// 【補足】下の LABEL / NAME / OCTET / IPV4 / H16 / IPV6 は正規表現の部品で、
// 最後に PLAIN_HTTP_URL として 1 つの正規表現に組み立てる。
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const NAME = [
  `(?:${LABEL}\\.)*[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.?`,
  `(?!(?:[0-9]+|0x[0-9a-f]*)\\.?(?::|/|$))[0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.?`,
].join('|');
const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
const IPV4 = `${OCTET}(?:\\.${OCTET}){3}`;
const H16 = '[0-9A-Fa-f]{1,4}';
const IPV6 = [
  `(?:${H16}:){7}${H16}`,
  `(?:${H16}:){1,7}:`,
  ...[1, 2, 3, 4, 5, 6].map(
    (tail) => `(?:${H16}:){1,${7 - tail}}(?::${H16}){1,${tail}}`,
  ),
  `:(?::${H16}){1,7}`,
  '::',
  // The last 32 bits as an IPv4 address, after six groups or fewer around a ::.
  // 末尾 32 ビットを IPv4 表記にした形（6 グループ、または :: を挟んでそれ以下）。
  `(?:${H16}:){6}${IPV4}`,
  `::(?:${H16}:){0,5}${IPV4}`,
  ...[1, 2, 3, 4, 5].map(
    (head) => `(?:${H16}:){${head}}:(?:${H16}:){0,${5 - head}}${IPV4}`,
  ),
].join('|');
const PLAIN_HTTP_URL = new RegExp(
  `^https?://(?:${NAME}|${IPV4}|\\[(?:${IPV6})\\])(?::[0-9]{0,5})?(?:/(?:%[0-9A-Fa-f]{2}|[A-Za-z0-9\\-._~!$&'()*+,;=:@/])*)?$`,
  'i',
);

// 【補足】start フェーズ。手順:
// 1. 前提確認（インストール済み・サーバー停止中・Harness 環境変数が新形式・
//    Runtime ワーカーが残っていない）。
// 2. 接続先 URL を決め（listeners）、Harness URL が使えるか検証する。
// 3. Harness を起動（既に動いていれば修正内容を読み直させるため restart）し、
//    TCP で待ち受けを始めるまで待つ。
// 4. サーバーのランチャー --check（preflight）を実行。失敗ならサーバーは起動しない。
// 5. サーバーを起動し、/actuator/health が UP になるまで待つ。
//    起動途中で落ちたら stop して再起動ループを止める。単に遅いだけなら動かしたままにする。
async function phaseStart(system, deployment, options) {
  refuseUnless(deployment);
  requireInstalled(deployment);
  const { server, harness } = deployment;
  if (!['inactive', 'failed'].includes(server.activeState)) {
    throw new Refusal(
      `${server.name} already runs; run verify, or run stop to start it again.`,
    );
  }
  const environment = harnessEnvironmentRow(deployment);
  if (environment.status !== 'PASS') {
    throw new Refusal(
      `${environment.detail}; ${environment.fix.replace(/^after backup, /, '')}.`,
    );
  }
  const workers = await processesOf(system, server);
  if (workers.length > 0) {
    throw new Refusal(
      `Runtime workers of ${server.name} still run (PID ${workers.join(', ')}); run stop first.`,
    );
  }
  const urls = await listeners(system, deployment, options);
  const harnessUrl = URL.canParse(urls.harness)
    ? new URL(urls.harness)
    : undefined;
  // start waits for the Harness at this URL, so it takes only an http(s) URL,
  // which has a host: an opaque value such as proxy.test:8443 names none to
  // wait on. A value that does not parse gets fetchRefusal's reason, which
  // names an IPv6 zone as --server-url's refusal does.
  // Past those, the server's verdict, which the resolver passes on: its
  // Harness connector takes only an http(s) URL with a host and without user
  // information, a query or a fragment, read untrimmed as java.net.URI reads
  // it. The preflight fails any other after the Harness restarts, and a
  // pool, whose row the preflight skips, drops each member over it. 'true'
  // and 'skip', for a disabled Harness that nothing reads, ask nothing more;
  // 'false' refuses, with the reason when the value shows it.
  // Without a verdict, as when the configuration did not resolve, start
  // takes only a plain http(s) URL, a rule of its own, narrower than the
  // server's: a disabled Harness's value may then be refused for nothing,
  // which costs an edit, where letting it through could start a pool that
  // accepts no Session. The preflight judges the rest, such as reachability.
  //
  // 日本語
  // start はこの URL で Harness の起動を待つので、ホストを持つ http(s) URL しか
  // 受け付けない（proxy.test:8443 のような不透明な値には待つべきホストがない）。
  // パースできない値には fetchRefusal の理由を返す（--server-url の拒否と同様に
  // IPv6 ゾーンについても説明する）。
  // それを通過したら、リゾルバーが伝えるサーバーの判定に従う。サーバーの Harness
  // コネクターは、ホストがあり、ユーザー情報・クエリ・フラグメントを含まない http(s)
  // URL だけを（java.net.URI と同様に前後空白を除かずに）受け付ける。それ以外は
  // Harness 再起動後に preflight が失敗し、プール構成（preflight がその行を
  // スキップする）では各メンバーがそれを理由に脱落する。'true' と、無効化されていて
  // 誰も読まない Harness の 'skip' は、それ以上何も求めない。'false' は拒否し、
  // 値から理由が分かればそれを示す。
  // 判定がない場合（設定が解決できなかったときなど）は、start 独自の、サーバーより
  // 狭い規則（プレーンな http(s) URL のみ）で判定する。無効化された Harness の値が
  // 不要に拒否されることもあり得るが、その代償は設定の修正 1 回で済む。逆に通して
  // しまうと、Session を 1 つも受け付けないプールを起動しかねない。到達可能性など
  // 残りは preflight が判定する。
  const reason = harnessUrl && harnessUrlReason(urls.harness, harnessUrl);
  const unusable = !harnessUrl
    ? fetchRefusal(urls.harness)
    : !['http:', 'https:'].includes(harnessUrl.protocol)
      ? 'is not an http or https URL'
      : ['true', 'skip'].includes(urls.harnessOrigin)
        ? undefined
        : urls.harnessOrigin === 'false'
          ? (reason ??
            'the server does not take as an http or https base URL, reading it untrimmed as java.net.URI does')
          : (reason ??
            fetchRefusal(urls.harness) ??
            (PLAIN_HTTP_URL.test(urls.harness)
              ? undefined
              : 'is not a plain http or https URL, a host java.net.URI and fetch read alike with a port of up to five digits and a path of URI characters, which is all start takes while the configuration does not resolve'));
  if (unusable) {
    throw new Refusal(
      `The control plane reaches ${harness.name} at ${quoted(withoutCredentials(urls.harness))}, which ${unusable}; correct qwen.managed-agent.harness.base-url.`,
    );
  }

  // An earlier start that the preflight stopped left the Harness running,
  // and systemctl start would leave it as it was: restart it, so it reads
  // what was fixed since.
  // 以前の start が preflight で止まった場合、Harness は動いたまま残っており、
  // systemctl start ではそのままになる。その後の修正を読み込ませるため restart する。
  if (['inactive', 'failed'].includes(harness.activeState)) {
    system.out(`Starting ${harness.name}`);
    runChecked(system, 'systemctl', ['start', harness.name]);
  } else {
    system.out(
      `Restarting ${harness.name}, which an earlier start left running`,
    );
    runChecked(system, 'systemctl', ['restart', harness.name]);
  }
  // 【補足】起動直後の状態を記録し、以降のポーリングで「起動後に落ちたか」を比較する。
  // URL にポートがなければスキームの既定ポート（https:443 / http:80）を使う。
  const harnessStarted = await showUnit(system, harness.name);
  const harnessPort =
    Number(harnessUrl.port) || (harnessUrl.protocol === 'https:' ? 443 : 80);
  const harnessHost = harnessUrl.hostname.replace(/^\[|\]$/g, '');
  const listening = await waitFor(
    system,
    system.now() + options.timeout * 1000,
    async () => {
      if (
        exitedSinceStart(await showUnit(system, harness.name), harnessStarted)
      ) {
        return false;
      }
      return (await system.connect(harnessHost, harnessPort))
        ? true
        : undefined;
    },
  );
  if (listening === false) {
    throw new Refusal(
      `${harness.name} exited before it listened on ${harnessUrl.host}; see journalctl -u ${harness.name}, then run start again.`,
    );
  }
  if (!listening) {
    throw new Refusal(
      `${harness.name} is not listening on ${harnessUrl.host} after ${options.timeout}s; see journalctl -u ${harness.name}.`,
    );
  }

  system.out(`Running ${SERVER_LAUNCHER} --check as ${server.user || 'root'}`);
  if (!(await preflight(system, deployment, []))) {
    throw new Refusal(
      `The preflight failed, so ${server.name} stays stopped; fix its FAIL rows and run start again.`,
    );
  }

  system.out(`Starting ${server.name}`);
  runChecked(system, 'systemctl', ['start', server.name]);
  const serverStarted = await showUnit(system, server.name);
  let answer;
  const healthy = await waitFor(
    system,
    system.now() + options.timeout * 1000,
    async (budget) => {
      if (
        exitedSinceStart(await showUnit(system, server.name), serverStarted)
      ) {
        return false;
      }
      const probe = await health(system, urls.health, budget);
      // A probe the deadline cut short, as it cuts the last one to 1 ms, can
      // time out before any endpoint answers; it does not replace what an
      // earlier probe was told. One whose own 5 s ran out before the
      // deadline can, and so can any other failure.
      // 期限によって短く切られた確認（最後の 1 回は 1ms まで切られる）は、
      // エンドポイントが答える前にタイムアウトしうるので、以前の確認で得た答えを
      // 上書きしない。期限前に自身の 5 秒を使い切った確認や、その他の失敗は上書きする。
      // 【補足】最終的なエラーメッセージに「最後に得た意味のある応答」を残すための工夫。
      if (!(probe.timedOut && budget < PROBE_TIMEOUT_MS && answer)) {
        answer = probe.answer;
      }
      return probe.up ? true : undefined;
    },
  );
  if (healthy === false) {
    // Ends the restarts systemd would go on with, so start can run again.
    // systemd が続けるはずの再起動を止め、start を再実行できるようにする。
    runChecked(system, 'systemctl', ['stop', server.name]);
    throw new Refusal(
      `${server.name} exited before it reported UP at ${shown(urls.health)}, and is stopped now; see journalctl -u ${server.name}, then run start again.`,
    );
  }
  if (!healthy) {
    // Left running: the journal may show a start that is merely slow.
    // 動かしたままにする。ジャーナルを見ると単に起動が遅いだけかもしれないため。
    throw new Refusal(
      `${server.name} did not report UP at ${shown(urls.health)} within ${options.timeout}s${answer ? ` (the last answer: ${answer})` : ''} and keeps running; see journalctl -u ${server.name}, then run verify, or run stop to start it again.`,
    );
  }
  system.out(
    `${server.name} is UP at ${shown(urls.health)}${urls.server ? `; its API is at ${shown(urls.server)}` : ''}. Run verify before reopening ingress.`,
  );
  return 0;
}

// 【補足】verify で API 呼び出しが失敗したときの例外。transient（一時的）かどうかで、
// ポーリングを続けるか即座に失敗にするかを分ける。
class ApiError extends Error {
  constructor(message, transient) {
    super(message);
    // A dropped connection, a timeout or a 5xx, which a later poll may pass.
    // 接続断・タイムアウト・5xx など、後のポーリングでは成功しうる失敗なら true。
    this.transient = transient;
  }
}

/**
 * One API request within the client's deadline, and at most `capMs`.
 * `client` holds the base URL, the tenant, the actor header to send if any,
 * and the deadline.
 *
 * 日本語
 * クライアントの期限内、かつ最大 `capMs` で行う 1 回の API リクエスト。
 * `client` はベース URL・テナント・（あれば）送信する actor ヘッダー・期限を持つ。
 * 【補足】X-Qwen-Tenant-Id ヘッダーでテナントを指定し、--actor 指定時は
 * サーバー設定の「信頼された actor ヘッダー」（trustedActorHeader）で利用者 ID を送る。
 * 失敗は ApiError に変換し、通信エラー・本文破損・5xx は一時的（transient）扱いにする。
 */
async function api(system, client, route, init = {}, capMs = Infinity) {
  // A route can carry an id the API returned, as long as the API made it.
  // ルートには API が返した ID が含まれることがある（API 自身が作ったものに限る）。
  // 【補足】そのため表示用ラベルは printable() で無害化する。
  const label = `${init.method ?? 'GET'} ${printable(route)}`;
  let response;
  try {
    response = await system.fetch(`${client.baseUrl}${route}`, {
      ...init,
      signal: AbortSignal.timeout(
        Math.min(Math.max(client.deadline - system.now(), 1), capMs),
      ),
      headers: {
        'X-Qwen-Tenant-Id': client.tenant,
        ...(client.actor ? { [client.actor.header]: client.actor.id } : {}),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
  } catch (error) {
    throw new ApiError(`${label}: ${fetchFailure(error)}`, true);
  }
  let body;
  try {
    body = await response.json();
  } catch (error) {
    // A body cut off or garbled after a success status is a failed read, not
    // an empty answer; a poll may pass it. An error answer keeps its status.
    // 成功ステータスの後で本文が途切れたり壊れたりしたのは、空の応答ではなく
    // 読み取り失敗であり、次のポーリングでは通るかもしれない。エラー応答の場合は
    // そのステータスをそのまま使う（下の !response.ok の分岐へ進む）。
    if (response.ok) {
      throw new ApiError(
        `${label}: ${response.status} with an unreadable body (${printable(error.message)})`,
        true,
      );
    }
  }
  if (!response.ok) {
    const reason = body?.error?.message ?? body?.message ?? response.statusText;
    throw new ApiError(
      `${label}: ${response.status} ${printable(reason)}`,
      response.status >= 500,
    );
  }
  return body;
}

// The route of a Session the API answered, which only a string id names:
// encodeURIComponent() coerces any other, and coercing a JSON object or array
// calls its toString or joins it, which throws on {"toString":1} or on one
// nested deeper than the stack, before printable() could say what came back.
// API が返した Session のルート。名前にできるのは文字列の ID だけ。
// encodeURIComponent() はそれ以外の値を文字列へ変換してしまい、JSON の
// オブジェクトや配列を変換すると toString の呼び出しや join が起き、
// {"toString":1} やスタックより深いネストでは、printable() が中身を示す前に例外になる。
// 【補足】API の応答を信用しきらず、型を確かめてから URL に埋め込む防御的な実装。
function sessionRoute(session) {
  if (typeof session?.id !== 'string') {
    // An entry that is no object, or that has no id, is shown as it came.
    // オブジェクトでないエントリや id を持たないエントリは、受け取ったまま表示する。
    const shown =
      session !== null && typeof session === 'object' && 'id' in session
        ? session.id
        : session;
    throw new Error(
      `the API answered a Session without a string id (${printable(shown)})`,
    );
  }
  // fetch resolves a dot segment, so "." or ".." would read another route,
  // and an empty id would read the list. A lone surrogate has no UTF-8 to
  // percent-encode, so encodeURIComponent() would throw "URI malformed".
  // fetch はドットセグメントを解決するので、"." や ".." だと別のルートを読んでしまい、
  // 空の ID だと一覧を読んでしまう。孤立サロゲートは UTF-8 にできずパーセント
  // エンコードできないため、encodeURIComponent() が "URI malformed" を投げる。
  if (['', '.', '..'].includes(session.id) || !session.id.isWellFormed()) {
    throw new Error(
      `the API answered a Session whose id ${quoted(session.id)} names no route`,
    );
  }
  return `/v1/agents/sessions/${encodeURIComponent(session.id)}`;
}

// The list a page of the API answered, which every page carries in its data.
// Any other value is no list to read: iterating it would throw, or walk a
// string's characters, its length would be any value it chose, and a page
// without one would read as an empty list.
// API のページ応答が持つ一覧（どのページも data に入れて返す）。それ以外の値は
// 読める一覧ではない。反復すれば例外になるか文字列の 1 文字ずつを回ることになり、
// length は相手の好きな値になりうるし、data のないページは空の一覧と誤読される。
function listed(page, route) {
  if (Array.isArray(page?.data)) {
    return page.data;
  }
  const shown =
    page !== null && typeof page === 'object' && 'data' in page
      ? page.data
      : page;
  throw new Error(
    `GET ${printable(route)} answered no data list (${printable(shown)})`,
  );
}

// 【補足】verify の session 行。既存 Session を 1 件取得し、その詳細と items を
// 読めるかで、アップグレード後も API と DB 上の既存データが正しく読めることを確かめる。
// Session が 0 件なら失敗ではなく WARN（確認できなかっただけ）。
async function sessionRow(system, client) {
  try {
    const route = '/v1/agents/sessions?limit=1';
    // 【補足】配列の分割代入で先頭要素だけを取り出す（無ければ undefined）。
    const [session] = listed(await api(system, client, route), route);
    if (session === undefined) {
      // Without an actor the API lists only Sessions outside Workspaces.
      // actor なしだと、API は Workspace に属さない Session しか一覧に返さない。
      return client.actor
        ? row(
            'session',
            'WARN',
            `actor ${client.actor.id} reads no Session of tenant ${client.tenant}`,
            'pass a tenant and actor that have one',
          )
        : row(
            'session',
            'WARN',
            `tenant ${client.tenant} has no Session that a request without an actor reads`,
            'pass --actor <id> to read Workspace Sessions as one of their readers',
          );
    }
    const read = sessionRoute(session);
    await api(system, client, read);
    const items = `${read}/items?limit=20`;
    const count = listed(await api(system, client, items), items).length;
    return row(
      'session',
      'PASS',
      `read Session ${printable(session.id)} and ${count} item(s)`,
    );
  } catch (error) {
    return row('session', 'FAIL', error.message);
  }
}

// 【補足】verify --turn の turn 行。実際に Session を作成して 1 回の Turn
// （モデル呼び出し）を実行し、終了イベント（terminal）が届くまでイベントを
// ポーリングする。サーバー → Harness → Qwen Code → LLM までの経路全体の動作確認になる。
// 手順:
// 1. POST /v1/agents/sessions で「OK とだけ返して」という入力付きの Session を作る
//    （Idempotency-Key で二重作成を防ぐ）。
// 2. /events?after=<最後に見た sequence> をポーリングし、terminal===true のイベントを待つ。
// 3. そのイベントの type に fail / error / cancel を含めば FAIL、それ以外は PASS。
async function turnRow(system, client, timeout) {
  let session;
  try {
    session = await api(system, client, '/v1/agents/sessions', {
      method: 'POST',
      headers: {
        'Idempotency-Key': `upgrade-verify-${randomBytes(8).toString('hex')}`,
      },
      body: JSON.stringify({
        agent_id: 'qwen-code',
        metadata: { title: 'qwen-managed-agent-upgrade verify' },
        input: [{ type: 'input_text', text: 'Reply with the single word OK.' }],
      }),
    });
    const route = sessionRoute(session);
    let after = 0;
    let lastError;
    const terminal = await waitFor(system, client.deadline, async () => {
      let page;
      try {
        page = await api(
          system,
          client,
          `${route}/events?after=${after}&limit=100`,
          {},
          PROBE_TIMEOUT_MS,
        );
      } catch (error) {
        // A restarted Harness's 503 or a proxy's 502 passes; a 4xx does not.
        // 再起動直後の Harness の 503 やプロキシの 502 は待てば通るが、4xx は通らない。
        if (!error.transient) {
          throw error;
        }
        lastError = error;
        return undefined;
      }
      lastError = undefined;
      for (const event of listed(page, `${route}/events`)) {
        // A sequence moves the cursor only as a whole number, or the digits
        // of one: Number() coerces any other value as encodeURIComponent()
        // would, and reads "Infinity", "0x10" or " 4 " as numbers.
        // sequence がカーソルを進めるのは、整数か整数の数字列のときだけ。Number() は
        // encodeURIComponent() と同様に他の値も変換してしまい、"Infinity"・"0x10"・
        // " 4 " まで数値として読むため、文字列は /^\d+$/ で確かめてから変換する。
        const sequence =
          typeof event?.sequence === 'string' && /^\d+$/.test(event.sequence)
            ? Number(event.sequence)
            : event?.sequence;
        if (Number.isSafeInteger(sequence) && sequence > after) {
          after = sequence;
        }
        // As the API sends it: a "false" is no end.
        // API が送ったそのままの値で判定する。文字列の "false" は終了ではない。
        if (event?.terminal === true) {
          return event;
        }
      }
      return undefined;
    });
    if (!terminal) {
      return row(
        'turn',
        'FAIL',
        `Session ${printable(session.id)}: no terminal event within ${timeout}s${lastError ? `; the last poll failed: ${lastError.message}` : ''}`,
      );
    }
    const ended = `Session ${printable(session.id)} ended with ${printable(terminal.type)}`;
    // Only a string type names an outcome: matching coerces any other value,
    // as encodeURIComponent() would, and none of them names a success.
    // 結果を表せるのは文字列の type だけ。正規表現の照合は他の値を文字列に変換して
    // しまう（encodeURIComponent() と同様）ので、文字列以外は成功とみなさない。
    return typeof terminal.type !== 'string' ||
      /fail|error|cancel/i.test(terminal.type)
      ? row('turn', 'FAIL', ended)
      : row('turn', 'PASS', `${ended}; archive it when done`);
  } catch (error) {
    return row(
      'turn',
      'FAIL',
      `${typeof session?.id === 'string' ? `Session ${printable(session.id)}: ` : ''}${error.message}`,
    );
  }
}

// 【補足】verify フェーズ。両 unit が動いていることを確認し、次の行を表示する:
// - preflight: ランチャーの `--check --online`（外部への接続も含めた事前チェック）
// - health: /actuator/health が UP か（1 回だけ、持ち時間全体を使って確認）
// - session: --tenant 指定時、open 認証モードなら既存 Session を読む
// - turn: --turn 指定時、実際に 1 Turn を実行する
// 署名（signed）認証モードでは、このスクリプトは署名付きリクエストを作れないので
// session / turn を SKIP にし、入口（ingress）経由での確認を促す。
// 終了コード: FAIL があれば 1、引数エラーは 2、成功は 0。
async function phaseVerify(system, deployment, options) {
  refuseUnless(deployment);
  requireInstalled(deployment);
  const { server, harness } = deployment;
  const down = [server, harness].filter(
    (unit) => unit.activeState !== 'active',
  );
  if (down.length > 0) {
    throw new Refusal(
      `${down.map((unit) => unit.name).join(' and ')} not running; run start first.`,
    );
  }
  // Whether the session row reads the API comes first, from the resolver run
  // the listeners take too: the API URL is checked only when it is read.
  // まず session 行が API を読むかどうかを決める。判断材料は listeners も使う
  // リゾルバーの実行結果（キャッシュ済み）。API の URL は実際に読むときだけ検査する。
  // 【補足】unread に行が入ったら API は読まない（SKIP / FAIL の理由行）。
  const ingress = 'read a Session through the ingress';
  const resolved = options.tenant
    ? await resolvedConfiguration(system, deployment)
    : undefined;
  let unread;
  if (!options.tenant) {
    unread = row(
      'session',
      'SKIP',
      'no --tenant',
      'pass --tenant <id> to read an existing Session',
    );
  } else if (resolved.error) {
    unread = row(
      'session',
      'SKIP',
      `cannot resolve the API's auth mode: ${resolved.error}`,
      ingress,
    );
  } else if (resolved.authMode !== 'open') {
    unread = row(
      'session',
      'SKIP',
      resolved.authMode === 'signed'
        ? 'the API takes signed requests only'
        : `the API's auth mode is ${resolved.authMode}`,
      ingress,
    );
  } else if (options.turn && !options.actor?.trim()) {
    system.err(
      '--turn needs --actor <id> to create a Session in open auth mode.',
    );
    return 2;
  } else if (options.actor && !resolved.trustedActorHeader) {
    unread = row(
      'session',
      'FAIL',
      '--actor needs a trusted actor header, which the server does not name',
      `set QWEN_MANAGED_AGENT_TRUSTED_ACTOR_HEADER, or omit ${options.turn ? '--actor and --turn' : '--actor'}`,
    );
  }
  const urls = await listeners(system, deployment, options, {
    reachesHarness: false,
    readsApi: !unread,
  });
  const rows = [];
  system.out(
    `Running ${SERVER_LAUNCHER} --check --online as ${server.user || 'root'}`,
  );
  rows.push(
    (await preflight(system, deployment, ['--online']))
      ? row('preflight', 'PASS', '--check --online passed')
      : row(
          'preflight',
          'FAIL',
          '--check --online failed',
          'read its FAIL rows above',
        ),
  );
  const budget = options.timeout * 1000;
  // start has waited for UP already, so one probe that may take the whole
  // budget tells a slow answer from a wrong one.
  // start が既に UP を待っているので、持ち時間全体を使ってよい 1 回の確認で、
  // 応答が遅いだけなのか間違っているのかを見分けられる。
  const probe = await health(system, urls.health, budget, budget);
  rows.push(
    probe.up
      ? row('health', 'PASS', `${shown(urls.health)} is UP`)
      : row(
          'health',
          'FAIL',
          `${shown(urls.health)} is not UP: ${probe.answer}`,
        ),
  );
  if (unread) {
    rows.push(unread);
  } else {
    const client = {
      baseUrl: urls.server,
      tenant: options.tenant,
      actor: options.actor && {
        header: resolved.trustedActorHeader,
        id: options.actor,
      },
      deadline: system.now() + budget,
    };
    rows.push(await sessionRow(system, client));
    if (options.turn) {
      rows.push(await turnRow(system, client, options.timeout));
    }
  }
  if (options.turn && !rows.some((each) => each.name === 'turn')) {
    rows.push(
      row(
        'turn',
        'SKIP',
        'no Turn without the Session read above',
        'run a Turn through the ingress',
      ),
    );
  }
  printRows(
    system,
    `Managed Agent upgrade verify: ${deployment.manifest.version}`,
    rows,
  );
  return failed(rows) ? 1 : 0;
}

// 【補足】フェーズ名 → 実装関数の対応表（Java なら Map<String, Function> や switch に相当）。
// 各関数は (system, deployment, options) を受け取り、終了コードを返す。
const RUNNERS = {
  check: phaseCheck,
  stop: phaseStop,
  backup: phaseBackup,
  install: phaseInstall,
  start: phaseStart,
  verify: phaseVerify,
};

// 【補足】CLI のエントリポイント。argv（フェーズ名とオプション）を解釈し、終了コードを返す。
// 手順:
// 1. node:util の parseArgs でオプションを解析（不正なら使い方を表示して 2）。
// 2. フェーズ名・--timeout・--turn/--actor と --tenant の組み合わせを検証。
// 3. オプションを内部形式（camelCase、パスは絶対パス化）に変換。
// 4. シグナルハンドラーを登録（中断時に removeOnSignal の一時ファイルを削除）。
// 5. root 確認 → inspect → 該当フェーズを実行。Refusal は「<phase> refused: …」と
//    表示して 1 を返し、それ以外の例外は呼び出し元へ再送出する。
// system 引数はテストでモックを差し込むためのもの（既定値は本番用）。
export async function runUpgrade(argv, system = createSystem()) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'server-unit': { type: 'string', default: SERVER_UNIT },
        'harness-unit': { type: 'string', default: HARNESS_UNIT },
        releases: { type: 'string' },
        to: { type: 'string' },
        backup: { type: 'string' },
        mysqldump: { type: 'string', default: 'mysqldump' },
        'skip-database': { type: 'boolean', default: false },
        'runtime-state': { type: 'string' },
        'server-url': { type: 'string' },
        timeout: { type: 'string' },
        tenant: { type: 'string' },
        actor: { type: 'string' },
        turn: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    system.err(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [phase] = positionals;
  if (values.help || positionals.length !== 1 || !PHASES.includes(phase)) {
    (values.help ? system.out : system.err)(USAGE);
    return values.help ? 0 : 2;
  }
  const timeout =
    values.timeout === undefined
      ? DEFAULT_TIMEOUT_SECONDS[phase]
      : Number(values.timeout);
  if (
    values.timeout !== undefined &&
    !(Number.isInteger(timeout) && timeout > 0)
  ) {
    system.err('--timeout takes a positive number of seconds.');
    return 2;
  }
  if ((values.turn || values.actor) && !values.tenant) {
    system.err(`--${values.turn ? 'turn' : 'actor'} needs --tenant.`);
    return 2;
  }
  const options = {
    serverUnit: values['server-unit'],
    harnessUnit: values['harness-unit'],
    releases: values.releases && path.resolve(values.releases),
    to: values.to,
    backup: values.backup,
    mysqldump: values.mysqldump,
    skipDatabase: values['skip-database'],
    runtimeState:
      values['runtime-state'] === 'none'
        ? 'none'
        : values['runtime-state'] && path.resolve(values['runtime-state']),
    serverUrl: values['server-url']?.replace(/\/+$/, ''),
    timeout,
    tenant: values.tenant,
    actor: values.actor,
    turn: values.turn,
  };
  const stopHandling = system.onSignal((name) => {
    const lines = [];
    for (const file of removeOnSignal) {
      // One that cannot go must not keep the rest, or the exit, from happening.
      // 1 つ削除できなくても、残りの削除や終了処理を妨げてはならない。
      // 【補足】シグナルハンドラー内なので同期版の rmSync を使う（非同期処理を待たずに
      // プロセスが終了するため）。
      try {
        rmSync(file, { recursive: true, force: true });
      } catch (error) {
        lines.push(`${file} is left: ${error.message}`);
      }
    }
    lines.push(`${phase} stopped by ${name}`);
    try {
      for (const line of lines) {
        system.err(line);
      }
    } catch {
      // A hung-up terminal.
      // 端末が切断（hang up）されていて書き込めない場合。
    }
  });
  try {
    requireRoot(system);
    const deployment = await inspect(system, options);
    return await RUNNERS[phase](system, deployment, options);
  } catch (error) {
    if (error instanceof Refusal) {
      system.err(`${phase} refused: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    stopHandling();
  }
}

// 【補足】このファイルがコマンドとして直接実行されたか（テスト等から import された
// のではないか）を判定する。Python の `if __name__ == '__main__'` に相当する ESM 版。
// シンボリックリンク経由で起動されても判定できるよう、両方を realpath で比較する。
function invokedAsMain() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

// 【補足】直接実行時のみ runUpgrade を呼ぶ。process.exit() ではなく process.exitCode を
// 設定することで、出力のフラッシュ等を待ってから自然にプロセスが終了する。
if (invokedAsMain()) {
  runUpgrade(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
