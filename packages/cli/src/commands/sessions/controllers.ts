/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen sessions controllers` — mint, list and revoke the tokens that let
 * a program outside any session drive this user's sessions.
 *
 * Deliberately a CLI command rather than only a slash command: minting
 * one is something the user does while setting up the program that will
 * hold it, often before any session is running, and the plaintext token
 * has to land somewhere the user can copy it from — not in a session
 * transcript that a model reads back later.
 */
// qwen sessions controllers は、セッション外のプログラムがこの利用者のセッションを操作するためのトークンを発行、一覧表示、失効させる。
// トークンの発行は受け取るプログラムの初期設定時に行い、その時点でセッションが起動していない場合も多いので、スラッシュコマンドだけにせず CLI で提供する。
// 平文のトークンは本人がコピーできる場所に表示し、後からモデルが読み返すセッション履歴には残さない。

import type { Argv, CommandModule } from 'yargs';
import {
  addPeerController,
  getPeerControllerRegistryPath,
  listPeerControllers,
  MAX_CONTROLLER_LABEL_CHARS,
  PeerControllerError,
  type PeerControllerRecord,
  removePeerController,
} from '@qwen-code/qwen-code-core';
import stringWidth from 'string-width';
import {
  sanitizeTerminalText,
  truncateToWidth,
} from '../../ui/utils/textUtils.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: `qwen sessions controllers add|list|remove` の実装。
// packages/cli/src/commands/sessions.ts で `qwen sessions` のサブコマンドとして登録される。
// 実データ（コントローラーの登録簿 = レジストリ）の読み書きは
// packages/core/src/ipc/peer-controllers.ts（addPeerController など）が担当し、
// 保存先は通常 ~/.qwen/peer-controllers.json。ファイルにはトークンのハッシュだけが残り、
// 平文トークンは add の実行時に 1 度だけ表示される。
// 発行したトークンは、外部プログラムがセッションの受信箱（inbox, IPC）に接続する際の
// 最初の auth メッセージで提示する。

/** A code unit may occupy two display columns; two more separate the fields. */
// コード単位1つが表示上は2列を占める場合がある。
// フィールドの間はさらに2列空ける。
export const ID_COL = 12;
export const LABEL_COL = MAX_CONTROLLER_LABEL_CHARS * 2 + 2;

/**
 * Sanitize a field for terminal output.
 *
 * The label is the user's own text, but it round-trips through a JSON
 * file they can edit by hand, so it is treated like any other value read
 * from disk: no escape sequence repaints the table, no bidi override
 * makes one grant read as another.
 */
// フィールドを端末に表示できる形に整える。
// ラベルは利用者自身が付けるが、手で編集できる JSON ファイルを経由するため、ディスク由来の他の値と同様に扱う。
// エスケープシーケンスによる表の上書きや、双方向制御文字で別の権限に見える表示を防ぐ。
function sanitize(value: string): string {
  return sanitizeTerminalText(value).replace(/[\t\n]/g, '');
}

// 【補足】文字数ではなく端末上の表示幅（全角は 2 列）で右側を空白埋めする。
// string-width ライブラリで幅を測るので、日本語ラベルでも列がそろう。
function padDisplay(str: string, width: number): string {
  const currentWidth = stringWidth(str);
  if (currentWidth >= width) return str;
  return str + ' '.repeat(width - currentWidth);
}

// 【補足】エポックミリ秒を "YYYY-MM-DD HH:MM"（UTC）に整形する。不正値なら 'unknown'。
function formatCreated(createdAt: number): string {
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime())
    ? 'unknown'
    : date.toISOString().replace('T', ' ').slice(0, 16);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface AddArgs {
  label?: string;
  json?: boolean;
}

// 【補足】`add`: トークンを発行して表示する。--json なら 1 行の JSON、そうでなければ
// トークン本体・接続時の auth メッセージ例・受け手セッション側の前提条件を案内する。
// 失敗時は process.exit(1)。直後の `return` はテストで process.exit をモックした場合にも
// 後続処理へ進まないためのもの。
async function handleAdd(argv: AddArgs): Promise<void> {
  let added: { record: PeerControllerRecord; token: string };
  try {
    added = await addPeerController(argv.label ?? '');
  } catch (error) {
    // A PeerControllerError explains itself (a refused request, an
    // unusable registry, or one that kept changing under the write), so it
    // is reported as it stands. Anything else, such as an I/O error or a
    // lock wait that ran out, is reported with the registry's path.
    // PeerControllerError は、要求の拒否、使用できないレジストリ、書き込み中に繰り返し変更されたレジストリなど、理由がメッセージに含まれるのでそのまま報告する。
    // I/O エラーやロックの待機時間切れなど、それ以外のエラーにはレジストリのパスを添える。
    writeStderrLine(
      error instanceof PeerControllerError
        ? `Error: ${error.message}`
        : `Error: could not write ${getPeerControllerRegistryPath()}: ${describeError(error)}`,
    );
    process.exit(1);
    return;
  }

  const { record, token } = added;
  if (argv.json) {
    writeStdoutLine(
      JSON.stringify({
        id: record.id,
        label: record.label,
        token,
        createdAt: record.createdAt,
      }),
    );
    return;
  }

  writeStdoutLine(
    `Controller "${sanitize(record.label)}" added (${record.id}).`,
  );
  writeStdoutLine('');
  writeStdoutLine(
    "Token — shown once and never stored, so put it in the controller's own configuration now:",
  );
  writeStdoutLine(`  ${token}`);
  writeStdoutLine('');
  writeStdoutLine(
    'The controller presents it on the first line of every connection to a session inbox:',
  );
  writeStdoutLine(`  {"msgV":1,"type":"auth","token":"${token}"}`);
  writeStdoutLine(
    'The target session must not have agents.crossSessionMessaging turned off (it is on by default), and must be restarted after changing that setting. It must also have a bound inbox: qwen sessions ps --json must show an ipcPath for it. --bare and --safe-mode bind none, and neither does the OpenTUI renderer.',
  );
  writeStdoutLine(
    'Messages it sends are delivered without per-message review, unless agents.crossSessionInbound is "hold" or "refuse".',
  );
}

interface ListArgs {
  json?: boolean;
}

// 【補足】`list`: 登録済みコントローラーを表示する。--json なら JSON Lines（1 件 1 行）、
// そうでなければ ID / LABEL / CREATED の表形式。ラベルは無害化してから列幅で切り詰める。
async function handleControllerList(argv: ListArgs): Promise<void> {
  let records: PeerControllerRecord[];
  try {
    records = await listPeerControllers();
  } catch (error) {
    writeStderrLine(
      error instanceof PeerControllerError
        ? `Error: ${error.message}`
        : `Error: could not read ${getPeerControllerRegistryPath()}: ${describeError(error)}`,
    );
    process.exit(1);
    return;
  }

  if (argv.json) {
    for (const record of records) {
      // The hash is projected away rather than passed through: it is the
      // one field here that is a credential's shadow, and no consumer of
      // this listing has a use for it.
      // 一覧を読み取る側にハッシュが必要な用途はなく、ここで唯一の資格情報由来の値なので、出力の項目から除く。
      writeStdoutLine(
        JSON.stringify({
          id: record.id,
          label: record.label,
          createdAt: record.createdAt,
        }),
      );
    }
    return;
  }

  if (records.length === 0) {
    writeStdoutLine(
      'No trusted controllers. Add one with: qwen sessions controllers add --label <name>',
    );
    return;
  }

  writeStdoutLine(
    padDisplay('ID', ID_COL) + padDisplay('LABEL', LABEL_COL) + 'CREATED',
  );
  for (const record of records) {
    writeStdoutLine(
      padDisplay(record.id, ID_COL) +
        padDisplay(
          truncateToWidth(sanitize(record.label), LABEL_COL - 2),
          LABEL_COL,
        ) +
        formatCreated(record.createdAt),
    );
  }
}

interface RemoveArgs {
  id?: string;
}

// 【補足】`remove <id>`: ID を指定して失効させる。該当なし（null）ならエラー終了。
// エラーメッセージに含める ID も利用者入力なので sanitize() してから表示する。
async function handleRemove(argv: RemoveArgs): Promise<void> {
  let removed: PeerControllerRecord | null;
  try {
    removed = await removePeerController(argv.id ?? '');
  } catch (error) {
    writeStderrLine(
      error instanceof PeerControllerError
        ? `Error: ${error.message}`
        : `Error: could not write ${getPeerControllerRegistryPath()}: ${describeError(error)}`,
    );
    process.exit(1);
    return;
  }

  if (!removed) {
    writeStderrLine(
      `Error: no controller has the id "${sanitize(argv.id ?? '')}". Run "qwen sessions controllers list" to see them.`,
    );
    process.exit(1);
    return;
  }

  writeStdoutLine(
    `Removed controller "${sanitize(removed.label)}" (${removed.id}).`,
  );
  // Sessions re-read the file per connection, so this is true of running
  // sessions as well as future ones — worth saying, because the natural
  // assumption for a credential file is that it was read at startup.
  // セッションは接続ごとにファイルを読み直すため、新しいセッションでもすでに動いているセッションでも同じことがいえる。
  // 資格情報は起動時に読むものだと思われやすいので明記する。
  writeStdoutLine(
    'Running sessions stop accepting its token on the next connection.',
  );
}

// 【補足】yargs のネストしたコマンド定義。親 `controllers` 自体のハンドラーは空で、
// demandCommand(1, ...) によりサブコマンド無しで呼ばれたときはエラーとヘルプを表示する。
export const controllersCommand: CommandModule = {
  command: 'controllers',
  describe: 'Manage the controller tokens that may drive your sessions',
  builder: (yargs: Argv) =>
    yargs
      .command({
        command: 'add',
        describe: 'Mint a controller token and print it once',
        builder: (add: Argv) =>
          add
            .option('label', {
              type: 'string',
              describe: 'What to call this controller, for later revocation',
              demandOption: true,
            })
            .option('json', {
              type: 'boolean',
              describe: 'Output as a single JSON object',
              default: false,
            }),
        handler: async (argv) => {
          await handleAdd(argv as AddArgs);
        },
      })
      .command({
        command: 'list',
        describe: 'List the controllers this Qwen home trusts',
        builder: (list: Argv) =>
          list.option('json', {
            type: 'boolean',
            describe: 'Output as JSON Lines',
            default: false,
          }),
        handler: async (argv) => {
          await handleControllerList(argv as ListArgs);
        },
      })
      .command({
        command: 'remove <id>',
        describe: 'Revoke a controller by id',
        builder: (remove: Argv) =>
          remove.positional('id', {
            type: 'string',
            describe: 'The id shown by "qwen sessions controllers list"',
          }),
        handler: async (argv) => {
          await handleRemove(argv as RemoveArgs);
        },
      })
      .demandCommand(1, 'You need at least one command before continuing.')
      .version(false),
  handler: () => {},
};

// 【補足】単体テスト（controllers.test.ts）から各ハンドラーを直接呼ぶためのエクスポート。
export { handleAdd, handleControllerList, handleRemove };
