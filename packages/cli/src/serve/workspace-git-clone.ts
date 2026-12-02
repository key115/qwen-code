/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, basename, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';

// 【補足】このファイルの役割: Web Shell などから「Git リポジトリを clone して新しい
// ワークスペースにする」要求を受けたとき、`git clone` を非同期ジョブとして実行・管理する。
// - 生成: serve/server.ts が本ファイルの createWorkspaceGitCloner() を呼んで作る
//   （ワークスペースランタイム生成が有効で、かつ git が使える場合のみ）。
// - 利用: serve/routes/workspace-management.ts（POST /workspaces の kind: "git"、
//   GET/DELETE /workspace-git-clone-jobs/:jobId）。
// - ブラウザから任意の URL とパスを受け取って子プロセスを起動するため、セキュリティ上の
//   防御が多い: URL の検証（コマンド実行可能なトランスポートの拒否）、認証情報のマスク、
//   ホストの Git 設定や環境変数の遮断、出力の制御文字除去、ターゲットディレクトリの排他確保など。
// - ジョブ状態は running → succeeded / failed / cancelled と遷移し、終了後は一定時間保持される。

// 【補足】各種上限値:
// - MAX_CLONE_URL_LENGTH: URL の最大長 / MAX_MESSAGE_LENGTH: クライアントへ返す進捗メッセージの最大長
// - DEFAULT_MAX_RUNNING: 同時実行できる clone 数 / DEFAULT_MAX_RETAINED: 保持するジョブ数（終了済み含む）
// - DEFAULT_TIMEOUT_MS: clone のタイムアウト（15 分）/ DEFAULT_RETENTION_MS: 終了ジョブの保持時間（10 分）
const MAX_CLONE_URL_LENGTH = 2048;
const MAX_MESSAGE_LENGTH = 240;
const DEFAULT_MAX_RUNNING = 2;
const DEFAULT_MAX_RETAINED = 8;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_RETENTION_MS = 10 * 60 * 1000;
// 【補足】`git@github.com:owner/repo.git` のような SCP 形式の SSH URL（new URL() では解析できない）。
const SCP_LIKE_URL = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/;
// 【補足】以下は git の進捗出力からターミナル制御シーケンスを取り除くための正規表現群。
// ESC（0x1B）等の制御文字をソースに直接書かないよう String.fromCharCode で組み立てている
// （ESLint の no-control-regex 回避と可読性のため【推測】）。
// - ANSI_ESCAPE_PATTERN: CSI シーケンス（ESC [ ... 、色付けやカーソル移動）
// - OSC_ESCAPE_PATTERN: OSC シーケンス（ESC ] ... BEL または ESC \ 、タイトル変更やリンク等）
// - C1_CSI_PATTERN: 1 バイトの C1 CSI（0x9B）で始まるシーケンス
// - SINGLE_ESCAPE_PATTERN: ESC + 1 文字の短いシーケンス
// - CONTROL_CHARACTER_PATTERN: タブ(9)・改行(10)・CR(13) 以外の C0/C1 制御文字と DEL
// クライアント（ブラウザ）の表示を崩したり、端末に表示されたときに悪用されたりしないようにする。
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`,
  'g',
);
const OSC_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(27)}\\][^${String.fromCharCode(7)}]*(?:${String.fromCharCode(7)}|${String.fromCharCode(27)}\\\\)`,
  'g',
);
const C1_CSI_PATTERN = new RegExp(
  `${String.fromCharCode(155)}[0-9;?]*[ -/]*[@-~]`,
  'g',
);
const SINGLE_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(27)}[@-_]`,
  'g',
);
const CONTROL_CHARACTER_PATTERN = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`,
  'g',
);
// 【補足】許可する URL スキーム。`ext::`（任意コマンド実行が可能な git のトランスポート）などは含まれない。
const ALLOWED_PROTOCOLS = new Set([
  'http:',
  'https:',
  'ssh:',
  'git:',
  'git+ssh:',
  'file:',
]);
/** Environment channels that re-apply host Git config or host transports. （ホストの Git 設定やホストのトランスポートを再適用してしまう環境変数経路。子プロセスから除去する） */
const CLONE_ENV_DENIED_KEYS = new Set([
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_PROXY_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
]);

// 【補足】ジョブの状態（文字列リテラルのユニオン型。Java の enum に相当）。
export type GitCloneJobStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

// 【補足】GET /workspace-git-clone-jobs/:jobId でクライアントに返すジョブ状態。
// percent / message は進捗、cwd は成功時の clone 先（正規化済み実パス）、error は失敗理由。
// 時刻はエポックミリ秒。
export interface GitCloneJobSnapshot {
  jobId: string;
  status: GitCloneJobStatus;
  startedAt: number;
  finishedAt?: number;
  percent?: number;
  message?: string;
  cwd?: string;
  error?: { code: string; message: string };
}

// 【補足】clone 要求。url / target はクライアント入力そのまま（ここで検証・正規化される）。
// 3 つのコールバックはルート側（workspace-management.ts）が渡し、ワークスペース登録状態との整合を取る。
export interface GitCloneRequest {
  url: string;
  target: string;
  /**
   * Route-owned check for registered, reserved, and nesting conflicts. The
   * cloner owns filesystem shape and existence checks.
   *
   * 日本語
   * 登録済み・予約済み・入れ子の衝突をルート側で確認するためのチェック。
   * ファイルシステム上の形状や存在の確認はクローナー側が担当する。
   */
  validateTarget?: (absoluteTarget: string) => TargetRejection | undefined;
  /** Reserves the canonical target for the job's lifetime. （ジョブの存続期間中、正規化済みのターゲットを予約する） */
  reserveTarget?: (canonicalTarget: string) => void;
  /** Releases the reservation after the job and its cleanup settle. （ジョブとその後始末が完了した後に予約を解除する） */
  releaseTarget?: (canonicalTarget: string) => void;
}

// 【補足】validateTarget が返す拒否理由（HTTP ステータス・エラーコード・メッセージ）。
export interface TargetRejection {
  status: number;
  code: string;
  message: string;
}

// 【補足】クライアントに返すべき要求エラー。ルート側は status/code/message をそのまま HTTP 応答に使う【推測】。
export class GitCloneRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GitCloneRequestError';
  }
}

export interface GitCloneCredentials {
  username: string;
  password: string;
}

// 【補足】実際に clone を実行する部分の抽象化（本番は spawnGitClone、テストではモックに差し替え）。
export interface GitCloneProcess {
  /**
   * Must settle after `signal` aborts. The cloner removes the target only
   * once this promise settles, so a runner that ignores the signal leaves a
   * partially written directory behind.
   *
   * 日本語
   * `signal` が中断されたら必ず完了（settle: resolve か reject）しなければならない。
   * クローナーはこの Promise が完了して初めてターゲットを削除するので、シグナルを無視する
   * ランナーは書きかけのディレクトリを残してしまう。
   */
  run(input: {
    url: string;
    credentials?: GitCloneCredentials;
    target: string;
    signal: AbortSignal;
    onProgress: (line: string) => void;
  }): Promise<void>;
}

// 【補足】クローナーの公開 API:
// - start: 検証とターゲット確保を同期的に済ませてからジョブを開始し、jobId を返す（clone 完了は待たない）
// - get: ジョブ状態を取得 / cancel: 実行中なら中断し、後始末完了まで待ってから状態を返す
// - sealAndWait: デーモン終了時に呼ぶ。新規受付を止め、実行中ジョブをすべて中断して完了を待つ
export interface WorkspaceGitCloner {
  start(request: GitCloneRequest): Promise<{ jobId: string }>;
  get(jobId: string): GitCloneJobSnapshot | undefined;
  cancel(jobId: string): Promise<GitCloneJobSnapshot | undefined>;
  sealAndWait(): Promise<void>;
}

// 【補足】内部のジョブ管理用レコード。settled はジョブ本体（clone と後始末）が終わると解決する Promise。
interface CloneJob {
  snapshot: GitCloneJobSnapshot;
  controller: AbortController;
  settled: Promise<void>;
}

// 【補足】createWorkspaceGitCloner() のオプション。すべて省略可能で、主にテスト用の差し替え口。
interface ClonerOptions {
  runner?: GitCloneProcess;
  timeoutMs?: number;
  retentionMs?: number;
  maxRunning?: number;
  maxRetained?: number;
  now?: () => number;
  createJobId?: () => string;
  /** Test seam for the success-path canonical path resolution. （成功時の正規パス解決を差し替えるテスト用の口） */
  resolveCwd?: (target: string) => Promise<string>;
  /** Test seam for the claim's final canonical path resolution. （ターゲット確保時の最終的な正規パス解決を差し替えるテスト用の口） */
  resolveClaimedTarget?: (target: string) => Promise<string>;
}

function requestError(
  status: number,
  code: string,
  message: string,
): GitCloneRequestError {
  return new GitCloneRequestError(status, code, message);
}

// 【補足】C0 制御文字（0x00〜0x1F）か DEL（0x7F）を含むか。for...of で文字列をコードポイント単位に走査する。
function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

/** Rejects transports that could execute local commands or inject options. （ローカルコマンドを実行しうる、またはオプションを注入しうるトランスポートを拒否する） */
// 【補足】検証手順:
// 1. 空・長すぎる・制御文字入りを拒否。
// 2. `-` 始まり（`--upload-pack=...` のような git オプション注入）と `ext::`（任意コマンド実行）を拒否。
// 3. SCP 形式（user@host:path）ならそのまま許可。
// 4. それ以外は URL として解析し、許可スキームか、file: なら絶対パスでホスト無しか、
//    それ以外ならホスト名があるかを確認する。
// 返すのは前後の空白を除いた URL（形は変えない）。
export function normalizeGitCloneUrl(raw: string): string {
  const url = raw.trim();
  if (url.length === 0 || url.length > MAX_CLONE_URL_LENGTH) {
    throw requestError(400, 'invalid_url', 'Git URL is empty or too long');
  }
  if (hasControlCharacters(url)) {
    throw requestError(
      400,
      'invalid_url',
      'Git URL contains control characters',
    );
  }
  if (url.startsWith('-') || url.startsWith('ext::')) {
    throw requestError(
      400,
      'invalid_url',
      'Git URL uses an unsupported transport',
    );
  }
  if (SCP_LIKE_URL.test(url)) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw requestError(400, 'invalid_url', 'Git URL is not a valid address');
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw requestError(
      400,
      'invalid_url',
      'Git URL uses an unsupported transport',
    );
  }
  if (parsed.protocol === 'file:') {
    if (parsed.hostname.length > 0 || !parsed.pathname.startsWith('/')) {
      throw requestError(
        400,
        'invalid_url',
        'File URL must name an absolute local path',
      );
    }
  } else if (parsed.hostname.length === 0) {
    throw requestError(400, 'invalid_url', 'Git URL must name a host');
  }
  return url;
}

/** Removes URL credentials before a message can reach a client or a log. （メッセージがクライアントやログに届く前に、URL 中の認証情報を取り除く） */
// 【補足】ユーザー名は `***` に、パスワードは空に置き換える。解析できない URL はそのまま返す。
export function redactGitUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (!parsed.username && !parsed.password) return raw;
    parsed.username = '***';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return raw;
  }
}

// 【補足】git の出力 1 行をクライアントに見せられる形に浄化する:
// 1. 端末制御シーケンスと制御文字を除去。
// 2. clone 対象 URL の出現箇所を認証情報マスク済み URL に置換。
// 3. それ以外の `scheme://userinfo@` 形式の userinfo も `***` に置換（git が別の URL を出力した場合の保険）。
// 4. 前後空白を除き、MAX_MESSAGE_LENGTH 文字に切り詰める。
export function sanitizeGitCloneMessage(line: string, url: string): string {
  const withoutControl = line
    .replace(OSC_ESCAPE_PATTERN, '')
    .replace(ANSI_ESCAPE_PATTERN, '')
    .replace(C1_CSI_PATTERN, '')
    .replace(SINGLE_ESCAPE_PATTERN, '')
    .replace(CONTROL_CHARACTER_PATTERN, '');
  const withoutUrl = withoutControl.split(url).join(redactGitUrl(url));
  const withoutUserinfo = withoutUrl.replace(
    /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/g,
    '$1***@',
  );
  return withoutUserinfo.trim().slice(0, MAX_MESSAGE_LENGTH);
}

// 【補足】git の進捗行（例: "Receiving objects:  45% (450/1000)"）から最後に現れた百分率を取り出す。
// 1 行に複数回現れることがあるため matchAll で全件取り、at(-1)（末尾要素）を使う。
function parsePercent(line: string): number | undefined {
  const matches = [
    ...line.matchAll(/(?:Receiving objects|Resolving deltas):\s*(\d{1,3})%/gi),
  ];
  const last = matches.at(-1);
  if (!last) return undefined;
  const value = Number(last[1]);
  return Number.isFinite(value) && value <= 100 ? value : undefined;
}

/** Removes credential userinfo before the URL becomes a git argv entry. （URL が git のコマンドライン引数になる前に、認証情報の userinfo 部分を取り除く） */
// 【補足】コマンドライン引数は同じマシンの他ユーザーから `ps` や /proc/<pid>/cmdline で見える
// ため、認証情報を URL から分離して別経路（環境変数 + credential helper）で git に渡す。
// パスワードがある場合、または http(s) でユーザー名がある場合に分離する
// （ssh のユーザー名だけ（git@host）はログイン名なので URL に残す）。
export function extractGitCredentials(raw: string): {
  url: string;
  credentials?: GitCloneCredentials;
} {
  // A hand-pasted userinfo often keeps a literal `%` that is not an escape;
  // git decodes such values literally, so a decode failure must not fall
  // through to returning the credential-bearing URL.
  // 手で貼り付けた userinfo には、エスケープではない生の `%` が残っていることが多い。
  // git はそうした値を文字どおりに解釈するので、デコード失敗によって認証情報付きの URL を
  // そのまま返す経路に落ちてはならない（そのためデコード失敗時は元の文字列を使う）。
  const safeDecode = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  try {
    const parsed = new URL(raw);
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (!parsed.password && !(isHttp && parsed.username)) {
      return { url: raw };
    }
    const credentials = {
      username: safeDecode(parsed.username),
      password: safeDecode(parsed.password),
    };
    parsed.username = '';
    parsed.password = '';
    return { url: parsed.toString(), credentials };
  } catch {
    return { url: raw };
  }
}

// 【補足】git とその子プロセス（git-remote-https、ssh 等）をまとめて強制終了する。
// - Windows: taskkill /T（子孫も）/F（強制）を起動する。
// - それ以外: spawn 時に detached: true で新しいプロセスグループを作っているので、
//   負の PID（-pid）にシグナルを送るとグループ全体に届く。失敗したら本体だけを kill する。
function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      const taskkill = `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\taskkill.exe`;
      const child = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      // A failed launch emits 'error' asynchronously; without a listener it
      // becomes an uncaught exception and takes the daemon down.
      // 起動に失敗すると 'error' が非同期に発生する。リスナーが無いと未捕捉例外になり、
      // デーモンごと落ちてしまう。
      child.on('error', () => undefined);
      child.unref();
      return;
    }
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
      // すでに終了している。
    }
  }
}

/**
 * The daemon may be started from inside a Git command (a hook, a rebase
 * shell); repository-locating variables would redirect the clone or make it
 * fail with a confusing error, so they are removed for this child only.
 * Global/system config is disabled as well: a cloned repository's
 * `.gitattributes` must not be able to run filter commands configured on the
 * daemon host during the clone's own checkout.
 *
 * The environment-carried config channels outrank those config files, so they
 * are swept too: `GIT_CONFIG_PARAMETERS` / `GIT_CONFIG_COUNT` re-apply host
 * config, `GIT_ASKPASS` / `SSH_ASKPASS` would answer a client-chosen host with
 * the host's own credentials, and `GIT_SSH*` / `GIT_PROXY_COMMAND` /
 * `GIT_EXEC_PATH` / `GIT_TEMPLATE_DIR` would run host transports and
 * templates for a browser-supplied URL. `SSH_AUTH_SOCK` is outside the swept
 * namespaces, so SSH-agent authentication still works.
 *
 * `LC_ALL`/`LANG` are pinned because the progress and fatal lines this module
 * parses are git's English strings; a localized git would report no percent
 * and a `fatal:` prefix that does not match.
 *
 * 日本語
 * デーモンは Git コマンドの内部（フック、rebase 中のシェル）から起動されている可能性がある。
 * リポジトリの位置を示す環境変数が残っていると clone 先が変わったり分かりにくいエラーで
 * 失敗したりするので、この子プロセスに限って取り除く。グローバル/システムの Git 設定も
 * 無効化する: clone されるリポジトリの `.gitattributes` が、clone 自身のチェックアウト中に
 * デーモンホストで設定されたフィルターコマンドを実行できてはならないため。
 *
 * 環境変数で運ばれる設定経路はそれらの設定ファイルより優先されるので、これらも除去する:
 * `GIT_CONFIG_PARAMETERS` / `GIT_CONFIG_COUNT` はホストの設定を再適用し、
 * `GIT_ASKPASS` / `SSH_ASKPASS` はクライアントが選んだホストにホスト自身の認証情報で
 * 応答してしまい、`GIT_SSH*` / `GIT_PROXY_COMMAND` / `GIT_EXEC_PATH` / `GIT_TEMPLATE_DIR` は
 * ブラウザから渡された URL のためにホストのトランスポートやテンプレートを実行してしまう。
 * `SSH_AUTH_SOCK` は除去対象の名前空間の外なので、SSH エージェント認証は引き続き使える。
 *
 * `LC_ALL`/`LANG` を固定するのは、本モジュールが解析する進捗行や fatal 行が git の英語の
 * 文字列だから。ローカライズされた git では百分率が取れず、`fatal:` 接頭辞も一致しなくなる。
 *
 * 【補足】GIT_TERMINAL_PROMPT=0 は認証情報が足りないときに端末で入力を待たず即失敗させる
 * （デーモンには入力する端末が無いのでハングを防ぐ）。
 */
export function cloneEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_') || CLONE_ENV_DENIED_KEYS.has(key)) {
      delete env[key];
    }
  }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_NAMESPACE',
  ]) {
    delete env[key];
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    LC_ALL: 'C',
    LANG: 'C',
  };
}

// 【補足】本番用ランナー: `git clone --progress -- <url> <target>` を子プロセスで実行する。
// - `--` は以降を位置引数として扱わせ、URL がオプションと解釈されるのを防ぐ。
// - stdout は捨て、進捗が出る stderr だけをパイプで読む。
// - 戻り値の Promise は、プロセス終了（close）・起動失敗（error）・中断時のフォールバック
//   タイマーのいずれかで 1 回だけ完了する（settle の settled フラグで二重完了を防ぐ）。
export const spawnGitClone: GitCloneProcess = {
  run({ url, credentials, target, signal, onProgress }) {
    return new Promise<void>((resolveRun, rejectRun) => {
      const env = cloneEnvironment();
      const args = ['clone', '--progress', '--', url, target];
      if (credentials) {
        // The URL itself is credential-free; the helper reads the secret from
        // the child's environment, so it never appears in /proc/<pid>/cmdline.
        // `printf`, not `echo`: git runs a `!`-prefixed helper through /bin/sh,
        // and dash's echo interprets backslash escapes in the token.
        // URL 自体には認証情報を含めない。ヘルパーは子プロセスの環境変数から秘密を読むので、
        // /proc/<pid>/cmdline に現れることはない。
        // `echo` ではなく `printf` を使う: git は `!` で始まるヘルパーを /bin/sh 経由で実行し、
        // dash の echo はトークン中のバックスラッシュエスケープを解釈してしまうため。
        // 【補足】`-c credential.helper=...` はこの git 呼び出しだけに一時的な設定を与える。
        // git が認証を必要としたときにこのシェル関数が username=/password= 行を出力する。
        args.unshift(
          '-c',
          'credential.helper=!f() { printf \'username=%s\\n\' "$QWEN_GIT_USERNAME"; printf \'password=%s\\n\' "$QWEN_GIT_PASSWORD"; }; f',
        );
        env['QWEN_GIT_USERNAME'] = credentials.username;
        env['QWEN_GIT_PASSWORD'] = credentials.password;
      }
      const child = spawn('git', args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        env,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      let settled = false;
      let lastLine = '';
      let fatalLine = '';
      let buffered = '';
      let abortFallback: ReturnType<typeof setTimeout> | undefined;
      const settle = (failure?: Error): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (abortFallback !== undefined) clearTimeout(abortFallback);
        if (failure) rejectRun(failure);
        else resolveRun();
      };
      // Wait for the process to exit before settling, so the cloner removes
      // the target only after git has stopped writing to it. The fallback
      // bounds a kill that cannot complete.
      // プロセスが終了するのを待ってから完了させる。これによりクローナーは git がターゲットへの
      // 書き込みを止めた後にだけターゲットを削除する。フォールバックは完了しない kill の
      // 待ち時間に上限（5 秒）を設ける。
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子（タイマーの二重設定防止）。
      const onAbort = (): void => {
        killProcessTree(child.pid);
        abortFallback ??= setTimeout(() => {
          settle(new Error('cancelled'));
        }, 5000);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      // 【補足】stderr を行単位に分割して処理する。git の進捗は `\r` で同じ行を上書きするため、
      // `\r` と `\n` の両方で区切る。末尾の未完成な行は buffered に残して次のチャンクと連結する。
      // 改行が来ないまま巨大化した場合はバッファを切り詰め、1 行も 4096 文字に制限する（メモリ保護）。
      // 最初の `fatal:` / `error:` 行は失敗時のエラーメッセージ用に保持する。
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        buffered += chunk;
        if (buffered.length > 8192) buffered = buffered.slice(-4096);
        const parts = buffered.split(/[\r\n]/);
        buffered = parts.pop() ?? '';
        for (const part of parts) {
          if (part.trim().length === 0) continue;
          const line = part.length > 4096 ? part.slice(0, 4096) : part;
          if (!fatalLine && /^(?:fatal|error):/i.test(line.trim())) {
            fatalLine = line;
          }
          lastLine = line;
          onProgress(line);
        }
      });
      child.on('error', (error) => settle(error));
      child.on('close', (code) => {
        if (signal.aborted) {
          settle(new Error('cancelled'));
          return;
        }
        settle(
          code === 0
            ? undefined
            : new Error(
                (fatalLine || lastLine).trim() ||
                  `git clone exited with ${code}`,
              ),
        );
      });
    });
  },
};

// 【補足】clone 先パスの検証と展開。空・長すぎ・制御文字入りを拒否し、`~` / `~/` / `~\` を
// ホームディレクトリに展開したうえで、絶対パスであること、ルート（/）でないことを確認する。
// 相対パスは「デーモンのカレントディレクトリ基準」と曖昧になるため受け付けない。
function expandCloneTarget(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw requestError(400, 'invalid_target', 'Target path is empty');
  }
  if (trimmed.length > MAX_WORKSPACE_PATH_LENGTH) {
    throw requestError(400, 'invalid_target', 'Target path is too long');
  }
  if (hasControlCharacters(trimmed)) {
    throw requestError(
      400,
      'invalid_target',
      'Target path contains control characters',
    );
  }
  const expanded =
    trimmed === '~'
      ? homedir()
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(homedir(), trimmed.slice(2))
        : trimmed;
  if (!isAbsolute(expanded)) {
    throw requestError(400, 'invalid_target', 'Target path must be absolute');
  }
  const target = resolve(expanded);
  if (target === resolve('/')) {
    throw requestError(
      400,
      'invalid_target',
      'Target path must name a new directory',
    );
  }
  return target;
}

/**
 * Validates the target's parent and claims the target with a non-recursive
 * mkdir, so two requests cannot clone into the same path.
 *
 * 日本語
 * ターゲットの親ディレクトリを検証し、再帰しない mkdir でターゲットを確保（claim）する。
 * これにより 2 つの要求が同じパスへ clone することはできない。
 *
 * 【補足】手順:
 * 1. 親ディレクトリが存在し、ディレクトリで、書き込み・実行可能かを確認。
 * 2. 親を realpath で正規化（シンボリックリンク解決）し、ターゲットの正規パスを作る。
 * 3. ルート側の validateTarget で登録済み/予約済み/入れ子の衝突を確認。
 * 4. reserveTarget で予約してから、lstat で未存在を確認し mkdir する
 *    （mkdir は既存なら EEXIST で失敗するので、これが原子的な排他になる）。
 * 5. 最終的な正規パスを返す。途中で失敗したら予約を解除して例外を投げ直す。
 */
export async function claimCloneTarget(
  absoluteTarget: string,
  validateTarget?: (canonicalTarget: string) => TargetRejection | undefined,
  reserveTarget?: (canonicalTarget: string) => void,
  releaseTarget?: (canonicalTarget: string) => void,
  resolveTarget: (target: string) => Promise<string> = realpath,
): Promise<string> {
  const parent = dirname(absoluteTarget);
  let parentStats;
  try {
    parentStats = await stat(parent);
  } catch {
    throw requestError(400, 'invalid_target', 'Target parent does not exist');
  }
  if (!parentStats.isDirectory()) {
    throw requestError(
      400,
      'invalid_target',
      'Target parent is not a directory',
    );
  }
  try {
    await access(parent, fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw requestError(400, 'invalid_target', 'Target parent is not writable');
  }
  let canonicalParent: string;
  try {
    canonicalParent = await realpath(parent);
  } catch {
    throw requestError(
      400,
      'invalid_target',
      'Target parent is not accessible',
    );
  }
  const target = join(canonicalParent, basename(absoluteTarget));
  const rejection = validateTarget?.(target);
  if (rejection) {
    throw requestError(rejection.status, rejection.code, rejection.message);
  }
  // mkdir exposes the directory to concurrent registration; the claim still
  // awaits the existence check and the final realpath afterwards. Reserve
  // before mkdir so registration can never admit the target in that window.
  // mkdir するとディレクトリが並行するワークスペース登録から見えるようになるが、確保処理は
  // その後も存在確認と最終的な realpath を await する。mkdir より前に予約しておくことで、
  // その隙間に登録がターゲットを受け入れてしまうことを決して起こさない。
  reserveTarget?.(target);
  try {
    try {
      await lstat(target);
      throw requestError(409, 'target_exists', 'Target path already exists');
    } catch (error) {
      if (error instanceof GitCloneRequestError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw requestError(
          400,
          'invalid_target',
          'Target path is not accessible',
        );
      }
    }
    try {
      await mkdir(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw requestError(409, 'target_exists', 'Target path already exists');
      }
      throw requestError(400, 'invalid_target', 'Failed to create target path');
    }
    return await resolveTarget(target);
  } catch (error) {
    releaseTarget?.(target);
    throw error;
  }
}

// 【補足】ユーザーによる中断を表すエラー。name で識別する（isAbort() 参照）。
function abortError(): Error {
  const error = new Error('cancelled');
  error.name = 'GitCloneCancelledError';
  return error;
}

// 【補足】クローナーを生成するファクトリー関数。状態（jobs, sealed）はクロージャ内に閉じ込められ、
// 返すオブジェクトのメソッドからのみ操作される（Java ならフィールドを private にしたクラスに相当）。
// serve/server.ts から 1 回呼ばれる。
export function createWorkspaceGitCloner(
  options: ClonerOptions = {},
): WorkspaceGitCloner {
  const runner = options.runner ?? spawnGitClone;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  const maxRunning = options.maxRunning ?? DEFAULT_MAX_RUNNING;
  const maxRetained = options.maxRetained ?? DEFAULT_MAX_RETAINED;
  const now = options.now ?? Date.now;
  const createJobId = options.createJobId ?? (() => randomUUID());
  const resolveCwd = options.resolveCwd ?? ((target) => realpath(target));
  const resolveClaimedTarget =
    options.resolveClaimedTarget ?? ((target) => realpath(target));
  const jobs = new Map<string, CloneJob>();
  let sealed = false;

  const runningCount = (): number => {
    let count = 0;
    for (const job of jobs.values()) {
      if (job.snapshot.status === 'running') count++;
    }
    return count;
  };
  // 【補足】保持期間（retentionMs）を過ぎた終了済みジョブを削除する。get/cancel/start の度に呼ぶ
  // 遅延掃除方式（定期タイマーを持たない）。
  const prune = (): void => {
    const expired: string[] = [];
    for (const [jobId, job] of jobs) {
      if (job.snapshot.status === 'running') continue;
      const finishedAt = job.snapshot.finishedAt ?? job.snapshot.startedAt;
      if (now() - finishedAt >= retentionMs) expired.push(jobId);
    }
    for (const jobId of expired) jobs.delete(jobId);
  };
  // 【補足】Map は挿入順に列挙されるので、最初に見つかった終了済みジョブは、終了済みの中で最も早く
  // 開始（登録）されたもの（終了時刻順ではない）。
  const removeOldestFinished = (): boolean => {
    for (const [jobId, job] of jobs) {
      if (job.snapshot.status === 'running') continue;
      jobs.delete(jobId);
      return true;
    }
    return false;
  };
  const isAbort = (error: unknown): boolean =>
    error instanceof Error && error.name === 'GitCloneCancelledError';

  // 【補足】ジョブ開始の流れ:
  // 1. 終了処理中（sealed）や同時実行上限なら拒否。
  // 2. URL を検証し、認証情報を分離（制御文字入りの認証情報は拒否）。
  // 3. ターゲットパスを展開・確保（mkdir）。await 中に状況が変わりうるので、
  //    sealed と同時実行数を再確認し、駄目なら作ったディレクトリを削除して予約解除。
  // 4. 保持上限を超えるなら古い終了済みジョブを追い出す。それでも空かなければ拒否。
  // 5. ジョブを登録し、タイムアウトタイマーを設定して、clone 本体を非同期に開始（await しない）。
  // 6. jobId を即座に返す。
  const start = async (
    request: GitCloneRequest,
  ): Promise<{ jobId: string }> => {
    if (sealed) {
      throw requestError(
        503,
        'daemon_shutting_down',
        'Daemon is shutting down',
      );
    }
    prune();
    if (runningCount() >= maxRunning) {
      throw requestError(
        409,
        'clone_limit_reached',
        'Too many workspace clones are running',
      );
    }
    const normalizedUrl = normalizeGitCloneUrl(request.url);
    const { url, credentials } = extractGitCredentials(normalizedUrl);
    // A decoded newline would split the helper's credential-protocol lines;
    // reject here, after `extractGitCredentials` has parsed the URL, because
    // its own catch turns every throw into the raw (credential-bearing) URL.
    // デコードされた改行は、ヘルパーが出力する認証プロトコルの行を分断してしまう。
    // `extractGitCredentials` が URL を解析した後のここで拒否する。あちらの catch は
    // あらゆる throw を生の（認証情報付きの）URL を返す扱いに変えてしまうため。
    // 【補足】例: パスワードに %0A（改行）を含めると、`password=x\nprotocol=...` のように
    // 余計な行を注入できてしまう。
    if (
      credentials &&
      (hasControlCharacters(credentials.username) ||
        hasControlCharacters(credentials.password))
    ) {
      throw requestError(
        400,
        'invalid_url',
        'Git URL credentials contain control characters',
      );
    }
    const target = expandCloneTarget(request.target);
    const claimed = await claimCloneTarget(
      target,
      request.validateTarget,
      request.reserveTarget,
      request.releaseTarget,
      resolveClaimedTarget,
    );
    if (sealed) {
      await rm(claimed, { recursive: true, force: true }).catch(
        () => undefined,
      );
      request.releaseTarget?.(claimed);
      throw requestError(
        503,
        'daemon_shutting_down',
        'Daemon is shutting down',
      );
    }
    // The pre-claim check can go stale while the target claim awaits, so the
    // authoritative concurrency check runs again before the job exists. The
    // window between this check and `jobs.set` is synchronous.
    // 確保前のチェックはターゲット確保を await している間に古くなりうるので、ジョブを作る前に
    // 正式な同時実行数チェックをもう一度行う。このチェックから `jobs.set` までの間は同期処理
    // （await を挟まない）なので、他のリクエストが割り込むことはない。
    if (runningCount() >= maxRunning) {
      await rm(claimed, { recursive: true, force: true }).catch(
        () => undefined,
      );
      request.releaseTarget?.(claimed);
      throw requestError(
        409,
        'clone_limit_reached',
        'Too many workspace clones are running',
      );
    }
    while (jobs.size >= maxRetained && removeOldestFinished()) {
      // Evict one finished job per iteration.
      // 1 回の繰り返しにつき終了済みジョブを 1 つ追い出す。
    }
    if (jobs.size >= maxRetained) {
      await rm(claimed, { recursive: true, force: true }).catch(
        () => undefined,
      );
      request.releaseTarget?.(claimed);
      throw requestError(
        409,
        'clone_limit_reached',
        'Too many workspace clones are running',
      );
    }

    const jobId = createJobId();
    const controller = new AbortController();
    const snapshot: GitCloneJobSnapshot = {
      jobId,
      status: 'running',
      startedAt: now(),
    };
    // The target was reserved inside claimCloneTarget, before mkdir exposed
    // it to a concurrent registration.
    // ターゲットは claimCloneTarget 内で、mkdir によって並行する登録から見えるようになる前に
    // 予約済みである。
    // 【補足】settled は仮の値で登録し、直後に実際のジョブ本体の Promise で置き換える。
    jobs.set(jobId, { snapshot, controller, settled: Promise.resolve() });
    const job = jobs.get(jobId)!;

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    // 【補足】即時実行の async 関数（IIFE）でジョブ本体を走らせ、その Promise を settled に保存する。
    // - 成功: 正規パスを解決して cwd に設定し、status を succeeded に。
    // - 失敗/中断: clone 先ディレクトリを削除し、タイムアウトなら clone_timeout、ユーザー中断なら
    //   cancelled（error なし）、それ以外は浄化したメッセージで clone_failed とする。
    // - finally: タイマー解除、終了時刻設定、予約解除（どの経路でも必ず実行）。
    job.settled = (async () => {
      try {
        await runner.run({
          url,
          credentials,
          target: claimed,
          signal: controller.signal,
          onProgress: (line) => {
            const message = sanitizeGitCloneMessage(line, url);
            const percent = parsePercent(message);
            const current = job.snapshot.percent;
            // git reports some phases from 0% again (remote counting, then
            // receiving); keep the bar at the running maximum so it never
            // jumps backwards.
            // git は一部のフェーズで 0% から報告し直す（リモートのカウント、次に受信）。
            // 進捗バーが後戻りしないよう、これまでの最大値を維持する。
            const movesForward =
              percent !== undefined &&
              (current === undefined || percent >= current);
            if (message.length > 0) job.snapshot.message = message;
            if (movesForward) job.snapshot.percent = percent;
          },
        });
        if (controller.signal.aborted) throw abortError();
        // Resolve the result before publishing the terminal state: a reader
        // must never observe `succeeded` without the `cwd` it registers.
        // 終了状態を公開する前に結果を解決する: 読み手が、登録に使う `cwd` 無しで
        // `succeeded` を目にすることがあってはならない。
        const cwd = await resolveCwd(claimed).catch(() => claimed);
        job.snapshot.cwd = cwd;
        job.snapshot.percent = 100;
        job.snapshot.status = 'succeeded';
        delete job.snapshot.message;
      } catch (error) {
        const nextError = timedOut
          ? { code: 'clone_timeout', message: 'git clone timed out' }
          : controller.signal.aborted || isAbort(error)
            ? undefined
            : {
                code: 'clone_failed',
                message: sanitizeGitCloneMessage(
                  error instanceof Error ? error.message : String(error),
                  url,
                ),
              };
        await rm(claimed, { recursive: true, force: true }).catch(
          () => undefined,
        );
        job.snapshot.status = nextError ? 'failed' : 'cancelled';
        if (nextError) job.snapshot.error = nextError;
      } finally {
        clearTimeout(timeout);
        job.snapshot.finishedAt = now();
        if (job.snapshot.status === 'running') {
          job.snapshot.status = 'cancelled';
        }
        request.releaseTarget?.(claimed);
      }
    })();

    return { jobId };
  };

  // 【補足】公開 API の実体。get はスナップショットオブジェクトの参照をそのまま返すので、
  // ジョブ本体による更新（進捗など）は次回の get で見える。
  return {
    start,
    get(jobId) {
      prune();
      return jobs.get(jobId)?.snapshot;
    },
    async cancel(jobId) {
      prune();
      const job = jobs.get(jobId);
      if (!job) return undefined;
      if (job.snapshot.status === 'running') {
        job.controller.abort();
        await job.settled;
      }
      return job.snapshot;
    },
    async sealAndWait() {
      sealed = true;
      const running = [...jobs.values()].filter(
        (job) => job.snapshot.status === 'running',
      );
      for (const job of running) job.controller.abort();
      await Promise.all(running.map((job) => job.settled));
    },
  };
}
