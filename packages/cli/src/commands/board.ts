/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen board` コマンドの定義。複数のエージェント（チームメンバー）が
// 共有する「ボード」（ファイルベースのタスク一覧と、メンバー間の問い合わせ ask）を
// CLI から操作する。サブコマンド: show / task / claim / done / ask / answer / decline / prune。
// 永続化・ロックなどの実処理は core の packages/core/src/agents/team/ 配下（'@qwen-code/qwen-code-core/board'）
// にあり、このファイルは引数の検証と出力整形（board/context.ts, board/render.ts）だけを担う。
// register-top-level-commands.ts から遅延 import される。シェルから呼べるので、
// エージェントがシェルツール経由でこのコマンドを使って協調する用途を想定していると思われる【推測】。
import { commandMetadata } from './command-metadata.js';
import type { Argv, CommandModule } from 'yargs';
import {
  answerAsk,
  claimBoardTask,
  completeBoardTask,
  createAsk,
  createBoardTask,
  declineAsk,
  getAsk,
  listAsks,
  listBoardTasks,
  pruneAsks,
  pruneBoardTasks,
} from '@qwen-code/qwen-code-core/board';
import { sanitizeTerminalText } from '../ui/utils/textUtils.js';
import { requireActorName, requireBoardName } from './board/context.js';
import { oneLine, renderBoard, type BoardSnapshot } from './board/render.js';

// 【補足】全サブコマンド共通のグローバルオプション（--board / --as / --json）。
// yargs の argv は型が緩いので、各ハンドラーで `argv as CommonArgs & {...}` と型アサーション
// （Java のキャストに近いが実行時チェックはない）して使う。
interface CommonArgs {
  board?: string;
  as?: string;
  json?: boolean;
}

// 【補足】結果を標準出力に書く共通関数。--json なら value を JSON 1 行で、そうでなければ
// 人間向け文字列 human を出す。書き込み完了（パイプへの排出）まで await するのが重要。
async function emit(
  argv: CommonArgs,
  value: unknown,
  human: string,
): Promise<void> {
  // Sanitize without flattening: the `show` panel and `ask --wait` answers
  // are genuinely multi-line, and `sanitizeTerminalText` keeps LF/TAB while
  // neutralizing dangerous control sequences.
  // show のパネルと ask --wait の回答には複数行が必要になる。
  // sanitizeTerminalText は改行とタブを残し、危険な制御シーケンスを無効化する。
  const text = `${argv.json ? JSON.stringify(value) : sanitizeTerminalText(human)}\n`;
  // `parseArguments` calls `process.exit` as soon as this handler resolves. A
  // write to a pipe is asynchronous, so resolving before stdout has drained
  // truncates output larger than the pipe buffer while still exiting 0.
  //
  // A reader that closes early (`... | head`) reports that twice: once to the
  // write callback and once as a stream `error` event. The listener keeps the
  // second one from surfacing as an uncaught exception, and the callback
  // decides the outcome — a closed reader ends the pipeline normally, while
  // any other write failure still has to reach the caller.
  // このハンドラーが完了すると parseArguments はすぐ process.exit を呼ぶ。
  // パイプへの書き込みは非同期なので、標準出力を排出する前に完了すると、バッファーを超えた出力が途中で切れても終了コードは0になる。
  // 読み手が途中で閉じる場合（例 … | head）は、書き込みのコールバックとストリームの error イベントの両方に通知される。
  // リスナーで後者が未捕捉例外になるのを防ぎ、コールバックで結果を決める。
  // 読み手が閉じたときはパイプラインを正常終了し、それ以外の書き込みエラーは呼び出し元に伝える。
  if (process.stdout.listenerCount('error') === 0) {
    process.stdout.on('error', () => {});
  }
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(text, (err) => {
      if (err && (err as NodeJS.ErrnoException).code !== 'EPIPE') reject(err);
      else resolve();
    });
  });
}

// 【補足】各ハンドラーの本体を包むエラーハンドラー。例外はスタックトレースを出さず、
// メッセージを 1 行化して標準エラーに出し、終了コード 1 にする（process.exit は呼ばず
// exitCode を設定するだけなので、出力の排出を妨げない）。
async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    process.stderr.write(
      `${oneLine(err instanceof Error ? err.message : String(err))}\n`,
    );
    process.exitCode = 1;
  }
}

// 【補足】数値オプションの検証。NaN や Infinity、下限未満を拒否する。flag はエラーメッセージ用。
function finiteNumber(value: unknown, flag: string, minimum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    throw new Error(`${flag} must be a finite number >= ${minimum}.`);
  }
  return value;
}

// 【補足】ボードのタスクと ask を並行に読み込む（Promise.all で 2 つの非同期処理を同時に待つ）。
// actor 指定時は「自分が担当のタスク」と「自分が送った/受けた ask」だけに絞る。
async function snapshot(board: string, actor?: string): Promise<BoardSnapshot> {
  const [tasks, asks] = await Promise.all([
    listBoardTasks(board),
    listAsks(board),
  ]);
  return {
    board,
    tasks: actor ? tasks.filter((task) => task.owner === actor) : tasks,
    asks: actor
      ? asks.filter((ask) => ask.from === actor || ask.to === actor)
      : asks,
  };
}

export const boardCommand: CommandModule = {
  ...commandMetadata.board,
  builder: (yargs: Argv) =>
    yargs
      .option('board', {
        type: 'string',
        describe: 'Board name',
      })
      .option('as', {
        type: 'string',
        describe: 'Declared actor name',
      })
      .option('json', { type: 'boolean', describe: 'Emit JSON' })

      .command({
        command: 'show',
        describe: 'Print the board once',
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs;
            const board = requireBoardName(a.board);
            const actor =
              a.as === undefined ? undefined : requireActorName(a.as);
            const state = await snapshot(board, actor);
            await emit(a, state, renderBoard(state));
          }),
      })

      .command({
        command: 'task <subject>',
        describe: 'Create a task',
        builder: (y: Argv) =>
          y
            .positional('subject', { type: 'string', demandOption: true })
            .option('owner', { type: 'string' }),
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs & { subject: string; owner?: string };
            const task = await createBoardTask({
              board: requireBoardName(a.board),
              createdBy: requireActorName(a.as),
              subject: a.subject,
              owner: a.owner,
            });
            await emit(a, task, `${task.id} ${task.subject}`);
          }),
      })

      .command({
        command: 'claim <id>',
        describe: 'Take ownership of a task',
        builder: (y: Argv) =>
          y.positional('id', { type: 'string', demandOption: true }),
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs & { id: string };
            const task = await claimBoardTask(
              requireBoardName(a.board),
              a.id,
              requireActorName(a.as),
            );
            await emit(a, task, `${task.id} claimed by ${task.owner}`);
          }),
      })

      .command({
        command: 'done <id>',
        describe: 'Complete a task you own',
        builder: (y: Argv) =>
          y
            .positional('id', { type: 'string', demandOption: true })
            .option('note', { type: 'string' }),
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs & { id: string; note?: string };
            const task = await completeBoardTask(
              requireBoardName(a.board),
              a.id,
              requireActorName(a.as),
              a.note,
            );
            await emit(a, task, `${task.id} completed`);
          }),
      })

      .command({
        command: 'ask <to> <question>',
        describe: 'Ask another actor a question',
        builder: (y: Argv) =>
          y
            .positional('to', { type: 'string', demandOption: true })
            .positional('question', { type: 'string', demandOption: true })
            .option('about', { type: 'string' })
            .option('wait', { type: 'boolean' })
            .option('timeout', { type: 'number', default: 30 })
            .option('ttl', { type: 'number', default: 900 }),
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs & {
              to: string;
              question: string;
              about?: string;
              wait?: boolean;
              timeout: number;
              ttl: number;
            };
            const board = requireBoardName(a.board);
            // Validate the local wait before creating the ask: a rejected
            // `--timeout` must not leave an orphaned open ask on the board.
            // ボードに質問を作成する前に、ローカルで待つ時間を検証する。
            // --timeout を受け付けられない場合に回答待ちの質問だけが残るのを防ぐ。
            const waitMs = a.wait
              ? finiteNumber(a.timeout * 1000, '--timeout', 0)
              : 0;
            const ask = await createAsk({
              board,
              from: requireActorName(a.as),
              to: a.to,
              question: a.question,
              aboutTask: a.about,
              ttlMs: finiteNumber(a.ttl, '--ttl', 0.001) * 1000,
            });
            if (!a.wait) {
              await emit(a, ask, `${ask.id} -> ${ask.to}`);
              return;
            }

            // 【補足】--wait 指定時は 250ms 間隔でポーリングして回答を待つ。終了コードで結果を表す:
            //   0 = answered（回答を出力）, 2 = declined（拒否）, 3 = timeout（ask 自体の TTL 切れ）,
            //   4 = --timeout 秒待っても open のまま（ask はボードに残る）。
            // スクリプトやエージェントが終了コードだけで分岐できるようにするため。
            const deadline = Date.now() + waitMs;
            for (;;) {
              const current = await getAsk(board, ask.id);
              if (!current) throw new Error(`Ask "${ask.id}" not found.`);
              if (current.state !== 'open') {
                await emit(
                  a,
                  current,
                  current.state === 'answered'
                    ? (current.answer ?? '')
                    : current.state,
                );
                if (current.state === 'declined') process.exitCode = 2;
                if (current.state === 'timeout') process.exitCode = 3;
                return;
              }
              if (Date.now() >= deadline) {
                process.stderr.write(`${ask.id} is still open.\n`);
                process.exitCode = 4;
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
          }),
      })

      .command({
        command: 'answer <id> <answer>',
        describe: 'Answer an ask addressed to you',
        builder: (y: Argv) =>
          y
            .positional('id', { type: 'string', demandOption: true })
            .positional('answer', { type: 'string', demandOption: true }),
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs & { id: string; answer: string };
            const ask = await answerAsk(
              requireBoardName(a.board),
              a.id,
              requireActorName(a.as),
              a.answer,
            );
            await emit(a, ask, `${ask.id} answered`);
          }),
      })

      .command({
        command: 'decline <id> <reason>',
        describe: 'Decline an ask addressed to you',
        builder: (y: Argv) =>
          y
            .positional('id', { type: 'string', demandOption: true })
            .positional('reason', { type: 'string', demandOption: true }),
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs & { id: string; reason: string };
            const ask = await declineAsk(
              requireBoardName(a.board),
              a.id,
              requireActorName(a.as),
              a.reason,
            );
            await emit(a, ask, `${ask.id} declined`);
          }),
      })

      .command({
        command: 'prune',
        describe: 'Remove settled items older than a cutoff',
        builder: (y: Argv) =>
          y.option('older-than', { type: 'number', default: 7 }),
        handler: (argv) =>
          run(async () => {
            const a = argv as CommonArgs & { olderThan: number };
            // 【補足】prune では requireActorName の戻り値を使わないが、--as の指定は必須にしている
            // （誰が実行したかの宣言を要求するためと思われる【推測】）。
            // --older-than は日数で、86_400_000（1 日のミリ秒数。_ は数値区切り）を掛けてミリ秒に変換する。
            requireActorName(a.as);
            const board = requireBoardName(a.board);
            const cutoff =
              finiteNumber(a.olderThan, '--older-than', 0) * 86_400_000;
            const [asks, tasks] = await Promise.all([
              pruneAsks(board, cutoff),
              pruneBoardTasks(board, cutoff),
            ]);
            const removed = { asks, tasks };
            const total = asks.length + tasks.length;
            await emit(a, removed, `Removed ${total} settled items.`);
          }),
      })

      .demandCommand(1, 'You need at least one board command.')
      .version(false),
  handler: () => {},
};
