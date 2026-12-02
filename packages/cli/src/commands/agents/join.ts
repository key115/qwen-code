/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen agents join <link>`: make the running local `qwen serve` join a
 * coordinator as an Agent Host, without restarting it. It calls the daemon's
 * own `POST /workspaces/<cwd>/agent/hosts/connect`; the daemon enrolls,
 * remembers the connection and reconnects after restarts. When it cannot
 * save the connection it still joins, and this says it will not reconnect.
 */
// qwen agents join <link> は実行中のローカルの qwen serve を再起動せず、Agent Host としてコーディネーターに参加させる。
// デーモン自身の POST /workspaces/<cwd>/agent/hosts/connect を呼ぶと、デーモンが登録と接続情報の保存を行い、再起動後も再接続する。
// 保存に失敗しても今回は参加し、再接続できないことを伝える。

// 【補足】このファイルの役割: `qwen agents join <link>` サブコマンドの実装（HTTP クライアント側）。
// - コマンド登録: ../agents.ts が joinCommand を `qwen agents` の配下に登録する。
// - 参加リンクの解析は ../../serve/agent-host-join.ts の parseJoinLink()（serverUrl と workspaceId を取り出す）。
// - 実際の登録・接続・保存はローカルデーモン（qwen serve）側の /agent/hosts/connect ルートが行い、
//   このコマンドはそこへ POST して結果を人に分かる文章で表示するだけ。
// - 登録用トークン（enrollment token）は秘密情報なので、環境変数か、画面に表示しない TTY 入力で受け取る。
// 失敗時のメッセージは「要求がデーモンに届いたか分からない」ケースを特に丁寧に扱う
// （トークンが使い捨てで、安易な再実行が拒否されうるため）。
import type { CommandModule } from 'yargs';
import { parseJoinLink } from '../../serve/agent-host-join.js';
import {
  QWEN_DAEMON_TOKEN_ENV,
  QWEN_DAEMON_URL_ENV,
  QWEN_SERVER_TOKEN_ENV,
} from '../../serve/channel-worker-env.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';

// 【補足】ローカルデーモンの既定 URL（ループバックの 4170 番ポート）と、登録用トークンを渡す環境変数名。
export const DEFAULT_DAEMON_URL = 'http://127.0.0.1:4170';
export const ENROLLMENT_TOKEN_ENV = 'QWEN_AGENT_HOST_ENROLLMENT_TOKEN';

/**
 * Whether a request that failed may still have reached the daemon: it timed
 * out, or the connection dropped after it was sent. A refused connection
 * did not.
 */
// 失敗した要求がデーモンに届いた可能性を判定する。
// タイムアウトや送信後の切断では届いている可能性があり、接続を拒否された場合は届いていない。

// 【補足】fetch の失敗理由で判定する。AbortSignal.timeout による中断は name が 'TimeoutError'。
// Node の fetch（undici）はソケット系エラーを error.cause.code に入れるので、そこを `?.` で安全に読む。
// ECONNREFUSED（接続拒否）は「届いていない」ので false になる。
function mayHaveReachedDaemon(error: unknown): boolean {
  if ((error as Error | undefined)?.name === 'TimeoutError') return true;
  const code = (error as { cause?: { code?: string } } | undefined)?.cause
    ?.code;
  return code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET';
}

/**
 * `answered`: an answer arrived without the connection failing under it,
 * but it is not one a join gives (not JSON, or without `connected`).
 */
// answered は接続が切れずに応答を受け取ったものの、その内容が参加処理の応答形式に合わない場合を表す。
// JSON 以外や connected フィールドがない場合が該当する。
function mayStillComplete(baseUrl: string, answered = false): string {
  // No usable answer arrived, so whether the daemon recorded this join's
  // token is unknowable here — name the two branches instead of promising
  // the rerun goes on. On a released daemon it does not: a token-bearing
  // rerun aborts the live connection and is then refused, while a new
  // token re-enrolls.
  // 有効な応答が届かず、今回のトークンがデーモンに記録されたかは判断できない。
  // 再実行で続行できると約束せず、二通りの結果を案内する。
  // リリース済みのデーモンでは使用済みのトークンで再実行すると現在の接続を切ってから拒否し、新しいトークンを使うと改めて登録する。
  return `The daemon at ${baseUrl} ${answered ? 'answered without confirming the join' : 'did not finish answering'}; the join may still complete. Check its log before trying again: if the daemon recorded this join's token, the same command again goes on with it; one it refuses needs a new token.`;
}

// 【補足】yargs が解析したコマンド引数。ハイフン付きのオプション名はそのままキーになるので
// 'daemon-url' のように引用符付きのプロパティ名で定義している。
export interface JoinArgs {
  link: string;
  'daemon-url'?: string;
  token?: string;
  workspace?: string;
  'allow-http'?: boolean;
}

// 【補足】runAgentsJoin の外部依存（fetch・環境変数・カレントディレクトリ・入出力）をまとめたもの。
// テスト（./join.test.ts）でモックに差し替えるための依存性注入（DI）。本番値は下の joinCommand.handler で渡す。
export interface JoinDeps {
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Asks for the enrollment token; undefined when nobody can answer. */
  // 登録用のトークンを尋ねる。
  // 入力を受け付けられない場合は undefined。
  promptToken: () => Promise<string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** The parts of a TTY stdin a hidden prompt uses. */
// 非表示入力のプロンプトで使う TTY 標準入力の機能。
export interface HiddenInput {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (raw: boolean) => unknown;
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/**
 * Reads one line from a TTY without echoing it (raw mode, restored after).
 * Enter or Ctrl+D ends the line, Backspace edits it, Ctrl+C cancels
 * (undefined). Undefined as well when `input` is not a TTY.
 */
// TTY の入力を表示せずに1行読み取る。
// 読み取り中は raw モードを使い、終了後に戻す。
// Enter または Ctrl+D で確定し、Backspace で修正する。
// Ctrl+C で取り消した場合と input が TTY でない場合は undefined を返す。
export function readHiddenLine(
  question: string,
  input: HiddenInput,
  write: (text: string) => void,
): Promise<string | undefined> {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    return Promise.resolve(undefined);
  }
  const wasRaw = input.isRaw === true;
  input.setRawMode(true);
  write(question);

  // 【補足】raw モードではキー入力が 1 文字ずつ（エコーなしで）届くので、自前で行編集を行う。
  // onData は小さな状態機械（state machine）で、escape 変数がエスケープシーケンスの読み取り途中かを表す。
  // 制御文字の意味: \r/\n=Enter、\u0004=Ctrl+D、\u0003=Ctrl+C、\u007f/\b=Backspace、\u001b=ESC。
  // Backspace は `[...line]` でコードポイント単位に分割してから末尾を削るので、絵文字などのサロゲートペアも壊さない。
  // finish では必ずリスナーを外し、raw モードを元に戻し、stdin を pause してプロセス終了を妨げないようにする。
  return new Promise<string | undefined>((resolve) => {
    let line = '';
    // Escape sequences (arrow keys, bracketed paste markers, mouse reports)
    // are consumed whole: after ESC, a CSI runs to its final byte (@ to ~)
    // and an SS3 to its one following byte. Dropping only the ESC byte would
    // append the printable tail ("[A", "[200~") to the token.
    // 矢印キー、ブラケットペーストのマーカー、マウスの通知など、エスケープシーケンスは丸ごと読み取る。
    // ESC の後、CSI は終端バイト（@ から ~）まで、SS3 はその次の1バイトまで進める。
    // ESC だけを捨てると、残りの「[A」や「[200~」がトークンに混入する。
    let escape: 'none' | 'esc' | 'csi' | 'ss3' = 'none';
    const finish = (answer: string | undefined) => {
      input.off('data', onData);
      input.setRawMode?.(wasRaw);
      input.pause();
      write('\n');
      resolve(answer);
    };
    const onData = (chunk: Buffer | string) => {
      for (const char of chunk.toString('utf8')) {
        if (escape === 'esc') {
          escape = char === '[' ? 'csi' : char === 'O' ? 'ss3' : 'none';
          continue;
        }
        if (escape === 'csi') {
          if (char >= '@' && char <= '~') escape = 'none';
          continue;
        }
        if (escape === 'ss3') {
          escape = 'none';
          continue;
        }
        switch (char) {
          case '\u001b':
            escape = 'esc';
            break;
          case '\r':
          case '\n':
          case '\u0004':
            finish(line);
            return;
          case '\u0003':
            finish(undefined);
            return;
          case '\u007f':
          case '\b':
            line = [...line].slice(0, -1).join('');
            break;
          default:
            // Other control bytes are not part of a token.
            // ほかの制御バイトもトークンには含めない。
            if (char >= ' ') line += char;
        }
      }
    };
    input.on('data', onData);
    input.resume();
  });
}

// 【補足】本番用のトークン入力。質問文は stderr に書く（stdout を汚さず、パイプ時の出力と混ざらないように）。
// TTY でなければ readHiddenLine が undefined を返し、呼び出し側が環境変数の設定を案内する。
async function promptTokenFromTty(): Promise<string | undefined> {
  const answer = await readHiddenLine(
    'Enrollment token (from the join dialog, not shown): ',
    process.stdin,
    (text) => process.stderr.write(text),
  );
  return answer?.trim();
}

/** Returns the process exit code. */
// プロセスの終了コードを返す。
// 【補足】処理の流れ:
// 1. 参加リンクを解析（失敗なら使い方を表示して 1）。
// 2. 登録用トークンを環境変数 → TTY 入力の順で取得（無ければ 1）。
// 3. 接続先デーモン URL（--daemon-url → 環境変数 → 既定値）、デーモン認証用トークン（--token → 環境変数 2 種）、
//    対象ワークスペース（--workspace → cwd）を決める。`||` は空文字も未指定扱い、`??` は null/undefined だけを未指定扱いにする違いに注意。
// 4. POST /workspaces/<ワークスペース>/agent/hosts/connect を 90 秒タイムアウトで送る。redirect: 'error' でリダイレクトを拒否し、
//    Bearer トークンが別ホストへ送られる事態を防ぐ【推測】。
// 5. 応答を解釈し、成功・失敗・不明の 3 通りでメッセージと終了コードを決める。
export async function runAgentsJoin(
  argv: JoinArgs,
  deps: JoinDeps,
): Promise<number> {
  let target: { serverUrl: string; workspaceId: string };
  try {
    target = parseJoinLink(argv.link);
  } catch {
    deps.err(
      'qwen agents join expects the link shown by the coordinator, like https://host:4170/join/<workspace>.',
    );
    return 1;
  }
  const enrollmentToken =
    deps.env[ENROLLMENT_TOKEN_ENV]?.trim() || (await deps.promptToken());
  if (!enrollmentToken) {
    deps.err(
      `Set ${ENROLLMENT_TOKEN_ENV} to the enrollment token shown with the link.`,
    );
    return 1;
  }
  const baseUrl = (
    argv['daemon-url'] ||
    deps.env[QWEN_DAEMON_URL_ENV] ||
    DEFAULT_DAEMON_URL
  ).replace(/\/+$/, '');
  const daemonToken =
    argv.token ??
    deps.env[QWEN_SERVER_TOKEN_ENV] ??
    deps.env[QWEN_DAEMON_TOKEN_ENV];
  const workspace = argv.workspace || deps.cwd;
  const url = `${baseUrl}/workspaces/${encodeURIComponent(workspace)}/agent/hosts/connect`;
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(daemonToken ? { authorization: `Bearer ${daemonToken}` } : {}),
      },
      body: JSON.stringify({
        serverUrl: target.serverUrl,
        workspaceId: target.workspaceId,
        enrollmentToken,
        allowHttp: argv['allow-http'] === true,
      }),
      redirect: 'error',
      // The daemon probes its programs, enrolls and sends up to three
      // heartbeats (each bounded at 10 s), saves the connection, which can
      // wait about 13.5 s for its lock, and probes its programs again.
      // デーモンは利用するプログラムを確認し、登録して最大3回のハートビートを送る（各回の上限は10秒）。
      // 接続の保存ではロックを約13.5秒待つ場合があり、保存後にプログラムを再確認する。
      signal: AbortSignal.timeout(90_000),
    });
  } catch (error) {
    // The join may still land, and the token may already be spent.
    // 参加処理はまだ成立する可能性があり、トークンはすでに消費されているかもしれない。
    if (mayHaveReachedDaemon(error)) {
      deps.err(mayStillComplete(baseUrl));
      return 1;
    }

    // 【補足】要求が届いていない（接続拒否など）＝デーモンが起動していない。代わりに `qwen serve --join` で
    // 起動時に参加させる方法を案内する。
    deps.err(`No running qwen serve daemon answered at ${baseUrl}.`);
    deps.err(
      `Start one that joins directly instead:\n  ${ENROLLMENT_TOKEN_ENV}=<token> qwen serve --join ${argv.link}${argv['allow-http'] ? ' --agent-host-allow-http' : ''}`,
    );
    return 1;
  }
  let bodyError: unknown;
  // `?? {}`: a proxy may answer JSON `null`.
  // プロキシが JSON の null を返すことがあるので、?? {} で補う。
  const result = ((await response.json().catch((error: unknown) => {
    bodyError = error;
    return {};
  })) ?? {}) as {
    error?: string;
    connected?: boolean;
    saved?: boolean;
    recorded?: boolean;
    saveError?: string;
    providers?: string[];
  };
  // The daemon answers 2xx only once the join went through, with
  // `connected: true`: any other 2xx (cut off, not JSON, or saying nothing
  // of the join) leaves the outcome unknown, not failed.
  // デーモンは参加が成立したときに connected: true を含む 2xx 応答を返す。
  // それ以外の 2xx（途中で切れた応答、JSON 以外、参加結果の記載なし）では成否を判定できない。
  if (response.ok && (bodyError !== undefined || result.connected !== true)) {
    deps.err(
      mayStillComplete(
        baseUrl,
        bodyError === undefined || !mayHaveReachedDaemon(bodyError),
      ),
    );
    return 1;
  }

  // 【補足】ここに来るのは非 2xx 応答。401/403 はローカルデーモンの認証失敗、404 で error 本文が無いのは
  // ワークスペースを扱っていないか、このルートを持たない古いデーモン。それ以外はデーモンのエラー文をそのまま表示する。
  if (!response.ok || !result.connected) {
    if (response.status === 401 || response.status === 403) {
      deps.err(
        `The daemon at ${baseUrl} refused the request; pass --token or set ${QWEN_SERVER_TOKEN_ENV}.`,
      );
    } else if (response.status === 404 && !result.error) {
      deps.err(
        `The daemon at ${baseUrl} does not serve ${workspace} or is too old to join without a restart.`,
      );
    } else {
      deps.err(
        `Join failed (${response.status}): ${result.error ?? 'no detail'}`,
      );
    }
    return 1;
  }
  // An older daemon sends neither `saved` (it always claimed the save) nor
  // `recorded`. Absent means unknown, not recorded: a released daemon aborts
  // the live connection on a token-bearing rerun and then refuses the spent
  // token, so only an explicit `recorded: true` earns the advice.
  // 旧版のデーモンは常に保存済みとしており、saved も recorded も返さない。
  // フィールドがなければ記録の成否は不明。
  // リリース済みのデーモンではトークン付きで再実行すると現在の接続を切ってから使用済みトークンを拒否するので、明示的に recorded: true のときだけ再実行を勧める。
  const saved = result.saved !== false;
  const recorded = result.recorded === true;
  deps.out(
    `Joined ${target.serverUrl} as a runtime for workspace ${target.workspaceId}${
      result.providers?.length
        ? ` (programs: ${result.providers.join(', ')})`
        : ''
    }.${saved ? ' The daemon reconnects after restarts.' : ''}`,
  );
  // Still a successful join: it is connected, and only the reconnect after a
  // restart is lost. The same command again keeps the connection and retries
  // the save, so the warning points at that — but only on `recorded: true`.
  // A re-join whose record write failed, or a daemon that cannot say (an
  // older one), can see the rerun refused, and the advice must not send the
  // operator into it.
  // 接続は成立しており、失われるのは再起動後の再接続だけなので、参加自体は成功として扱う。
  // recorded: true のときは同じコマンドで接続を保ったまま保存をやり直せるため、その方法を案内する。
  // 再参加の記録を書き込めなかった場合や、記録の成否を返さない旧版では、再実行を拒まれる可能性があるため勧めない。
  if (!saved) {
    deps.err(
      `Warning: the daemon could not save this connection, so it will not reconnect after a restart or a workspace reload: ${result.saveError || 'no detail'}${recorded ? '. Run the same command again to save it.' : ''}`,
    );
  }
  return 0;
}

// 【補足】yargs のコマンド定義（CommandModule）。builder で引数を宣言し、handler で本番用の依存を渡して実行する。
// 終了コードは process.exit ではなく process.exitCode に設定し、出力のフラッシュなどを待って自然終了させる。
export const joinCommand: CommandModule<unknown, JoinArgs> = {
  command: 'join <link>',
  describe:
    'Join a coordinator as an Agent Host from the running local qwen serve (no restart)',
  builder: (yargs) =>
    yargs
      .positional('link', {
        type: 'string',
        demandOption: true,
        description: 'The join link shown by the coordinator',
      })
      .option('daemon-url', {
        type: 'string',
        description: `Local daemon base URL (default: $${QWEN_DAEMON_URL_ENV} or ${DEFAULT_DAEMON_URL})`,
      })
      .option('token', {
        type: 'string',
        description: `Local daemon bearer token (default: $${QWEN_SERVER_TOKEN_ENV} or $${QWEN_DAEMON_TOKEN_ENV})`,
      })
      .option('workspace', {
        type: 'string',
        description:
          'Workspace on the local daemon that joins (default: current directory)',
      })
      .option('allow-http', {
        type: 'boolean',
        description:
          'Allow a plain-HTTP coordinator outside loopback (trusted networks only)',
      }),
  handler: async (argv) => {
    const code = await runAgentsJoin(argv, {
      fetch,
      env: process.env,
      cwd: process.cwd(),
      promptToken: promptTokenFromTty,
      out: writeStdoutLine,
      err: writeStderrLine,
    });
    process.exitCode = code;
  },
};
