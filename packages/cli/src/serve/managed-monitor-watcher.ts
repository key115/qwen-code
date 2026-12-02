/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { ManagedChildRunSupervisor } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { sanitizeChildEnv } from '@qwen-code/qwen-code-core/utils/sanitize-child-env.js';
import type {
  MonitorWatchExecutor,
  MonitorWatchHandle,
} from './hosted-monitor-loop.js';

// H3 of #12827: the managed-runtime worker's cgroup watch for one Monitor.
// It owns nothing the record owns: it spawns the watch command under a unit
// derived from the execution identity, splits stdout into the lines the
// observation loop buffers (with the Legacy partial-line cap), and reports
// the watch's physical end exactly once — natural exit versus mid-run
// failure. The durable capture keeps both streams byte-exact; only stdout
// carries observation lines — the Legacy watch's own discipline. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: Managed Runtime ワーカーで 1 つの Monitor を実行する cgroup 監視。
// レコード（永続記録）が所有するものは何も所有しない。実行 ID から導いたユニット名で
// 監視コマンドを起動し、stdout を観測ループがバッファする行に分割し（Legacy と同じ
// 不完全行の上限付き）、監視の物理的な終了を正確に 1 回だけ報告する（自然終了か、
// 実行途中の失敗か）。永続キャプチャは両ストリームをバイト単位で正確に保持するが、
// 観測行を運ぶのは stdout のみ — これは Legacy の監視と同じ規律である。
// 詳細は docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。
//
// 【補足】このファイルの役割: hosted-monitor-loop.ts の MonitorWatchExecutor インターフェースを
// Managed Runtime 向けに実装する。プロセス起動は ManagedChildRunSupervisor（cgroup/ユニットで
// 子プロセスを監督する core 側の仕組み）に任せる。
// 生成元: managed-runtime-tool-executor.ts（new ManagedMonitorWatcher(backgroundSupervisor)）。

/** A partial line beyond this many bytes is dropped, like the Legacy cap. （この長さを超えた不完全行は、Legacy の上限と同様に破棄される） */
// 【注意: 実装との差異】名前とコメントは「バイト」だが、実際の比較は remainder.length
// （JS 文字列の UTF-16 コード単位数）で行っており、マルチバイト文字ではバイト数と一致しない。
const MONITOR_PARTIAL_LINE_CAP_BYTES = 4096;

// 【補足】`implements` は Java と同じくインターフェース実装の宣言（TS は構造的型付けなので
// 省略しても型が合えば代入可能だが、明示すると実装漏れをコンパイル時に検出できる）。
export class ManagedMonitorWatcher implements MonitorWatchExecutor {
  constructor(private readonly supervisor: ManagedChildRunSupervisor) {}

  // 【補足】監視コマンドを起動してハンドルを返す。
  // - command.command: シェルで実行するコマンド文字列（空なら例外）
  // - onLine: stdout の 1 行ごとのコールバック（空行は通知しない）
  // - onExit: 終了時に 1 回だけ呼ばれる（failed=true は 'error' イベント＝起動/実行の失敗）
  // - identity: ユニット名・作業ディレクトリ・生出力チャンクの受け口（省略時は乱数ユニット名と cwd）
  // `Parameters<F>[3]` は関数型 F の 4 番目の引数の型を取り出す型ユーティリティ。
  async start(
    command: Readonly<Record<string, unknown>>,
    onLine: (line: string) => void,
    onExit: (failed: boolean) => void,
    identity?: Parameters<MonitorWatchExecutor['start']>[3],
  ): Promise<MonitorWatchHandle> {
    const text = command['command'];
    if (typeof text !== 'string' || text.length === 0)
      throw new Error('Monitor watch names no command.');
    const shell = getShellConfiguration();
    const unitName = identity?.unitName ?? `qwen-mon-${randomUUID()}`;
    const cwd = identity?.cwd ?? process.cwd();
    // A StringDecoder keeps a multi-byte rune intact when a chunk ends
    // inside it; a blank line consumes no observation, like the Legacy
    // emit path, while onChunk carries the stdout raw.
    // StringDecoder は、チャンクがマルチバイト文字の途中で切れても文字を壊さずに保つ。
    // 空行は Legacy の出力経路と同様に観測を消費しない。一方 onChunk は stdout を生のまま運ぶ。
    const decoder = new StringDecoder('utf8');
    let remainder = '';
    const watch = await this.supervisor.start({
      unitName,
      executable: shell.executable,
      args: [...shell.argsPrefix, text],
      env: sanitizeChildEnv(),
      cwd,
      // 【補足】出力チャンクごとの処理: まず生チャンクをキャプチャへ渡し、stdout だけを
      // 改行で行に分割して onLine へ。改行が来ないまま上限を超えた残りは捨てる。
      onOutput: (stream, chunk) => {
        identity?.onChunk?.(stream, chunk);
        if (stream !== 'stdout') return;
        remainder += decoder.write(chunk);
        let at = remainder.indexOf('\n');
        while (at >= 0) {
          const line = remainder.slice(0, at);
          remainder = remainder.slice(at + 1);
          if (line.length > 0) onLine(line);
          at = remainder.indexOf('\n');
        }
        if (remainder.length > MONITOR_PARTIAL_LINE_CAP_BYTES) remainder = '';
      },
    });
    // 【補足】終了処理は exited フラグで 1 回だけ実行する（'exit' と 'error' の両方が来ても安全）。
    // デコーダーに残ったバイトと末尾の改行なし行を最後に onLine へ流してから onExit を呼ぶ。
    let exited = false;
    const end = (failed: boolean) => {
      if (exited) return;
      exited = true;
      remainder += decoder.end();
      if (remainder.length > 0) {
        onLine(remainder);
        remainder = '';
      }
      onExit(failed);
    };
    watch.child.once('exit', () => end(false));
    watch.child.once('error', () => end(true));
    // A watch faster than this await's continuation may have emitted its
    // exit already; the check phase is after every awaiting caller, so the
    // host still attaches before the end reports.
    // この await の続きが実行されるより速く終わった監視は、既に exit を発火済みかもしれない。
    // setImmediate の check フェーズは await している呼び出し元すべての後に来るので、
    // 終了が報告される前にホストはハンドルを受け取れる。
    // 【補足】イベントループ: Promise の継続（マイクロタスク）は setImmediate（check フェーズ）より
    // 先に実行される。そのため start() の戻り値を受け取った後で end() が呼ばれる。
    if (watch.child.exitCode != null || watch.child.signalCode != null)
      setImmediate(() => end(false));
    return {
      receipt: {
        unitName,
        pid: watch.child.pid ?? 0,
        started: true,
      },
      process: watch,
      // 【補足】5 秒の猶予で停止し、終了の証拠が得られた（null でない）かを真偽値で返す。
      terminate: async () => (await watch.terminate(5_000)) !== null,
    };
  }
}
