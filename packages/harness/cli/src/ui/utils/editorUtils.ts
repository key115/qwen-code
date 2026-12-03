/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーの外部エディター（VS Code、Cursor、vim など）でファイルを開き、
// 閉じられるまで待つ。入力欄の長文編集（components/shared/text-buffer.ts の Ctrl+X 相当）、
// メモリファイル編集（views/MemoryManager.tsx）、プラン・ツール確認の編集（ExitPlanModeDialog.tsx、
// messages/ToolConfirmationMessage.tsx）などから openFileInEditor() が呼ばれる。
// 大きく 2 系統ある:
// - 端末エディター（vim/nano）: spawnSync で同期起動し端末を丸ごと明け渡す。終了までプロセスがブロックする。
// - GUI エディター: spawn で非同期起動し --wait 系フラグでファイルが閉じられるまで待つ。その間も TUI は描画を続け、
//   キー入力は KeypressContext.tsx 側でロックされる。ウィンドウを見失ったときは relaunchActiveExternalEditor() で開き直せる。

import { spawn, spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import type { ReadStream } from 'node:tty';
import {
  commandExists,
  coreEvents,
  CoreEvent,
  type EditorType,
  getEditorCommand,
  getEditorDisplayName,
  isEditorAvailable,
  isGuiEditor,
  NO_EDITOR_AVAILABLE_ERROR,
  runLogger,
} from '@qwen-code/core';

/** Upper bound on stderr captured from a GUI editor, for the run log. */
// 実行ログ用に GUI エディターから取り込む標準エラー出力の上限。
const MAX_CAPTURED_STDERR = 4096;

/** Everything needed to reopen the file a GUI editor session is holding. */
// GUI エディターのセッションが開いているファイルを再度開くための情報。
interface ActiveGuiEditorSession {
  filePath: string;
  executable: string;
  args: string[];
  displayName: string;
}

/**
 * The GUI editor session the input gate is currently locked for, if any.
 *
 * Module-level for the same reason `coreEvents` is: the gate lives in
 * KeypressContext and is global, so the state it acts on has to be reachable
 * from there without threading a ref through all eight `openFileInEditor`
 * call sites. Only the GUI branch records here — the terminal branch suspends
 * stdin outright, so no key can reach the gate to ask for a relaunch.
 */
// 現在、入力をロックしている GUI エディターのセッション。
// coreEvents と同じ理由でモジュール内に保持する。
// 入力の制御は KeypressContext にあり全体に及ぶため、openFileInEditor の8か所の呼び出しすべてに ref を渡さなくてもここを参照できる必要がある。
// 記録するのは GUI を使う場合だけ。
// 端末エディターでは stdin が停止し、再起動キーが入力の判定箇所に届かない。
let activeGuiSession: ActiveGuiEditorSession | null = null;

/** A fully resolved external editor invocation. */
// 起動方法が確定した外部エディターの情報。
export interface ResolvedExternalEditor {
  /** Executable to spawn. */
  // 起動する実行ファイル。
  executable: string;
  /** Arguments that precede the file path. */
  // ファイルパスの前に渡す引数。
  args: string[];
  /**
   * True when the editor takes over the terminal (vim, nano, ...) and therefore
   * needs a full terminal handoff. GUI editors open in their own window.
   */
  // vim や nano のようにエディターが端末を引き受け、全面的な引き渡しが必要なら true。
  // GUI エディターは独立したウィンドウで開く。
  isTerminal: boolean;
  /** Human-readable name used in error messages, e.g. "Cursor" or "nvim". */
  // Cursor や nvim など、エラーメッセージで使う分かりやすいエディター名。
  displayName: string;
}

/**
 * Editors that open in their own window, mapped to the flag that makes them
 * block until the file is closed. Matched by basename, never by substring:
 * `EDITOR=/home/alice/code/bin/nvim` contains "code" but is a terminal editor,
 * and handing it `--wait` makes it exit immediately.
 *
 * Only editors known to support a wait flag belong here. Anything else (gedit,
 * notepad, ...) is left to the terminal branch, where spawnSync blocks on its
 * own — injecting an unsupported flag is how a launch turns into an instant
 * non-zero exit.
 */
// 独立したウィンドウで開くエディターと、対象ファイルが閉じるまで待たせるオプションの対応表。
// 部分文字列ではなくファイル名で照合する。
// たとえば /home/alice/code/bin/nvim には code が含まれるが端末エディターであり、--wait を渡すとすぐ終了してしまう。
// 待機オプションに対応すると分かっているものだけを登録する。
// gedit や notepad などは spawnSync 自体が待機する端末側の経路に任せ、未対応オプションを渡してすぐ異常終了させるのを防ぐ。
const GUI_EDITOR_WAIT_FLAGS = new Map<string, string>([
  ['code', '--wait'],
  ['code-insiders', '--wait'],
  ['codium', '--wait'],
  ['vscodium', '--wait'],
  ['cursor', '--wait'],
  ['windsurf', '--wait'],
  ['zed', '--wait'],
  ['zeditor', '--wait'],
  ['atom', '--wait'],
  ['agy', '--wait'],
  ['antigravity', '--wait'],
  ['subl', '-w'],
  ['sublime_text', '-w'],
]);

/**
 * Editors that understand `-i NONE` (skip the viminfo file, avoiding E138 in
 * restricted environments). Matched by basename so `/home/vi/bin/nano` does not
 * get `-i NONE`, where `-i` means autoindent and `NONE` becomes a second file.
 */
// viminfo を読み書きせず、制限環境の E138 を避ける -i NONE に対応するエディター。
// ファイル名で照合し、/home/vi/bin/nano には渡さない。
// nano の -i は自動インデントで、NONE は2つ目のファイルとして解釈される。
const VIMLIKE_BASENAMES = new Set(['vi', 'vim', 'nvim']);

/** Probe order when nothing is configured. GUI first — see resolveExternalEditor. */
// 設定がない場合にエディターの有無を調べる順番。
// GUI を先に試す。
// resolveExternalEditor を参照。
const FALLBACK_EDITORS: readonly EditorType[] = [
  'vscode',
  'cursor',
  'windsurf',
  'vim',
];

/**
 * Last-resort probes that have no `EditorType`. `editorCommands.vim` only lists
 * `vim`, so a bare-bones box (busybox, minimal SSH target) that ships `vi` but
 * not `vim` would otherwise report "no editor available" while a perfectly good
 * one sits on PATH.
 */
// EditorType を持たない最後の候補。
// editorCommands.vim の一覧には vim しかないため、BusyBox や最小構成の SSH 接続先など vi だけを備える環境では、この確認がないと PATH 上にエディターがあるのに利用不能とされる。
const RAW_TERMINAL_FALLBACKS = ['vi', 'nano'];

// 【補足】パスからファイル名だけを取り出し、小文字化と Windows の拡張子除去をして照合用の名前にする。
// 例: "C:\Program Files\Code.EXE" → "code"。
function commandBasename(executable: string): string {
  return basename(executable)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '');
}

// 【補足】設定で選ばれたエディター種別（EditorType）に渡す追加引数。GUI なら --wait、vim 系なら -i NONE。
function argsForEditorType(editor: EditorType): string[] {
  if (isGuiEditor(editor)) {
    return ['--wait'];
  }
  return editor === 'vim' || editor === 'neovim' ? ['-i', 'NONE'] : [];
}

function fromEditorType(editor: EditorType): ResolvedExternalEditor {
  return {
    executable: getEditorCommand(editor),
    args: argsForEditorType(editor),
    isTerminal: !isGuiEditor(editor),
    displayName: getEditorDisplayName(editor),
  };
}

// 【補足】$VISUAL / $EDITOR の値（例: "code --wait"、"/usr/bin/nvim"）を実行ファイルと引数に分け、
// GUI エディターならファイルが閉じるまで待つフラグを、vim 系なら -i NONE を補う。
// 注意: 空白で単純に分割するので、空白を含むパスやクォートには対応しない。
function fromEnvCommand(command: string): ResolvedExternalEditor {
  const [executable = '', ...args] = command.split(/\s+/);
  const name = commandBasename(executable);
  const waitFlag = GUI_EDITOR_WAIT_FLAGS.get(name);
  const isGui = waitFlag !== undefined;

  if (isGui) {
    // Exact-token check, not substring: the user may already have supplied the
    // flag, and a substring test would also match e.g. `--waitfor`.
    // 部分一致ではなく引数全体で照合する。
    // ユーザーがすでに同じフラグを渡していることがあり、部分一致だと --waitfor などの別の引数にも一致してしまう。
    if (!args.includes('-w') && !args.includes('--wait')) {
      args.push(waitFlag);
    }
  } else if (VIMLIKE_BASENAMES.has(name)) {
    args.push('-i', 'NONE');
  }

  return {
    executable,
    args,
    // Anything outside the GUI whitelist is assumed to be a terminal editor.
    // Guessing wrong in that direction costs nothing; guessing GUI adds
    // `--wait`, which most terminal editors reject outright.
    // GUI 向けの一覧にないものは端末エディターとみなす。
    // この向きに判定を誤っても問題はないが、GUI と誤判定して --wait を追加すると、多くの端末エディターは即座に拒否する。
    isTerminal: !isGui,
    displayName: name || executable,
  };
}

/**
 * The GUI editor hosting this terminal, if any.
 *
 * Relies on the askpass paths rather than terminal env vars: `TERM_PROGRAM` is
 * 'vscode' for VS Code *and* every fork of it, and `CURSOR_TRACE_ID` is not
 * always set (verified absent in Cursor 3.12.17), so terminal env vars report
 * vscode while running inside Cursor. The askpass paths name the actual app
 * bundle.
 */
// この端末を組み込んでいる GUI エディターを識別する。
// 端末の環境変数ではなく askpass のパスを使う。
// TERM_PROGRAM は VS Code とそこから派生したすべてのエディターで vscode になり、CURSOR_TRACE_ID がない場合もある（Cursor 3.12.17 で確認済み）。
// そのため Cursor 内でも環境変数は vscode を示すが、askpass のパスには実際のアプリの名前が入る。
function guiEditorForHostIde(): EditorType | undefined {
  const host =
    process.env['VSCODE_GIT_ASKPASS_NODE'] ??
    process.env['VSCODE_GIT_ASKPASS_MAIN'] ??
    '';
  if (!host) {
    return undefined;
  }
  if (/cursor/i.test(host)) {
    return 'cursor';
  }
  if (/windsurf/i.test(host)) {
    return 'windsurf';
  }
  if (/vscodium/i.test(host)) {
    return 'vscodium';
  }
  if (/antigravity/i.test(host)) {
    return 'antigravity';
  }
  return 'vscode';
}

/**
 * Resolves which editor to launch: preferred setting, then $VISUAL / $EDITOR,
 * then a probe of editors that are actually installed. Returns undefined when
 * nothing usable is available — callers should surface that rather than
 * guessing, since spawning an editor that isn't there just fails opaquely.
 */
// 起動するエディターを、優先設定、VISUAL または EDITOR、実際にインストールされているエディターの探索の順に選ぶ。
// 使えるものがなければ undefined を返す。
// 存在しないエディターを推測して起動しても失敗理由が分かりにくいため、呼び出し側で利用できないことを伝える。
export function resolveExternalEditor(
  preferredEditorType?: EditorType,
): ResolvedExternalEditor | undefined {
  // isEditorAvailable() rather than a raw command lookup: getEditorCommand()
  // returns its last candidate even when nothing is installed.
  // A configured-but-missing editor falls through instead of failing outright.
  // 単純なコマンド検索ではなく isEditorAvailable() を使う。
  // getEditorCommand() は何もインストールされていなくても最後の候補を返すため。
  // 設定されたエディターが見つからなければ、そこで失敗せず次の候補を試す。
  if (preferredEditorType && isEditorAvailable(preferredEditorType)) {
    return fromEditorType(preferredEditorType);
  }

  const envCommand = (process.env['VISUAL'] || process.env['EDITOR'])?.trim();
  if (envCommand) {
    return fromEnvCommand(envCommand);
  }

  // Nothing configured. Probe for an editor that actually exists, GUI first: a
  // GUI editor opens in its own window and needs no terminal handoff — and the
  // terminal handoff is the path that breaks, with vi exiting 1 the moment it
  // cannot take over the terminal.
  // 設定がない場合は、実在するエディターを GUI 優先で探す。
  // GUI は独立したウィンドウを使い、端末の引き渡しは不要。
  // 引き渡しに失敗する環境では vi が端末を引き受けられず、すぐに終了コード 1 を返してしまう。
  // 【補足】VS Code などの統合ターミナル内で動いているならそのエディターを最優先で試し、
  // 次に FALLBACK_EDITORS の順。indexOf による条件は同じエディターの二重チェックを避けるため。
  const hostGui = guiEditorForHostIde();
  const order = hostGui ? [hostGui, ...FALLBACK_EDITORS] : FALLBACK_EDITORS;
  const probed = order.find(
    (editor, index) =>
      order.indexOf(editor) === index && isEditorAvailable(editor),
  );
  if (probed) {
    return fromEditorType(probed);
  }

  for (const cmd of RAW_TERMINAL_FALLBACKS) {
    if (commandExists(cmd)) {
      return {
        executable: cmd,
        args: VIMLIKE_BASENAMES.has(cmd) ? ['-i', 'NONE'] : [],
        isTerminal: true,
        displayName: cmd,
      };
    }
  }

  if (process.platform === 'win32') {
    return {
      executable: 'notepad',
      args: [],
      isTerminal: false,
      displayName: 'Notepad',
    };
  }

  return undefined;
}

/**
 * Opens a file in an external editor and waits for it to close.
 * Emits CoreEvent.ExternalEditorOpening before launching the editor and
 * CoreEvent.ExternalEditorClosed after, so the Ink layer can suspend/resume
 * stdin and — for terminal editors only — hand over the whole terminal.
 *
 * Surfaces failures to the user itself, exactly once, then rethrows so callers
 * can skip their success path. Most of the eight call sites swallow the
 * rejection (some with a comment saying errors are reported here), so this has
 * to be the single reporting point — pushing it onto callers makes those paths
 * fail silently.
 *
 * @param filePath Path to the file to open
 * @param stdin The stdin stream from Ink/Node (unused, kept for API compat)
 * @param setRawMode Function to toggle raw mode (unused, kept for API compat)
 * @param preferredEditorType The user's preferred editor from config
 */
// 指定したファイルを外部エディターで開き、閉じるまで待つ。
// 起動前に CoreEvent.ExternalEditorOpening、終了後に CoreEvent.ExternalEditorClosed を通知し、Ink が stdin を一時停止・再開し、端末エディターに限って端末全体を引き渡せるようにする。
// 失敗はここで一度だけ利用者に示してから再送出し、呼び出し側が正常終了時の処理を飛ばせるようにする。
// 8か所の呼び出し元の多くは拒否を受け流し、ここでの報告に依存しているので、報告をそちらに移すと失敗が表示されない。
// filePath は開くファイル、preferredEditorType は設定したエディター。
// stdin と setRawMode は API の互換性のために残した未使用の引数。
export async function openFileInEditor(
  filePath: string,
  stdin: ReadStream | null | undefined,
  setRawMode: ((mode: boolean) => void) | undefined,
  preferredEditorType?: EditorType,
): Promise<void> {
  const editor = resolveExternalEditor(preferredEditorType);
  if (!editor) {
    const err = new Error(NO_EDITOR_AVAILABLE_ERROR);
    coreEvents.emitFeedback('warning', err.message, err);
    throw err;
  }

  // 【補足】ここから先の流れ:
  // 1. ExternalEditorOpening イベントを出す → Ink 側が stdin を止める（端末エディターなら画面も明け渡す）。
  // 2. 端末エディター: spawnSync（stdio: 'inherit'）で同期実行。起動失敗・非 0 終了は fail() で通知して例外。
  // 3. GUI エディター: spawn して 'close' イベントを Promise で待つ。待機中は activeGuiSession に記録して再オープン可能にする。
  // 4. 成否にかかわらず finally で ExternalEditorClosed を出し、入力を再開させる。
  // fail() は警告をユーザーに表示（emitFeedback）したうえで Error を返すヘルパー。
  const { executable, args, isTerminal, displayName } = editor;
  const spawnArgs = [...args, filePath];
  const hint = 'Run /editor to pick a different editor.';
  const fail = (message: string): Error => {
    const err = new Error(message);
    coreEvents.emitFeedback('warning', message, err);
    return err;
  };

  coreEvents.emit(CoreEvent.ExternalEditorOpening, { isTerminal });

  try {
    if (isTerminal) {
      const result = spawnSync(executable, spawnArgs, {
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
      if (result.error) {
        throw fail(
          `Failed to launch ${displayName}: ${result.error.message}. ${hint}`,
        );
      }
      if (typeof result.status === 'number' && result.status !== 0) {
        throw fail(
          `${displayName} exited with status ${result.status}. ${hint}`,
        );
      }
    } else {
      // Published before the spawn so Ctrl+X works from the first moment the
      // gate is locked — the Opening event that locks it has already fired.
      // 入力をロックする Opening イベントはすでに発生している。
      // ロック直後から Ctrl+X を使えるよう、プロセスの起動前にセッション情報を公開する。
      const session: ActiveGuiEditorSession = {
        filePath,
        executable,
        args,
        displayName,
      };
      activeGuiSession = session;
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(executable, spawnArgs, {
            // Not 'inherit': a GUI editor needs no terminal, and we no longer
            // hide behind the alt screen. The `code`/`cursor` launchers are
            // shell wrappers that can write to stderr, which would land in the
            // live frame and corrupt the UI until the next full repaint.
            // stderr is piped rather than dropped so a failure is diagnosable.
            // GUI エディターは端末を必要とせず、背後を代替画面で隠してもいないため、標準入出力をそのまま継承させない。
            // code や cursor の起動用シェルは stderr に書くことがあり、実行中の画面に混入すると次の全面再描画まで表示が崩れる。
            // 失敗を調査できるよう、stderr は破棄せずパイプで受け取る。
            stdio: ['ignore', 'ignore', 'pipe'],
            shell: process.platform === 'win32',
          });

          // Must be drained, or a chatty wrapper filling the pipe buffer would
          // block the child forever. Capped so it cannot grow without bound.
          // 出力量の多いラッパーでパイプのバッファが満杯になり、子プロセスが止まらないよう読み続ける。
          // 保持量には上限を設ける。
          let stderr = '';
          child.stderr?.on('data', (chunk: Buffer | string) => {
            if (stderr.length < MAX_CAPTURED_STDERR) {
              stderr += chunk.toString();
            }
          });

          child.on('error', (err) => {
            reject(
              fail(`Failed to launch ${displayName}: ${err.message}. ${hint}`),
            );
          });

          child.on('close', (status) => {
            if (typeof status === 'number' && status !== 0) {
              // Keep the user-facing text short; the launcher's own words go
              // to the run log, which is where the last round of this bug was
              // eventually diagnosed from.
              // ユーザー向けの文面は短くし、起動プログラム自身のメッセージは実行ログに残す。
              // 以前も最終的にそのログから原因を特定できた。
              const detail = stderr.trim().slice(0, MAX_CAPTURED_STDERR);
              if (detail) {
                runLogger.warn(`${displayName} stderr: ${detail}`);
              }
              reject(
                fail(`${displayName} exited with status ${status}. ${hint}`),
              );
            } else {
              resolve();
            }
          });
        });
      } finally {
        // Identity compare, not an unconditional clear: two GUI sessions can
        // overlap (the gate is a boolean and never promised mutual exclusion),
        // and the first one to finish must not wipe the later one's slot —
        // that would silently kill its Ctrl+X with no error anywhere.
        // 無条件に消去せず、セッションの同一性を比較する。
        // 入力ロックは排他を保証しない真偽値なので、2つの GUI セッションが重なりうる。
        // 先に終わった方が後の方の記録まで消すと、エラーを出さずに Ctrl+X が使えなくなる。
        if (activeGuiSession === session) {
          activeGuiSession = null;
        }
      }
    }
  } finally {
    coreEvents.emit(CoreEvent.ExternalEditorClosed, { isTerminal });
  }
}

/**
 * Reopens the file the active GUI editor session is holding, in the same
 * editor — the escape hatch for a window that got buried behind other windows
 * or closed by accident. No-op when no GUI session is live, which also covers
 * the terminal editor path (it never records a session) and the case where no
 * editor resolved at all.
 *
 * Deliberately emits neither ExternalEditorOpening nor ExternalEditorClosed.
 * The input gate unlocks on any Closed — a boolean that fails open, see
 * `inputLockedRef` in KeypressContext — so a second event pair would release
 * the gate while the original editor is still open, bringing back the echo
 * bug the gate exists to prevent.
 *
 * Fire-and-forget by design: the session's original child still decides when
 * the session ends, so there is nothing here worth awaiting, and nothing may
 * reject into the keypress pipeline that calls this.
 *
 * Reuses the editor resolved when the session started rather than resolving
 * again: `/editor` may have changed the preference meanwhile, and this has to
 * reopen the same file in the same editor, not open a different one.
 */
// 現在の GUI セッションが開いているファイルを、同じエディターで再度開く。
// ウィンドウがほかの背後に隠れたり、誤って閉じられたりした場合に使う。
// GUI セッションがなければ何もしない。
// 端末エディターを使う場合やエディターが見つからなかった場合も含む。
// ここからは ExternalEditorOpening も ExternalEditorClosed も通知しない。
// KeypressContext の inputLockedRef はどの Closed でも解除される真偽値なので、イベントをもう1組送ると最初のエディターが開いたままロックを解除し、入力エコーの不具合が再発する。
// セッションの終了は元の子プロセスが決めるため、ここでは完了を待たず、呼び出し元のキー処理にも失敗を漏らさない。
// その間に /editor で設定が変わっても同じファイルを同じエディターで開く必要があるので、再探索せず開始時に決めたエディターを使う。
export function relaunchActiveExternalEditor(): void {
  const session = activeGuiSession;
  if (!session) {
    return;
  }

  const { filePath, executable, args, displayName } = session;
  try {
    const child = spawn(executable, [...args, filePath], {
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: process.platform === 'win32',
    });

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_CAPTURED_STDERR) {
        stderr += chunk.toString();
      }
    });

    child.on('error', (err) => {
      // Worth surfacing: unlike the original launch, the UI keeps rendering
      // during a GUI session, so the user actually sees this.
      // 最初の起動時と違って GUI セッション中も UI の描画が続き、ユーザーに実際に見えるので通知する意味がある。
      coreEvents.emitFeedback(
        'warning',
        `Failed to reopen ${displayName}: ${err.message}`,
        err,
      );
    });

    child.on('close', (status) => {
      // A non-zero exit here only means this extra window was dismissed. The
      // session's own child is what reports real failures, so this is log-only.
      // この追加ウィンドウの終了コードが 0 以外でも、単にそれが閉じられただけの場合がある。
      // 実際の失敗は元の子プロセスが報告するので、ここはログだけに残す。
      if (typeof status === 'number' && status !== 0) {
        const detail = stderr.trim().slice(0, MAX_CAPTURED_STDERR);
        runLogger.warn(
          `${displayName} reopen exited with status ${status}${
            detail ? `: ${detail}` : ''
          }`,
        );
      }
    });
  } catch (err) {
    // spawn can still throw synchronously (EMFILE, bad shell on Windows).
    // Never let that escape into the keypress pipeline.
    // spawn は EMFILE や Windows の不正なシェルなどで同期的に例外を投げることもある。
    // キー入力処理には漏らさない。
    runLogger.warn(`Failed to reopen ${displayName}: ${String(err)}`);
  }
}
