/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen attach --session <id>` コマンドの実装。
// `qwen serve`（デーモン）で動いている既存セッションに、端末からテキスト専用クライアントとして接続する。
// 処理の流れ:
// 1. ディスカバリーファイル（serve/daemon-discovery.ts）から稼働中デーモンを列挙し、接続先を 1 つ選ぶ。
// 2. ベアラートークンを決め（--token → QWEN_SERVER_TOKEN → 保存済みトークン）、SDK の DaemonClient で接続する。
// 3. 過去のイベント（リプレイ）を表示した後、イベントストリームを購読してアシスタントの出力を端末に流す。
// 4. readline で入力行を受け取り、session.prompt() でデーモンに送る。権限承認は Web Shell 側で行う。
// register-top-level-commands.ts の registerTopLevelCommands() から遅延 import される。

import { commandMetadata } from './command-metadata.js';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import type { CommandModule, Argv } from 'yargs';
import type { DaemonSessionClient, DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  normalizeDaemonEvent,
  sanitizeTerminalText,
} from '@qwen-code/sdk/daemon/ui';
import {
  currentPidNamespace,
  isProcessAlive,
  readDaemonDiscoveries,
  readDaemonToken,
  type DaemonDiscoveryEntry,
  type DaemonDiscoveryRecord,
} from '../serve/daemon-discovery.js';
import {
  listenerIdentityVerified,
  pidResolvableHere,
  processStartMatchesRecord,
  processStartTime,
} from './daemon.js';
import { ignoreBrokenPipe, writeStderrLine } from '../utils/stdioHelpers.js';

interface AttachArgs {
  port?: number;
  session: string;
  token?: string;
  workspace?: string;
}

// 【補足】エラーメッセージを端末に安全に出すための整形。sanitizeTerminalText で制御文字や
// エスケープシーケンスを除いた上で、タブと改行も除いて 1 行に収める（ログ偽装や画面崩れの防止）。
export function formatAttachError(message: string): string {
  return sanitizeTerminalText(message).replace(/[\t\n]/g, '');
}

// 【補足】ディスカバリー記録のデーモンが生存しているかの既定判定。
// 別の PID 名前空間（コンテナ等）で起動された記録はこちらから PID を確認できないので、生存とみなして候補に残す。
// 確認できる場合は、プロセスの生存に加えて起動時刻が記録と一致するか（PID 再利用でないか）も見る。
function defaultAttachRecordAlive(record: DaemonDiscoveryRecord): boolean {
  if (!pidResolvableHere(record, currentPidNamespace())) return true;
  return (
    isProcessAlive(record.pid) &&
    processStartMatchesRecord(record.startedAt, processStartTime(record.pid))
  );
}

// 【補足】接続先デーモンを 1 つに決める。戻り値は record か error のどちらか一方を持つオブジェクトで、
// 例外ではなく値で失敗を返す（呼び出し元 handleAttach() がメッセージを表示して終了コード 1 にする）。
// --port 指定時はそのポートの候補、未指定時は候補がちょうど 1 つのときだけ成功する。
// alive 引数はテストで差し替えるための依存注入（既定値付き引数）。
export function selectAttachRecord(
  entries: readonly DaemonDiscoveryEntry[],
  port: number | undefined,
  alive: (record: DaemonDiscoveryRecord) => boolean = defaultAttachRecordAlive,
): { record?: DaemonDiscoveryRecord; error?: string } {
  const candidates = entries.filter((entry) => alive(entry.record));
  if (port !== undefined) {
    const entry = candidates.find(
      (candidate) => candidate.record.port === port,
    );
    return entry
      ? { record: entry.record }
      : { error: `No daemon is registered on port ${port}.` };
  }
  if (candidates.length === 0) {
    return { error: 'no daemon is registered. Start one with `qwen serve`.' };
  }
  if (candidates.length > 1) {
    return {
      error: `${candidates.length} daemons are registered; pass --port <port> to choose one.`,
    };
  }
  return { record: candidates[0]!.record };
}

// 【補足】デーモンへ送るベアラートークンを決める（認証）。優先順位:
// 1. --token で明示されたもの（常に使う）
// 2. 環境変数 QWEN_SERVER_TOKEN、なければ readDaemonToken() で読む保存済みトークン
// 2 は「暗黙の（ambient）資格情報」なので、待ち受けているプロセスが本当に記録を書いたデーモン本人だと
// listenerIdentityVerified()（commands/daemon.ts）で確認できたときだけ送る。
// 確認できないと、PID を再利用した無関係のサーバーへトークンを漏らす危険があるため（セキュリティ上の配慮）。
// `||` を使っているので、環境変数が空文字列のときも保存済みトークンにフォールバックする。
export function resolveAttachToken(
  record: DaemonDiscoveryRecord,
  explicit: string | undefined,
  identityVerified: (
    record: DaemonDiscoveryRecord,
  ) => boolean = listenerIdentityVerified,
): { token?: string; error?: string } {
  if (record.auth !== 'bearer') return {};
  const explicitToken = explicit?.trim();
  if (explicitToken) return { token: explicitToken };
  if (!identityVerified(record)) {
    return {
      error:
        'listener identity unverified; not sending an ambient bearer token. Pass --token to use an explicit token.',
    };
  }
  let token: string | undefined;
  try {
    token =
      process.env['QWEN_SERVER_TOKEN']?.trim() ||
      readDaemonToken(record.port, record.pid);
  } catch (error) {
    return {
      error: `could not read the daemon token: ${formatAttachError(
        error instanceof Error ? error.message : String(error),
      )}`,
    };
  }
  return token
    ? { token }
    : {
        error:
          'this daemon requires a bearer token; pass --token, set QWEN_SERVER_TOKEN, or start it with --save-token.',
      };
}

// 【補足】接続先セッションが属するワークスペース（作業ディレクトリ）を決める。
// --workspace 指定があれば絶対パス化して使い、なければデーモンのワークスペースが 1 つだけのときにそれを使う。
// undefined の場合は workspaceCwd を送らず、デーモン側の既定（公開しているプライマリワークスペース）に任せる。
export function resolveAttachWorkspace(
  record: DaemonDiscoveryRecord,
  explicit: string | undefined,
): string | undefined {
  const requested = explicit?.trim();
  if (requested) return resolve(requested);
  return record.workspaces.length === 1 ? record.workspaces[0] : undefined;
}

// 【補足】attach の本体。終了処理が 2 段階あるのがポイント:
// - earlyShutdown: 接続確立前（セッションのロード中など）の Ctrl+C / SIGTERM 用。AbortController で
//   ロードを中断し、可能ならセッションから detach し、最長 500ms 待って終了コード 130（SIGINT の慣例値）で終了する。
//   setTimeout(...).unref() は「このタイマーだけではプロセスを生かし続けない」指定。
// - shutdown: 対話ループ開始後の終了用。購読を中断し readline を閉じ、最後の finally で detach する。
// shuttingDown フラグは、await の前後で状態が変わっていないかを確認するためのもの（非同期処理の途中で
// シグナルが来た場合に、続きの処理をせず抜けるため）。
async function handleAttach(argv: AttachArgs): Promise<void> {
  ignoreBrokenPipe();
  let shuttingDown = false;
  const startupAbort = new AbortController();
  const earlyState: { session?: DaemonSessionClient } = {};
  const earlyShutdown = (): void => {
    shuttingDown = true;
    process.exitCode = 130;
    const finish = (): never => process.exit(130);
    startupAbort.abort();
    if (earlyState.session) {
      void earlyState.session
        .detach()
        .catch(() => {})
        .finally(finish);
    }
    setTimeout(finish, 500).unref();
  };
  process.once('SIGINT', earlyShutdown);
  process.once('SIGTERM', earlyShutdown);
  const { entries, invalid } = readDaemonDiscoveries();
  for (const item of invalid) {
    writeStderrLine(
      `qwen attach: ignoring ${formatAttachError(`${item.path}: ${item.reason}`)}`,
    );
  }
  const target = selectAttachRecord(entries, argv.port);
  if (!target.record) {
    writeStderrLine(`qwen attach: ${formatAttachError(target.error ?? '')}`);
    process.exitCode = 1;
    return;
  }
  const resolved = resolveAttachToken(target.record, argv.token);
  if (resolved.error) {
    writeStderrLine(`qwen attach: ${formatAttachError(resolved.error)}`);
    process.exitCode = 1;
    return;
  }
  const workspaceCwd = resolveAttachWorkspace(target.record, argv.workspace);

  // 【補足】SDK は dynamic import（await import(...)）で読み込む。attach を使わない起動では
  // SDK のロードコストを払わないため【推測】。型だけはファイル先頭の `import type` で静的に参照している。
  let session: DaemonSessionClient;
  try {
    const { DaemonClient, DaemonSessionClient } = await import(
      '@qwen-code/sdk/daemon'
    );
    if (shuttingDown) return;
    const client = new DaemonClient({
      baseUrl: target.record.url,
      // Empty string suppresses the SDK's ambient QWEN_SERVER_TOKEN fallback.
      // 空文字列を渡すと、SDK が環境変数 QWEN_SERVER_TOKEN へ暗黙にフォールバックするのを抑止する。
      token: resolved.token ?? '',
    });
    session = await DaemonSessionClient.load(client, argv.session, {
      ...(workspaceCwd ? { workspaceCwd } : {}),
      signal: startupAbort.signal,
    });
  } catch (error) {
    if (shuttingDown) return;
    const workspaceHint =
      target.record.workspaces.length > 1 && !workspaceCwd
        ? ' If the session belongs to another workspace, pass --workspace <path>.'
        : '';
    writeStderrLine(
      `qwen attach: could not load session: ${formatAttachError(
        error instanceof Error ? error.message : String(error),
      )}${workspaceHint}`,
    );
    process.exitCode = 1;
    return;
  }
  earlyState.session = session;

  if (shuttingDown) {
    await session.detach().catch(() => {});
    return;
  }

  // 【補足】ここから表示・入力のための状態。
  // atLineStart: 直前の出力が改行で終わっているか（エラー行を出す前に endLine() で改行を補うため）。
  // promptInFlight: 送信中のプロンプト数。0 のときだけターン完了時に入力プロンプトを再表示する。
  // notifyTurnSettled: readline 作成後に差し替えられるコールバック（それまでは何もしない）。
  let atLineStart = true;
  let terminalClosed = false;
  let promptInFlight = 0;
  let notifyTurnSettled: () => void = () => {};
  const writeText = (text: string): void => {
    const safe = sanitizeTerminalText(text);
    if (safe.length === 0) return;
    process.stdout.write(safe);
    atLineStart = safe.endsWith('\n');
  };
  const endLine = (): void => {
    if (atLineStart) return;
    process.stdout.write('\n');
    atLineStart = true;
  };
  // 【補足】デーモンからの生イベントを normalizeDaemonEvent()（SDK の UI 用正規化）で表示用アイテムに変換し、
  // 種類ごとに出力する。アシスタント本文と思考（thought）は標準出力へ、権限要求・エラー・再同期要求は
  // 標準エラーへ出す。suppressOwnUserEcho: true で、自分が送ったユーザー入力のエコーは表示しない。
  // turn_complete / turn_error でターンが終わったら notifyTurnSettled() で入力プロンプトを戻す。
  const renderEvent = (event: DaemonEvent): void => {
    const settled =
      event.type === 'turn_complete' || event.type === 'turn_error';
    if (settled) endLine();
    for (const item of normalizeDaemonEvent(event, {
      clientId: session.clientId,
      suppressOwnUserEcho: true,
    })) {
      if (
        item.type === 'assistant.text.delta' ||
        item.type === 'thought.text.delta'
      ) {
        writeText(item.text);
      } else if (item.type === 'prompt.cancelled') {
        endLine();
      } else if (item.type === 'permission.request') {
        endLine();
        const title = sanitizeTerminalText(item.title);
        const options = item.options
          .map((option) => sanitizeTerminalText(option.label))
          .join(' / ');
        writeStderrLine(
          `qwen attach: approval required: ${title}. Approve in Web Shell.${options ? ` Options: ${options}` : ''}`,
        );
      } else if (item.type === 'error') {
        endLine();
        writeStderrLine(`qwen attach: ${sanitizeTerminalText(item.text)}`);
      } else if (item.type === 'session.state_resync_required') {
        endLine();
        const start = item.lastDeliveredId + 1;
        const end = item.earliestAvailableId - 1;
        writeStderrLine(
          `qwen attach: state resync required (${sanitizeTerminalText(
            item.reason,
          )}); missed events ${start}..${end}; reattach to reload the session.`,
        );
        process.exitCode = 1;
      } else {
        // Text-only client: structured tool, diff, and lifecycle items are ignored.
        // テキスト専用のクライアントなので、構造化されたツール項目、差分、ライフサイクルの項目は読み飛ばす。
      }
    }
    if (settled) notifyTurnSettled();
  };

  // 【補足】接続時点までの履歴（圧縮済みリプレイ＋直近のライブジャーナル）を先に描画してから、
  // 以降のライブイベント購読に移る。
  const snapshot = session.consumeReplaySnapshot();
  for (const event of [...snapshot.compactedReplay, ...snapshot.liveJournal]) {
    renderEvent(event);
  }
  endLine();

  if (shuttingDown) {
    await session.detach().catch(() => {});
    return;
  }

  // 【補足】イベント購読ループ。session.events() は非同期イテレーター（AsyncIterator）で、
  // 即時実行の async 関数（IIFE）内で next() を await し続ける。eventsDone はそのループの完了を表す Promise で、
  // 関数末尾で await することで「ストリームが終わるまで attach を続ける」形になる。
  // 終了要求（shuttingDown）以外でストリームが終わった場合は異常終了（終了コード 1）とする。
  const subscriptionAbort = new AbortController();
  let shutdownStarted = false;
  const iterator = session.events({ signal: subscriptionAbort.signal });
  const eventsDone = (async () => {
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        renderEvent(next.value);
      }
      if (!shuttingDown) {
        endLine();
        writeStderrLine('qwen attach: stream ended');
        process.exitCode = 1;
      }
    } catch (error) {
      if (!shuttingDown) {
        endLine();
        writeStderrLine(
          `qwen attach: stream ended: ${formatAttachError(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
        process.exitCode = 1;
      }
    }
  })();

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  notifyTurnSettled = (): void => {
    if (!terminalClosed && promptInFlight === 0) rl.prompt();
  };
  const shutdown = (): void => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    shuttingDown = true;
    terminalClosed = true;
    subscriptionAbort.abort();
    rl.close();
    void iterator.return(undefined).catch(() => {});
  };
  // 【補足】接続確立後は earlyShutdown を外して shutdown に付け替える。
  // readline は端末モードで Ctrl+C を自分で受け取るので、rl の SIGINT と process の SIGINT の両方に登録している。
  rl.on('SIGINT', shutdown);
  rl.on('close', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.removeListener('SIGINT', earlyShutdown);
  process.removeListener('SIGTERM', earlyShutdown);
  if (shuttingDown) shutdown();
  // 【補足】入力 1 行ごとにプロンプトを送信する。送信は待たずに（void で Promise を捨てて）進め、
  // 失敗はメッセージ表示のみ。応答本文は prompt() の戻り値ではなく、上のイベント購読経由で表示される。
  rl.on('line', (line) => {
    atLineStart = true;
    const text = line.trim();
    if (text.length === 0) {
      rl.prompt();
      return;
    }
    promptInFlight += 1;
    void session
      .prompt({ prompt: [{ type: 'text', text }] })
      .catch((error: unknown) => {
        if (!terminalClosed) {
          endLine();
          writeStderrLine(
            `qwen attach: prompt failed: ${formatAttachError(
              error instanceof Error ? error.message : String(error),
            )}`,
          );
        }
      })
      .finally(() => {
        promptInFlight -= 1;
        if (!terminalClosed) {
          endLine();
          rl.prompt();
        }
      });
  });
  rl.prompt();

  // 【補足】ストリーム終了（正常・異常・シグナルのいずれでも）後に、リスナー解除・readline クローズ・
  // セッションからの detach をまとめて行う後始末。detach はデーモン上のセッション自体は終了させない。
  try {
    await eventsDone;
  } finally {
    shutdownStarted = true;
    shuttingDown = true;
    terminalClosed = true;
    subscriptionAbort.abort();
    process.removeListener('SIGINT', earlyShutdown);
    process.removeListener('SIGTERM', earlyShutdown);
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    rl.close();
    void iterator.return(undefined).catch(() => {});
    await session.detach().catch(() => {});
  }
}

export const attachCommand: CommandModule<unknown, AttachArgs> = {
  ...commandMetadata.attach,
  builder: (yargs: Argv) =>
    yargs
      .option('port', {
        type: 'number',
        describe: 'Daemon port; required when more than one is registered',
      })
      .option('session', {
        type: 'string',
        demandOption: true,
        describe: 'Daemon session id to attach to',
      })
      .option('workspace', {
        type: 'string',
        describe:
          'Workspace containing the session; required for a secondary workspace',
      })
      .option('token', {
        type: 'string',
        describe: 'Bearer token; prefer QWEN_SERVER_TOKEN',
      }),
  handler: async (argv) => {
    await handleAttach(argv);
  },
};
