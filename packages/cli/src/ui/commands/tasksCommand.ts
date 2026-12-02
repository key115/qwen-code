/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/tasks` コマンドの定義。バックグラウンドで動いているタスク
// （サブエージェント AgentTask、バックグラウンドシェル ShellTask、監視 MonitorTask）の一覧をテキストで出力する。
// 各タスクは Config の 3 つのレジストリ（getBackgroundTaskRegistry / getBackgroundShellRegistry /
// getMonitorRegistry、いずれも packages/core 側）から取得し、開始時刻順に並べて 1 行ずつ表示する。
// 対話モードではフッターの「Background tasks」ピルから開く詳細ダイアログの方が高機能なので、その案内も出す。

import {
  buildBackgroundEntryLabel,
  type AgentTask,
  type MonitorTask,
  type ShellTask,
} from '@qwen-code/qwen-code-core';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { formatDuration } from '../utils/formatters.js';
import { stripUnsafeCharacters } from '../utils/textUtils.js';

// 【補足】3 種類のタスクのユニオン型。各型は `kind`（'agent' | 'shell' | 'monitor'）を持つ判別可能ユニオンなので、
// switch (entry.kind) の各 case 内では TypeScript が entry の型を自動的に絞り込む。
type TaskEntry = AgentTask | ShellTask | MonitorTask;

// 【補足】タスクの状態を人が読める文字列にする（例: "failed: <エラー>"、"completed (exit 0)"）。
// 以下の各関数の default 節にある `const _exhaustive: never = ...` は網羅性チェック（exhaustiveness check）の定石。
// すべての case を処理していれば到達し得ないので never 型に代入でき、将来 kind や status に新しい値が
// 増えて case を書き忘れるとコンパイルエラーになる（Java の sealed + switch パターンの網羅検査に相当）。
function statusLabel(entry: TaskEntry): string {
  switch (entry.kind) {
    case 'agent': {
      // Bind to a local so the `never`-typed default below operates on a
      // narrow-able value. Using `entry.status` directly inside the default
      // hits TS narrowing the whole `entry` to `never` after the case arms
      // exhaust the discriminated union, breaking the `.status` access.
      //
      // 日本語
      // ローカル変数に束縛し、下の `never` 型の default が絞り込み可能な値に対して働くようにする。
      // default 内で `entry.status` を直接使うと、case が判別可能ユニオンを網羅した後で TS が `entry` 全体を
      // `never` に絞り込んでしまい、`.status` へのアクセスが壊れる。
      const status = entry.status;
      switch (status) {
        case 'completed':
          return 'completed';
        case 'failed':
          return `failed: ${entry.error ?? 'unknown error'}`;
        case 'cancelled':
          return 'cancelled';
        case 'paused':
          return entry.resumeBlockedReason
            ? `paused (resume blocked): ${entry.resumeBlockedReason}`
            : 'paused';
        case 'running':
          return 'running';
        default: {
          const _exhaustive: never = status;
          throw new Error(
            `statusLabel(agent): unknown status: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    }
    case 'shell': {
      const status = entry.status;
      switch (status) {
        case 'completed':
          return `completed (exit ${entry.exitCode ?? '?'})`;
        case 'failed':
          return `failed: ${entry.error ?? 'unknown error'}`;
        case 'cancelled':
          return 'cancelled';
        case 'running':
          return 'running';
        default: {
          const _exhaustive: never = status;
          throw new Error(
            `statusLabel(shell): unknown status: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    }
    case 'monitor': {
      // Append eventCount as a glanceable signal for activity. error (set
      // on `failed` and on auto-stopped `completed`) is included verbatim.
      //
      // 日本語
      // 活動状況をひと目で分かるよう、イベント数（eventCount）を付け加える。error（`failed` のときと、
      // 自動停止した `completed` のときに設定される）はそのまま含める。
      const events = `${entry.eventCount} event${entry.eventCount === 1 ? '' : 's'}`;
      const status = entry.status;
      switch (status) {
        case 'completed':
          return entry.error
            ? `completed (${entry.error}, ${events})`
            : `completed (exit ${entry.exitCode ?? '?'}, ${events})`;
        case 'failed':
          return `failed: ${entry.error ?? 'unknown error'} (${events})`;
        case 'cancelled':
          return `cancelled (${events})`;
        case 'running':
          return `running (${events})`;
        default: {
          const _exhaustive: never = status;
          throw new Error(
            `statusLabel(monitor): unknown status: ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    }
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `statusLabel: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

// 【補足】タスクの説明ラベル: エージェントは buildBackgroundEntryLabel()（core 側）、シェルは実行コマンド、
// 監視は説明文を使う。
function taskLabel(entry: TaskEntry): string {
  switch (entry.kind) {
    case 'agent':
      return buildBackgroundEntryLabel(entry);
    case 'shell':
      return entry.command;
    case 'monitor':
      return entry.description;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `taskLabel: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

// 【補足】種類ごとに異なる ID プロパティ（agentId / shellId / monitorId）を共通の取り出し方にまとめる。
function taskId(entry: TaskEntry): string {
  switch (entry.kind) {
    case 'agent':
      return entry.agentId;
    case 'shell':
      return entry.shellId;
    case 'monitor':
      return entry.monitorId;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `taskId: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

function taskOutputPath(entry: TaskEntry): string | undefined {
  switch (entry.kind) {
    case 'agent':
    case 'shell':
      return entry.outputFile;
    case 'monitor':
      // Monitors stream to the agent via task_notification rather than a
      // file on disk — no output path to surface here.
      // 日本語: 監視タスクはディスク上のファイルではなく task_notification でエージェントへ
      // ストリーム送信するので、ここで表示する出力パスは無い。
      return undefined;
    default: {
      const _exhaustive: never = entry;
      throw new Error(
        `taskOutputPath: unknown TaskEntry kind: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

export const tasksCommand: SlashCommand = {
  name: 'tasks',
  get description() {
    return t(
      'List background tasks (text dump — interactive dialog opens via the footer pill)',
    );
  },
  kind: CommandKind.BUILT_IN,
  // Kept on all three modes: the interactive dialog (reachable via ↓ +
  // Enter on the footer Background tasks pill) is the richer surface
  // when a TTY is available, but `non_interactive` and `acp` consumers
  // (headless `-p`, IDE bridges, SDK) have no dialog and rely on this
  // text dump as the only way to inspect background task state. See the
  // interactive-mode hint at the top of the output for the soft redirect.
  //
  // 日本語
  // 3 モードすべてで有効にしている。TTY が使えるなら対話ダイアログ（フッターの Background tasks ピルで
  // ↓ + Enter）の方が充実しているが、`non_interactive` と `acp` の利用側（ヘッドレスの `-p`、IDE ブリッジ、SDK）
  // にはダイアログが無く、バックグラウンドタスクの状態を調べる唯一の手段がこのテキスト出力になる。
  // 対話モードでの穏やかな誘導は、出力の先頭に出す案内文を参照。
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (context) => {
    const { config } = context.services;
    if (!config) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: 'Config not available.',
      };
    }

    // Each registry already tags entries with `kind`, so no per-entry
    // mapping is needed here — just spread into a single sorted list.
    //
    // 日本語
    // 各レジストリが既にエントリへ `kind` を付けているので、ここで 1 件ずつ変換する必要はない。
    // スプレッド構文で 1 つのリストにまとめ、開始時刻の昇順でソートするだけ。
    const agentEntries: AgentTask[] = [
      ...config.getBackgroundTaskRegistry().getAll(),
    ];
    const shellEntries: ShellTask[] = [
      ...config.getBackgroundShellRegistry().getAll(),
    ];
    const monitorEntries: MonitorTask[] = [
      ...config.getMonitorRegistry().getAll(),
    ];
    const entries: TaskEntry[] = [
      ...agentEntries,
      ...shellEntries,
      ...monitorEntries,
    ].sort((a, b) => a.startTime - b.startTime);

    if (entries.length === 0) {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: 'No background tasks.',
      };
    }

    const now = Date.now();
    const lines: string[] = [];
    // Soft redirect: in interactive mode the dialog is richer (per-entry
    // detail view, live updates, cancel keybinding). Don't show the hint
    // in non_interactive / acp — those consumers have no dialog to point
    // at and the noise just clutters their output. The wording avoids
    // pinning a single-key path because Down may pass through the Arena
    // agent tab bar first when subagents are present (`InputPrompt`
    // focus chain: agent tab bar → bg pill); calling it "the footer
    // Background tasks pill" lets the user reach it however the focus
    // chain routes them today.
    //
    // 日本語
    // 穏やかな誘導: 対話モードではダイアログの方が充実している（エントリごとの詳細表示、ライブ更新、
    // キャンセル用キー操作）。non_interactive / acp では案内を出さない。そちらの利用側には案内先の
    // ダイアログが無く、余計な出力になるだけだから。文言で特定のキー操作経路に限定していないのは、
    // サブエージェントがいると ↓ キーが先に Arena のエージェントタブバーを経由することがあるため
    // （`InputPrompt` のフォーカス順: エージェントタブバー → バックグラウンドピル）。「フッターの
    // Background tasks ピル」と呼べば、その時点のフォーカス順がどうであれユーザーはたどり着ける。
    if (context.executionMode === 'interactive') {
      lines.push(
        t(
          'Tip: focus the Background tasks pill in the footer (use ↓ from an empty composer) and press Enter for the interactive dialog with detail view + live updates.',
        ),
        '',
      );
    }
    lines.push(`Background tasks (${entries.length} total)`, '');
    // 【補足】1 行の形式: `[ID] 状態  経過時間 pid=プロセスID  ラベル`。終了していないタスクは現在時刻までの
    // 経過時間を表示する（endTime が undefined なら `??` で now を使う）。出力ファイルがあれば次の行に表示。
    for (const entry of entries) {
      const endTime = entry.endTime ?? now;
      const runtime = formatDuration(endTime - entry.startTime, {
        hideTrailingZeros: true,
      });
      const pidPart =
        (entry.kind === 'shell' || entry.kind === 'monitor') &&
        entry.pid !== undefined
          ? ` pid=${entry.pid}`
          : '';
      lines.push(
        `[${taskId(entry)}] ${statusLabel(entry)}  ${runtime}${pidPart}  ${taskLabel(entry)}`,
      );
      const outputPath = taskOutputPath(entry);
      if (outputPath) {
        lines.push(`            output: ${outputPath}`);
      }
    }

    // Defense in depth: registry entries carry user-supplied / process-
    // supplied strings (description, command, error from spawn / settle).
    // A maliciously-crafted value could otherwise reach the terminal
    // verbatim and corrupt display via:
    //   - ANSI escape sequences (CSI / OSC / SGR — start with ESC)
    //   - bare C0 control bytes (BEL 0x07 audible bell, BS 0x08 cursor
    //     back, VT 0x0B, FF 0x0C, …)
    //   - C1 control bytes (0x80–0x9F)
    //   - VT control sequences
    // `stripUnsafeCharacters` (textUtils.ts) handles all four classes in
    // one pass while preserving TAB / CR / LF that we genuinely need
    // for line breaks and tabular formatting. Wrapping the joined
    // output once covers every field — including any future kind's
    // fields — without per-site sanitization sprawl.
    //
    // 日本語
    // 多層防御: レジストリのエントリには、ユーザーやプロセスが与えた文字列（説明、コマンド、起動・終了時の
    // エラー）が含まれる。悪意を持って細工された値がそのまま端末に届くと、次の手段で表示を壊しうる:
    //   - ANSI エスケープシーケンス（CSI / OSC / SGR — ESC で始まる）
    //   - 単独の C0 制御バイト（BEL 0x07 ベル音、BS 0x08 カーソル後退、VT 0x0B、FF 0x0C など）
    //   - C1 制御バイト（0x80–0x9F）
    //   - VT 制御シーケンス
    // `stripUnsafeCharacters`（textUtils.ts）はこの 4 種類を 1 回の処理で除去しつつ、改行や表形式の
    // 整形に本当に必要な TAB / CR / LF は残す。結合後の出力全体を 1 回包むことで、将来追加される種類の
    // フィールドも含めてすべてを網羅でき、箇所ごとに無害化処理が散らばらずに済む。
    return {
      type: 'message' as const,
      messageType: 'info' as const,
      content: stripUnsafeCharacters(lines.join('\n')),
    };
  },
};
