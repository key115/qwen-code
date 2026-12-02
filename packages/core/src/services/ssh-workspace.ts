/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SSH 越しのリモートワークスペース（ssh://[user@]host[:port]/path）を扱う
// クライアント実装。ローカルの `ssh` コマンドを子プロセスとして起動し、リモートで Python スクリプト
// （ssh-workspace-script.ts の SSH_WORKSPACE_SCRIPT）を `python3 -c` で実行して、JSON で
// ファイル操作（list/glob/grep/read/write 等）やシェルコマンド実行を依頼する。
// - URL の解析/整形: parseSshWorkspaceUrl() / formatSshWorkspaceUrl()（packages/cli/src/serve/ssh-workspace-store.ts から利用）
// - 通信本体: SshWorkspaceClient（packages/cli/src/serve/fs/ssh-workspace-file-system.ts や
//   packages/core/src/services/ssh-execution-environment.ts から利用）
// セキュリティ上の要点: ホスト名・パスの厳格な検証、シェル引数のクォート、パスワード付き URL の拒否、
// BatchMode/StrictHostKeyChecking による非対話・既知ホストのみ接続、出力サイズとタイムアウトの上限。
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { isIP } from 'node:net';
import { posix } from 'node:path';
import { SSH_WORKSPACE_SCRIPT } from './ssh-workspace-script.js';
import { getQwenIgnoreFileNames } from '../utils/qwenIgnoreParser.js';

// 【補足】SSH ワークスペースの接続先。host は "user@hostname" または "hostname"、
// port は省略可（ssh の既定 22 を使う）、directory はリモート側の絶対パス。
export interface SshWorkspace {
  host: string;
  port?: number;
  directory: string;
}

// 【補足】SSH ワークスペース関連のエラー。code（'invalid_workspace'、'timeout'、'cancelled' など）で
// 種類を判別できるようにしている。`readonly code` はコンストラクタ引数をそのままフィールドにする
// TypeScript のパラメータプロパティ構文。
export class SshWorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SshWorkspaceError';
  }
}

// 【補足】制御文字（コード 0〜31 と DEL=127）を含むかを判定する。改行などを混ぜたコマンド注入や
// ログ偽装を防ぐための入力検証に使う。
function containsControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

// 【補足】接続先の妥当性を検証し、不正なら SshWorkspaceError('invalid_workspace') を投げる。
// - host: '@' は高々 1 つ、512 文字以内。ユーザー名は英数字/_ で始まる [A-Za-z0-9_.-]。
//   ホスト名は英数字で始まる [A-Za-z0-9_.-] か IPv6 アドレス。先頭が '-' のホスト名を禁止することで
//   ssh のオプションとして解釈される（例: "-oProxyCommand=..."）攻撃を防ぐ。
// - port: 1〜65535 の整数。
// - directory: '/' で始まる絶対パス、4096 文字以内、制御文字なし。
// `parts.at(-1)!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。
function validateWorkspace(workspace: SshWorkspace): void {
  const parts = workspace.host.split('@');
  const hostname = parts.at(-1)!;
  if (
    parts.length > 2 ||
    workspace.host.length > 512 ||
    (parts.length === 2 && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(parts[0]!)) ||
    (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(hostname) && isIP(hostname) !== 6)
  ) {
    throw new SshWorkspaceError('invalid_workspace', 'Invalid SSH host.');
  }
  if (
    workspace.port !== undefined &&
    (!Number.isInteger(workspace.port) ||
      workspace.port < 1 ||
      workspace.port > 65535)
  ) {
    throw new SshWorkspaceError('invalid_workspace', 'Invalid SSH port.');
  }
  if (
    !workspace.directory.startsWith('/') ||
    workspace.directory.length > 4096 ||
    containsControlCharacter(workspace.directory)
  ) {
    throw new SshWorkspaceError(
      'invalid_workspace',
      'SSH workspace directory must be an absolute Linux path without control characters.',
    );
  }
}

// 【補足】"ssh://[user@]host[:port]/absolute/path" 形式の文字列を SshWorkspace に変換する。
// パスワード（user:pass@）、クエリ（?）、フラグメント（#）、空白、制御文字を含む URL は拒否する。
// WHATWG の URL クラスで解析しつつ、URL クラスが正規化して見えなくする部分（userInfo の ':' など）は
// 元の文字列から authority を切り出して直接チェックしている。
// IPv6 の角括弧 [..] は外し、パスは percent デコード後に posix.normalize で正規化する。
// 内部で発生した SshWorkspaceError 以外の例外は、すべて利用者向けの統一メッセージに置き換える。
export function parseSshWorkspaceUrl(value: string): SshWorkspace {
  try {
    if (
      !value.startsWith('ssh://') ||
      containsControlCharacter(value) ||
      value.includes(' ')
    ) {
      throw new Error('Invalid SSH URL.');
    }
    const url = new URL(value);
    const authority = value.slice(6).split('/')[0]!;
    const userInfo = authority.includes('@') ? authority.split('@')[0]! : '';
    if (
      url.protocol !== 'ssh:' ||
      url.password ||
      userInfo.includes(':') ||
      authority.startsWith('@') ||
      value.includes('?') ||
      value.includes('#') ||
      !url.pathname.startsWith('/')
    ) {
      throw new Error(
        'SSH URLs cannot contain passwords, queries or fragments.',
      );
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const workspace: SshWorkspace = {
      host: url.username
        ? `${decodeURIComponent(url.username)}@${hostname}`
        : hostname,
      ...(url.port ? { port: Number(url.port) } : {}),
      directory: posix.normalize(decodeURIComponent(url.pathname)),
    };
    validateWorkspace(workspace);
    return workspace;
  } catch (error) {
    if (error instanceof SshWorkspaceError) throw error;
    throw new SshWorkspaceError(
      'invalid_workspace',
      'Use ssh://[user@]host[:port]/absolute/path without a password, query or fragment.',
    );
  }
}

// 【補足】parseSshWorkspaceUrl() の逆変換。SshWorkspace を正規化された ssh:// URL 文字列にする。
// IPv6 は [..] で囲み、ユーザー名とパスの各セグメントは percent エンコードする。
// ssh-workspace-store.ts では、この URL 文字列のハッシュを接続 ID として使っている。
export function formatSshWorkspaceUrl(workspace: SshWorkspace): string {
  validateWorkspace(workspace);
  const parts = workspace.host.split('@');
  const hostname = parts.at(-1)!;
  const host = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  const user = parts.length === 2 ? `${encodeURIComponent(parts[0]!)}@` : '';
  const port = workspace.port === undefined ? '' : `:${workspace.port}`;
  const directory = posix
    .normalize(workspace.directory)
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  return `ssh://${user}${host}${port}${directory}`;
}

// 【補足】リモートのシェルに渡す引数を POSIX シェルのシングルクォートで安全に囲む。
// 値中の ' は '"'"' （クォートを閉じる → "'" → 再度開く）に置き換える。
// 例: it's → 'it'"'"'s'。NUL 文字はシェル引数に含められないので拒否する。
export function quoteSshArgument(value: string): string {
  if (value.includes('\0')) {
    throw new SshWorkspaceError(
      'invalid_argument',
      'SSH arguments cannot contain NUL.',
    );
  }
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

// 【補足】ssh を起動するためのコマンド名と引数配列を組み立てる（実行はしない）。
// 主なオプションの意図:
// - -T / -tt: 擬似端末（TTY）の割り当てなし / 強制割り当て（tty 引数で切替）
// - BatchMode=yes: パスワード等の対話プロンプトを出さない（鍵認証のみ）
// - StrictHostKeyChecking=yes: known_hosts に無いホストへは接続しない（なりすまし防止）
// - ConnectTimeout / ConnectionAttempts / ServerAlive*: 接続・生存確認のタイムアウト
// - ForwardAgent=no / ClearAllForwardings=yes: エージェント転送・ポート転送を無効化
// - '--': 以降をオプションとして解釈させない
// remoteCommand はリモート側のシェルで解釈される文字列なので、呼び出し側でクォート済みであること。
export function sshCommand(
  workspace: SshWorkspace,
  remoteCommand: string,
  tty = false,
): { file: string; args: string[] } {
  validateWorkspace(workspace);
  if (remoteCommand.includes('\0')) {
    throw new SshWorkspaceError(
      'invalid_argument',
      'SSH commands cannot contain NUL.',
    );
  }
  return {
    file: 'ssh',
    args: [
      tty ? '-tt' : '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ConnectionAttempts=1',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ClearAllForwardings=yes',
      ...(workspace.port === undefined ? [] : ['-p', String(workspace.port)]),
      '--',
      workspace.host,
      remoteCommand,
    ],
  };
}

// 【補足】1 回の要求/応答で送受信できる最大バイト数（32 MiB）と、既定のタイムアウト（30 秒）。
// UNCERTAIN_STATUS は失敗時のエラーメッセージに付け足す文言で、「リモート側のコマンドはまだ実行中か
// 完了しているかもしれず状態は不明。再試行はしていない」と利用者に伝える。
const MAX_TRANSPORT_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const UNCERTAIN_STATUS =
  'The remote command may still be running or may have completed; its status is uncertain. It was not retried.';

// 【補足】execute()/run() のオプション。directory は実行ディレクトリ、signal は中断用 AbortSignal、
// onOutput は出力チャンクを受け取るコールバック（ストリーミング表示用）、timeoutMs は 0 なら無制限。
interface ExecuteOptions {
  directory?: string;
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
  timeoutMs?: number;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

// 【補足】1 つの SSH ワークスペースに対するクライアント。要求ごとに新しい ssh プロセスを起動する
// （常時接続は持たない）。pending には実行中の要求のキャンセル関数を保持し、dispose() で一括中断する。
export class SshWorkspaceClient {
  readonly workspace: SshWorkspace;
  private readonly pending = new Set<() => void>();
  private disposed = false;
  private readonly ignoreFiles: string[];

  constructor(workspace: SshWorkspace, customIgnoreFiles?: readonly string[]) {
    validateWorkspace(workspace);
    // 【補足】list/glob/grep で除外ルールとして使う ignore ファイル名（.qwenignore など）の一覧。
    this.ignoreFiles = getQwenIgnoreFileNames(customIgnoreFiles);
    // 【補足】Object.freeze で接続先を不変にする（Java の不変オブジェクトに相当）。
    this.workspace = Object.freeze({
      ...workspace,
      directory: posix.normalize(workspace.directory),
    });
  }

  // 【補足】ファイルシステム系の操作（execute 以外）をリモートへ依頼し、結果を型 T として返す汎用メソッド。
  // ジェネリクス <T> は Java と同様だが、TypeScript では実行時に型検査されないため `as T` は
  // 単なる型の言い張り（キャスト）である点に注意。
  // 手順: run() で実行 → 終了コード確認 → stdout を JSON の封筒 { ok, result, error } として解析 →
  // ok !== true ならリモートのエラーコード/メッセージで SshWorkspaceError を投げる。
  async request<T>(
    operation: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (operation === 'execute') {
      throw new SshWorkspaceError(
        'invalid_operation',
        'Use execute() for shell commands.',
      );
    }
    const result = await this.run(
      operation,
      ['list', 'glob', 'grep'].includes(operation)
        ? { ...params, ignoreFiles: this.ignoreFiles }
        : params,
      { signal },
    );
    if (result.exitCode !== 0) {
      throw new SshWorkspaceError(
        'remote_failed',
        `Remote filesystem request failed (${result.exitCode}): ${result.stderr.slice(0, 2048)}`,
      );
    }
    let envelope: {
      ok?: boolean;
      result?: T;
      error?: { code?: string; message?: string };
    };
    try {
      envelope = JSON.parse(result.stdout) as typeof envelope;
    } catch {
      throw new SshWorkspaceError(
        'invalid_response',
        'The SSH host returned an invalid filesystem response.',
      );
    }
    if (!envelope || envelope.ok !== true) {
      throw new SshWorkspaceError(
        envelope?.error?.code ?? 'remote_failed',
        envelope?.error?.message ?? 'Remote filesystem request failed.',
      );
    }
    return envelope.result as T;
  }

  // 【補足】リモートでシェルコマンドを実行する。stdout/stderr は onOutput に逐次通知され、
  // 最終的に { stdout, stderr, exitCode } で解決する Promise を返す。
  execute(
    command: string,
    options: ExecuteOptions = {},
  ): Promise<CommandResult> {
    if (command.includes('\0')) {
      return Promise.reject(
        new SshWorkspaceError(
          'invalid_argument',
          'Shell commands cannot contain NUL.',
        ),
      );
    }
    return this.run('execute', { command, path: options.directory }, options);
  }

  // 【補足】クライアントを破棄し、実行中のすべての要求をキャンセルする（以降の要求は即失敗）。
  dispose(): void {
    this.disposed = true;
    for (const cancel of this.pending) cancel();
  }

  // 【補足】すべての要求の共通処理。ssh 子プロセスを起動して stdin に JSON 要求を書き込み、
  // stdout/stderr を受け取って CommandResult にまとめる。
  // 1. 破棄済み・中断済み・タイムアウト値が不正・要求が 32 MiB 超なら即 reject。
  // 2. `ssh ... -- host "python3 -c '<script>'"` を spawn（Unix では detached でプロセスグループを作り、
  //    失敗時にグループごと SIGKILL できるようにする）。
  // 3. execute 以外: stdout をそのまま蓄積し、stdin は要求を書いて閉じる（end）。
  //    execute: stdout は改行区切りの JSON フレーム（base64 の出力断片、終了コード、エラー）として逐次解析し、
  //    stdin は開いたままにする（リモート側が stdin の EOF で切断/キャンセルを検知するため）。
  // 4. close イベントで終了コード等を検証し、resolve/reject する。
  // settled フラグで resolve/reject が一度だけ行われることを保証している。
  private run(
    operation: string,
    params: Record<string, unknown>,
    options: ExecuteOptions,
  ): Promise<CommandResult> {
    if (this.disposed || options.signal?.aborted) {
      return Promise.reject(
        new SshWorkspaceError(
          'cancelled',
          'SSH request was cancelled before starting.',
        ),
      );
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > 2_147_483_647
    ) {
      return Promise.reject(
        new SshWorkspaceError(
          'invalid_argument',
          'SSH timeout must be an integer between 0 and 2147483647 milliseconds.',
        ),
      );
    }
    const input = JSON.stringify({
      root: this.workspace.directory,
      operation,
      params,
      ...(operation === 'execute' ? { watchStdin: true } : {}),
    });
    if (Buffer.byteLength(input) > MAX_TRANSPORT_BYTES) {
      return Promise.reject(
        new SshWorkspaceError(
          'too_large',
          'SSH request exceeds the 32 MiB limit.',
        ),
      );
    }
    const launch = sshCommand(
      this.workspace,
      `python3 -c ${quoteSshArgument(SSH_WORKSPACE_SCRIPT)}`,
    );
    return new Promise((resolve, reject) => {
      const child = spawn(launch.file, launch.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      let settled = false;
      let size = 0;
      let stdout = '';
      let stderr = '';
      let frames = '';
      let remoteExitCode: number | undefined;
      let remoteError: { code: string; message: string } | undefined;
      let sendError: Error | undefined;
      // 【補足】base64 でバイト列として届く出力を UTF-8 文字列に戻すデコーダ。StringDecoder は
      // マルチバイト文字がフレームの境界で分断されても、次のチャンクと合わせて正しく復元する。
      const decoders = {
        stdout: new StringDecoder('utf8'),
        stderr: new StringDecoder('utf8'),
      };
      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', cancel);
        this.pending.delete(cancel);
      };
      // 【補足】失敗処理。まだ ssh プロセスが生きていれば SIGKILL で止める。Unix では負の PID
      // （-child.pid）を指定してプロセスグループ全体を kill し、失敗したら子プロセスだけを kill する。
      const fail = (code: string, message: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (child.exitCode === null && child.signalCode === null) {
          if (process.platform !== 'win32' && child.pid) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          } else {
            child.kill('SIGKILL');
          }
        }
        reject(new SshWorkspaceError(code, `${message} ${UNCERTAIN_STATUS}`));
      };
      const cancel = () => fail('cancelled', 'SSH request was cancelled.');
      const timer =
        timeoutMs === 0
          ? undefined
          : setTimeout(
              () => fail('timeout', 'SSH request timed out.'),
              timeoutMs,
            );
      this.pending.add(cancel);
      options.signal?.addEventListener('abort', cancel, { once: true });
      const append = (chunk: string, stream: 'stdout' | 'stderr') => {
        if (stream === 'stdout') stdout += chunk;
        else stderr += chunk;
        options.onOutput?.(chunk);
      };
      // 【補足】ssh から受け取ったチャンクの処理。累計サイズが上限を超えたら打ち切る。
      // execute の stdout は "1 行 = 1 JSON フレーム" のプロトコル:
      //   { stream: 'stdout'|'stderr', data: <base64> }  … 出力の断片
      //   { ok: true, result: { exitCode: 0..255 } }      … 正常終了（最後のフレーム）
      //   { ok: false, error: { code, message } }         … リモート側のエラー（最後のフレーム）
      // 終了フレームの後にさらにフレームが来た場合や形式不正は invalid_response として失敗させる。
      const receive = (chunk: string, stream: 'stdout' | 'stderr') => {
        if (settled) return;
        size += Buffer.byteLength(chunk);
        if (size > MAX_TRANSPORT_BYTES) {
          fail('output_limit', 'SSH output exceeded the 32 MiB limit.');
          return;
        }
        try {
          if (operation !== 'execute' || stream === 'stderr') {
            append(chunk, stream);
            return;
          }
          frames += chunk;
          let end: number;
          while ((end = frames.indexOf('\n')) !== -1) {
            const frame = JSON.parse(frames.slice(0, end)) as {
              stream?: 'stdout' | 'stderr';
              data?: string;
              ok?: boolean;
              result?: { exitCode?: number };
              error?: { code: string; message: string };
            };
            frames = frames.slice(end + 1);
            if (remoteExitCode !== undefined || remoteError)
              throw new Error('Unexpected trailing frame.');
            if (
              (frame.stream === 'stdout' || frame.stream === 'stderr') &&
              typeof frame.data === 'string'
            ) {
              append(
                decoders[frame.stream].write(Buffer.from(frame.data, 'base64')),
                frame.stream,
              );
            } else if (
              frame.ok === true &&
              Number.isInteger(frame.result?.exitCode) &&
              frame.result!.exitCode! >= 0 &&
              frame.result!.exitCode! <= 255
            ) {
              remoteExitCode = frame.result!.exitCode!;
            } else if (
              frame.ok === false &&
              typeof frame.error?.code === 'string' &&
              typeof frame.error.message === 'string'
            ) {
              remoteError = frame.error;
            } else throw new Error('Invalid execution frame.');
          }
        } catch {
          fail(
            'invalid_response',
            'The SSH host returned an invalid execution response or output handling failed.',
          );
        }
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => receive(chunk, 'stdout'));
      child.stderr.on('data', (chunk: string) => receive(chunk, 'stderr'));
      child.on('error', (error) =>
        fail('ssh_failed', `Could not start SSH: ${error.message}`),
      );
      // 【補足】stdin への書き込みエラー（接続断など）は即失敗にせず記録だけし、close 時に判定する。
      child.stdin.on('error', (error: Error) => {
        sendError = error;
      });
      // 【補足】プロセス終了時の判定。ssh 自体の失敗（終了コード 255、シグナル終了、stdin 書き込み失敗）は
      // ssh_failed。execute では終了フレームが無い・未処理のフレームが残っている場合も失敗とする。
      // 成功時の exitCode は execute ならリモートのコマンドの終了コード、それ以外は ssh の終了コード。
      child.on('close', (code, signal) => {
        if (settled) return;
        if (code === null || code === 255 || signal || sendError) {
          fail(
            'ssh_failed',
            `SSH connection failed${stderr ? `: ${stderr.slice(0, 2048)}` : sendError ? `: ${sendError.message}` : '.'}`,
          );
          return;
        }
        if (operation === 'execute') {
          if (remoteError) {
            fail(remoteError.code, remoteError.message);
            return;
          }
          if (code !== 0 || frames || remoteExitCode === undefined) {
            fail(
              'invalid_response',
              'The SSH host did not confirm command completion.',
            );
            return;
          }
          stdout += decoders.stdout.end();
          stderr += decoders.stderr.end();
        }
        settled = true;
        cleanup();
        resolve({ stdout, stderr, exitCode: remoteExitCode ?? code });
      });
      // 【補足】起動中に中断/破棄されていればキャンセル。そうでなければ要求 JSON を stdin に送る。
      if (options.signal?.aborted || this.disposed) cancel();
      else if (operation === 'execute') child.stdin.write(`${input}\n`);
      else child.stdin.end(input);
    });
  }
}
