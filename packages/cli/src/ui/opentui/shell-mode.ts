/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * U-33: user-invoked shell execution for the OpenTUI `!` shell mode. Runs
 * the command through core's runtime shell executor — no model turn
 * and no approval dialog (ink shellCommandProcessor parity: typing the
 * command IS the consent) — and reports through the stream events the
 * transcript already folds: a `user-shell` command row plus a synthetic
 * run_shell_command tool card carrying the output. The command+result is
 * injected into the LLM history so the model sees what was run (shared with
 * ink's processor, which owns that copy).
 *
 * 日本語
 * U-33: OpenTUI の `!` シェルモードで、ユーザー自身が起動するシェル実行。コマンドは core の
 * ランタイムシェル実行器で走らせる。モデルのターンも承認ダイアログも無い（ink の shellCommandProcessor と
 * 同等: コマンドを打ったこと自体が同意である）。結果は、トランスクリプトがすでに畳み込み処理できる
 * ストリームイベントで報告する: `user-shell` のコマンド行と、出力を載せた合成の run_shell_command ツールカード。
 * コマンドと結果は LLM の履歴にも注入され、モデルが何が実行されたかを把握できる
 * （この処理は ink のプロセッサーと共有しており、そちらが実装を持っている）。
 */

// 【補足】このファイルの役割: 入力欄で `!ls -la` のように打ったときのシェル実行を担う executeUserShell を提供する。
// 主な呼び出し元: opentui-app-shell.tsx（シェルモードの入力送信時）。
// 処理の流れ:
//   1. user-shell 行とツールカード開始イベントを emit（画面に「実行中のシェルコマンド」を表示）
//   2. 非 Windows かつサンドボックス無しなら、終了時の作業ディレクトリ（pwd）を一時ファイルに書き出す
//      ラッパーでコマンドを包む（`cd` しても次回に引き継がれないことを警告するため）
//   3. core の executeRuntimeShell で実行し、出力を 1 秒間隔でツールカードに逐次反映
//   4. 完了後、終了状態に応じた前置き文 + 出力をツールカードに確定表示し、LLM 履歴にも追加
//   5. 最後に一時ファイルを削除

import { executeRuntimeShell } from '@qwen-code/qwen-code-core/sandbox/runtime-shell.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compactToolResultDisplayForHistory,
  isBinary,
  isSignalTermination,
  type Config,
  type ShellOutputEvent,
} from '@qwen-code/qwen-code-core';
import { addShellCommandToLlmHistory } from '../hooks/shellCommandProcessor.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';

// 【補足】実行中の出力をツールカードへ反映する最小間隔（ミリ秒）。毎チャンク描画すると重いため間引く。
const OUTPUT_UPDATE_INTERVAL_MS = 1000;

// 【補足】引数: config=設定・クライアント、rawQuery=シェルモードでユーザーが入力したコマンド文字列、
// emit=表示用イベントの送出先、signal=Esc などでの中断用 AbortSignal、terminalSize=PTY 用の端末サイズ。
// 戻り値の Promise はコマンド完了（成功・失敗・中断いずれでも）で解決する。例外は外に投げず error イベントで報告する。
export async function executeUserShell(
  config: Config,
  rawQuery: string,
  emit: (event: OpenTuiStreamEvent) => void,
  signal: AbortSignal,
  terminalSize: { width: number; height: number },
): Promise<void> {
  const callId = `shell-${crypto.randomUUID()}`;
  emit({ type: 'user-shell', text: rawQuery });
  emit({
    type: 'tool-start',
    id: callId,
    tool: 'run_shell_command',
    title: 'run_shell_command',
  });
  emit({ type: 'tool-description', id: callId, description: rawQuery });

  const targetDir = config.getTargetDir();
  let commandToExecute = rawQuery;
  let pwdFilePath: string | undefined;

  if (os.platform() !== 'win32' && !config.getShellExecutionSandbox?.()) {
    // Capture the child's final working directory so a `cd` can be warned
    // about (shell mode is stateless) — lifted from ink's processor.
    // 子プロセスの最終的な作業ディレクトリを記録し、`cd` したときに警告できるようにする
    // （シェルモードは状態を持たないため）。ink のプロセッサーから移植した処理。
    let command = rawQuery.trim();
    const pwdFileName = `shell_pwd_${crypto.randomBytes(6).toString('hex')}.tmp`;
    pwdFilePath = path.join(os.tmpdir(), pwdFileName);
    // A command ending in an odd run of backslashes leaves a dangling line
    // continuation; the `;` appended below would be escaped into a literal
    // argument (`ls \` would run `ls ';'`). Close the continuation first so
    // the terminator ends the user's own command (R6-8).
    // 末尾が奇数個のバックスラッシュで終わるコマンドは、行継続が宙に浮いた状態になる。
    // そのままだと下で付け足す `;` がエスケープされてリテラル引数になってしまう
    // （`ls \` が `ls ';'` として実行される）。先に継続を閉じて、終端記号がユーザー自身のコマンドを終わらせるようにする（R6-8）。
    const trailingBackslashes = /\\+$/.exec(command)?.[0].length ?? 0;
    if (trailingBackslashes % 2 === 1) {
      command += '\n';
    }
    if (!command.endsWith(';') && !command.endsWith('&')) {
      command += ';';
    }
    // The brace group closes on its own line: a one-line `{ ... #comment; };`
    // lets a trailing comment swallow the wrapper tail and the shell dies on
    // a syntax error before the user's command runs at all.
    // 波括弧グループの閉じ `}` は独立した行に置く。1 行の `{ ... #comment; };` だと、
    // 末尾のコメントがラッパーの後半を飲み込み、ユーザーのコマンドが走る前に構文エラーでシェルが落ちる。
    // 【補足】生成されるスクリプト例: `{ ls;\n}; __code=$?; pwd > "/tmp/shell_pwd_xxx.tmp"; exit $__code`
    // ユーザーのコマンドの終了コードを保存してから pwd を書き出し、その終了コードで抜ける。
    commandToExecute = `{ ${command}\n}; __code=$?; pwd > "${pwdFilePath}"; exit $__code`;
  }

  const usePty = config.getShouldUseNodePtyShell();
  // A command can outlive the chat it started in: /clear swaps the chat
  // while the client object survives, so a late history write would inject
  // the previous session's output into the fresh chat. Identify the chat at
  // start and skip the write when it is no longer current. `getChat()`
  // throws while the client is uninitialized (boot timing, U-31), so both
  // identity reads are guarded — the command itself never needs a chat.
  // Undefined never matches a live chat (R1-43), so an uninitialized start
  // skips the write even if the chat arrives mid-run.
  //
  // 日本語
  // コマンドは、開始したチャットより長生きすることがある。/clear はクライアントオブジェクトを残したまま
  // チャットを差し替えるので、遅れて履歴に書き込むと前のセッションの出力が新しいチャットに混入してしまう。
  // そこで開始時にチャットを特定しておき、それがもう現在のチャットでなければ書き込みを省く。
  // `getChat()` はクライアント未初期化の間（起動タイミング、U-31）は例外を投げるので、2 回の同一性の
  // 読み取りはどちらも初期化チェックで守っている（コマンド実行自体はチャットを必要としない）。
  // undefined は稼働中のチャットと決して一致しない（R1-43）ので、未初期化で開始した場合は、
  // 実行中にチャットが用意されても書き込みは省かれる。
  const client = config.getGeminiClient();
  const chatAtStart = client.isInitialized() ? client.getChat() : undefined;
  // 【補足】cumulative=これまでの出力の累積、emittedLength=最後にカードへ反映した時点の長さ、
  // isBinaryStream=バイナリ出力を検出したか、lastUpdate=最後に反映した時刻。
  let cumulative = '';
  let emittedLength = 0;
  let isBinaryStream = false;
  let lastUpdate = Date.now();

  const onOutputEvent = (event: ShellOutputEvent): void => {
    switch (event.type) {
      case 'data':
        // A pty delivers full screen states and a binary stream delivers
        // bytes — neither is text the card can show as it grows, so only
        // child-process text accumulates; everything else lands once at
        // completion.
        // PTY は画面全体の状態を届け、バイナリストリームはバイト列を届ける。どちらもカードが
        // 伸びるに任せて表示できるテキストではないので、累積するのは子プロセスのテキストだけで、
        // それ以外は完了時に一度だけ反映する。
        if (!isBinaryStream && !usePty && typeof event.chunk === 'string') {
          cumulative += event.chunk;
        }
        break;
      case 'binary_detected':
      case 'binary_progress':
        isBinaryStream = true;
        break;
      default: {
        // 【補足】未知のイベント種別は想定外なので例外にする（型の網羅漏れを実行時にも検出するため）。
        throw new Error('An unhandled ShellOutputEvent was found.');
      }
    }
    if (
      !usePty &&
      !isBinaryStream &&
      Date.now() - lastUpdate > OUTPUT_UPDATE_INTERVAL_MS &&
      cumulative.length > emittedLength
    ) {
      emittedLength = cumulative.length;
      emit({
        type: 'tool-output',
        id: callId,
        output: compactToolResultDisplayForHistory(cumulative),
      });
      lastUpdate = Date.now();
    }
  };

  // 【補足】pwd 記録用の一時ファイルを削除する（finally で成功・失敗にかかわらず呼ぶ）。
  const cleanup = () => {
    if (pwdFilePath && fs.existsSync(pwdFilePath)) {
      fs.unlinkSync(pwdFilePath);
    }
  };

  // 【補足】executeRuntimeShell は「実行ハンドル」を返す Promise で、その result がさらに完了結果の Promise。
  // そのため .then(({ result }) => result.then(...)) と二段で待つ。
  // 末尾の .catch では、実行器自体の想定外の失敗を error イベントと失敗のツール終了イベントで画面に報告する。
  return executeRuntimeShell(
    config,
    commandToExecute,
    targetDir,
    onOutputEvent,
    signal,
    usePty,
    {
      ...config.getShellExecutionConfig(),
      terminalWidth: terminalSize.width,
      terminalHeight: terminalSize.height,
    },
  )
    .then(({ result }) =>
      result.then((res) => {
        let success = true;
        let summary: 'ok' | 'error' | 'cancelled' = 'ok';
        let prefixText = '';
        if (res.error) {
          success = false;
          summary = 'error';
          prefixText = `${res.error.message}\n`;
        } else if (res.aborted) {
          success = false;
          // Ink's processor sets Canceled for a user-cancelled `!` command;
          // 'error' would paint the red ERROR glyph for an Esc the user
          // chose (and disagree with /resume replay's 'cancelled').
          // ink のプロセッサーは、ユーザーが中断した `!` コマンドを Canceled にする。'error' にすると、
          // ユーザー自身が選んだ Esc に対して赤い ERROR 記号を描いてしまう（/resume での再生時の
          // 'cancelled' とも食い違う）。
          summary = 'cancelled';
          prefixText = 'Command was cancelled.\n';
        } else if (isSignalTermination(res.signal)) {
          success = false;
          summary = 'error';
          prefixText = `Command terminated by signal: ${res.signal}.\n`;
        } else if (res.exitCode !== 0) {
          success = false;
          summary = 'error';
          prefixText = `Command exited with code ${res.exitCode}.\n`;
        }

        if (pwdFilePath && fs.existsSync(pwdFilePath)) {
          const finalPwd = fs.readFileSync(pwdFilePath, 'utf8').trim();
          if (finalPwd && finalPwd !== targetDir) {
            prefixText = `WARNING: shell mode is stateless; the directory change to '${finalPwd}' will not persist.\n\n${prefixText}`;
          }
        }

        const mainContent = isBinary(res.rawOutput)
          ? '[Command produced binary output, which is not shown.]'
          : res.output.trim() || '(Command produced no output)';

        // The result event replaces whatever streamed onto the card, so it
        // carries the whole display. Ink splits the same string two ways here —
        // compacted for the UI row, verbatim for the LLM history below — and
        // this mirrors it: the card is a display, the model gets the output.
        // result イベントは、それまでカードに流れていた内容を置き換えるので、表示全体を運ぶ。
        // ink はここで同じ文字列を 2 通りに分けている（UI の行には圧縮版、下の LLM 履歴にはそのまま）。
        // こちらもそれに倣う: カードは表示用、モデルには出力そのものを渡す。
        const finalOutput = `${prefixText}${mainContent}`;

        emit({
          type: 'tool-result',
          id: callId,
          display: compactToolResultDisplayForHistory(finalOutput),
        });
        emit({
          type: 'tool-end',
          id: callId,
          success,
          summary,
        });
        // 【補足】開始時と同じチャットのときだけ LLM 履歴に追記する（上の /clear 対策のコメント参照）。
        if (client.isInitialized() && client.getChat() === chatAtStart) {
          addShellCommandToLlmHistory(
            config.getGeminiClient(),
            rawQuery,
            finalOutput,
          );
        }
      }),
    )
    .catch((err: unknown) => {
      const errorMessage = err instanceof Error ? err.message : String(err);
      emit({
        type: 'error',
        text: `An unexpected error occurred: ${errorMessage}`,
      });
      emit({
        type: 'tool-end',
        id: callId,
        success: false,
        summary: 'error',
      });
    })
    .finally(cleanup);
}
