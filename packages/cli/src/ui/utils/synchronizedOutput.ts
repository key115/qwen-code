/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターミナルの「同期出力（synchronized output、DEC private mode 2026）」
// を使い、1 フレーム分の書き込みをまとめて画面に反映させることでチラつき（flicker）を防ぐ。
// process.stdout.write をモンキーパッチ（実行時に関数を差し替え）し、最初の write の前に
// 開始シーケンス ESC[?2026h を出し、同じイベントループのタスク内の書き込みが終わった後
// （queueMicrotask）に終了シーケンス ESC[?2026l を出す。
// 主な呼び出し元: packages/cli/src/ui/startInteractiveUI.tsx の installSynchronizedOutput() 呼び出し
// （packages/cli/src/ui/opentui/a11y-screen-reader.ts はスクリーンリーダー時にこれを使わない判定を持つ）。
// 関連: software-cursor.ts（同期出力が無い環境でカーソル表示を切り替える）。

// 【補足】同期更新の開始/終了を指示する ANSI エスケープシーケンス（\u001B は ESC 文字）。
export const BEGIN_SYNCHRONIZED_UPDATE = '\u001B[?2026h';
export const END_SYNCHRONIZED_UPDATE = '\u001B[?2026l';

// 【補足】診断用の統計（フレーム数・開始/終了シーケンスの出力回数）。モジュール内の
// 可変シングルトンで保持し、スナップショット取得時はコピーを返す。
export interface SynchronizedOutputStatsSnapshot {
  synchronizedOutputFrameCount: number;
  synchronizedOutputBeginCount: number;
  synchronizedOutputEndCount: number;
}

const synchronizedOutputStats: SynchronizedOutputStatsSnapshot = {
  synchronizedOutputFrameCount: 0,
  synchronizedOutputBeginCount: 0,
  synchronizedOutputEndCount: 0,
};

// 【補足】パッチの二重適用を防ぐフラグ（プロセス全体で 1 回だけ）。
let installed = false;

export function getSynchronizedOutputStatsSnapshot(): SynchronizedOutputStatsSnapshot {
  return { ...synchronizedOutputStats };
}

export function resetSynchronizedOutputStats(): void {
  synchronizedOutputStats.synchronizedOutputFrameCount = 0;
  synchronizedOutputStats.synchronizedOutputBeginCount = 0;
  synchronizedOutputStats.synchronizedOutputEndCount = 0;
}

// 【補足】環境変数から、同期出力を使うべきか判定する。優先順位:
// 1. 無効化指定（QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT=1 / QWEN_CODE_SYNCHRONIZED_OUTPUT=0）→ false
// 2. 強制指定（QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT=1 / QWEN_CODE_SYNCHRONIZED_OUTPUT=1）→ true
// 3. tmux / SSH 経由 → false（【推測】途中経路が対応しているか保証できないため）
// 4. 対応が分かっているターミナル（WezTerm, iTerm2, Warp, Ghostty, kitty）→ true
// それ以外は false（安全側）。
export function terminalSupportsSynchronizedOutput(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    env['QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT'] === '1' ||
    env['QWEN_CODE_SYNCHRONIZED_OUTPUT'] === '0'
  ) {
    return false;
  }

  if (
    env['QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT'] === '1' ||
    env['QWEN_CODE_SYNCHRONIZED_OUTPUT'] === '1'
  ) {
    return true;
  }

  if (env['TMUX'] || env['SSH_TTY'] || env['SSH_CLIENT']) {
    return false;
  }

  const termProgram = env['TERM_PROGRAM'];
  // Warp's DECRQM 2026 probe answers status 2 (recognized, reset), so
  // synchronized updates are available there; without them Warp renders the
  // erase-then-rewrite pattern as flicker (issue #8557). Ghostty implements
  // synchronized output natively.
  //
  // 日本語
  // Warp は DECRQM 2026 の問い合わせにステータス 2（認識済み・リセット状態）を返すので、
  // 同期更新が使える。これが無いと Warp は「消してから書き直す」パターンをチラつきとして
  // 描画してしまう（issue #8557）。Ghostty は同期出力をネイティブに実装している。
  if (
    termProgram === 'WezTerm' ||
    termProgram === 'iTerm.app' ||
    termProgram === 'WarpTerminal' ||
    termProgram === 'ghostty'
  ) {
    return true;
  }

  const term = env['TERM'];
  return Boolean(env['KITTY_WINDOW_ID'] || term?.includes('kitty'));
}

// 【補足】stdout.write を差し替えて同期出力を有効にし、元に戻すための関数（アンインストーラ）を返す。
// 既にインストール済み・TTY でない・非対応ターミナルの場合は何もしない関数を返す。
// 仕組み:
// - フレーム外で write が呼ばれたら、開始シーケンスを書いて inFrame=true にし、
//   queueMicrotask(endFrame) で「現在の同期処理が終わった直後」に終了シーケンスを書く予約をする。
//   つまり同じタスク内で連続する write（Ink の 1 回の描画）が 1 フレームにまとまる。
// - プロセス終了時（'exit' イベント）にもフレームを閉じ、ターミナルが更新保留のまま残らないようにする。
export function installSynchronizedOutput(
  stdout: NodeJS.WriteStream = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  if (installed || !stdout.isTTY || !terminalSupportsSynchronizedOutput(env)) {
    return () => {};
  }

  const originalWrite = stdout.write;
  let inFrame = false;

  const writeControlSequence = (sequence: string) => {
    originalWrite.call(stdout, sequence);
  };

  const endFrame = () => {
    if (!inFrame) {
      return;
    }

    inFrame = false;
    synchronizedOutputStats.synchronizedOutputEndCount += 1;
    writeControlSequence(END_SYNCHRONIZED_UPDATE);
  };

  // 【補足】アロー関数ではなく function 式にしているのは、呼び出し時の this（ストリーム）を
  // そのまま originalWrite に渡すため。`this: NodeJS.WriteStream` は TypeScript で this の型を
  // 宣言する構文（実引数ではない）。`as typeof stdout.write` で元の write と同じ型として扱う。
  const patchedWrite = function (
    this: NodeJS.WriteStream,
    chunk: unknown,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) {
    if (!inFrame) {
      inFrame = true;
      synchronizedOutputStats.synchronizedOutputFrameCount += 1;
      synchronizedOutputStats.synchronizedOutputBeginCount += 1;
      writeControlSequence(BEGIN_SYNCHRONIZED_UPDATE);
      queueMicrotask(endFrame);
    }

    return originalWrite.call(
      this,
      chunk as string | Uint8Array,
      encodingOrCallback as BufferEncoding,
      callback,
    );
  } as typeof stdout.write;

  const exitHandler = () => {
    try {
      endFrame();
    } catch {
      // stdout may already be closed during process shutdown.
      // プロセス終了中は stdout が既に閉じている可能性がある（例外は無視する）。
    }
  };

  stdout.write = patchedWrite;
  installed = true;
  process.once('exit', exitHandler);

  // 【補足】アンインストーラ。他のコードがさらに write を差し替えていた場合は、
  // それを壊さないよう元に戻さない（自分のパッチが最上位のときだけ戻す）。
  return () => {
    if (stdout.write === patchedWrite) {
      endFrame();
      stdout.write = originalWrite;
    }
    process.removeListener('exit', exitHandler);
    installed = false;
  };
}
