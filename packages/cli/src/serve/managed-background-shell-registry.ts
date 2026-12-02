/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ManagedChildRunProcess,
  ChildRunExitEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import type {
  ManagedShellCapturePublisher,
  ManagedShellCaptureSink,
} from './managed-runtime-tool-executor.js';
import { constants } from 'node:os';

// H3 of #12827: the managed-runtime worker's registry of supervised
// background Shells. A start call settles with the durable handle while the
// physical process lives on here: the registry owns the hold that keeps the
// Runtime from being released, finishes the bounded output capture once the
// process ends, and answers terminate by the same evidence rules as the
// supervisor. Incremental output publication and record orchestration are
// the next increments; this registry only guarantees hold, bounded capture
// and a proven end.
//
// 日本語
// #12827 の H3: managed-runtime ワーカーが監督下で動かすバックグラウンド Shell のレジストリ。
// 開始呼び出しは永続的なハンドルで確定する一方、実際のプロセスはここで生き続ける。レジストリは
// Runtime が解放されないようにする保持（hold）を所有し、プロセス終了時に上限付きの出力キャプチャを
// 完了させ、停止要求には監督者（supervisor）と同じ証拠ルールで応答する。出力の逐次公開とレコードの
// 統括は次の段階の作業であり、このレジストリが保証するのは保持・上限付きキャプチャ・証明された終了だけ。
//
// 【補足】このファイルの役割（まとめ）: ManagedBackgroundShellRegistry は、ワーカー内で起動された
// バックグラウンド Shell をユニット名（unitName）で管理する。登録中のエントリーがある間は
// そのセッションの Runtime が「保持」され（hasHolds）、終了後は受領記録（receipt）をワーカー終了まで残す。
// 利用元: managed-runtime-tool-executor.ts（登録・停止・保持判定）、managed-context-worker.ts（生成）。
// 「証拠（evidence）」は core の managed-runtime/managed-child-run-supervisor.ts が返す終了の証明
// （終了コード/シグナル）で、
// null は「終了を証明できなかった」ことを表す。

// 【補足】バックグラウンド Shell 1 つの最終結果（受領記録）。
export interface BackgroundShellReceipt {
  readonly unitName: string;
  readonly evidence: ChildRunExitEvidence | null;
  /** The finalized output was not delivered, with its reason. （確定した出力が届けられなかった場合、その理由） */
  readonly captureError: string | null;
}

// 【補足】稼働中エントリー。process: 監督下の子プロセス、sink: 出力キャプチャの書き込み先、
// publisher: 確定した出力の公開先、identity: 結果ストアで期待される識別情報、completion: 終了処理の Promise。
interface Entry {
  readonly unitName: string;
  readonly sessionId: string;
  readonly process: ManagedChildRunProcess;
  readonly sink: ManagedShellCaptureSink;
  readonly publisher: ManagedShellCapturePublisher;
  readonly identity: ToolResultExpectedIdentity;
  /**
   * Set when any stop path (terminate/stopSession/stopAll) asks for the
   * process's end: the finalize then carries the platform-stop marker, so
   * the record can project `stop_requested` instead of a bare exit
   * (#13856 A8). A natural exit never sets it, and a stop the supervisor
   * cannot prove clears it again (#13930 R1-42). The mark belongs to the
   * unit's shared in-flight stop attempt, never to one caller: concurrent
   * stops on this unit merge into the same supervisor attempt, so an
   * early caller's unproven answer cannot erase the proof a late caller
   * earned (#14464 P2).
   *
   * 日本語
   * いずれかの停止経路（terminate/stopSession/stopAll）がプロセスの終了を求めたときに設定される。
   * すると確定処理（finalize）がプラットフォーム停止の印を付けるので、レコードは単なる終了ではなく
   * `stop_requested` として表現できる（#13856 A8）。自然終了では決して設定されず、監督者が証明できない
   * 停止の場合は再び解除される（#13930 R1-42）。この印は特定の呼び出し元ではなく、そのユニットで共有される
   * 進行中の停止試行に属する: 同じユニットへの同時停止は同じ監督者の試行に合流するので、先の呼び出し元の
   * 「証明できず」という応答が、後の呼び出し元が得た証明を消すことはない（#14464 P2）。
   */
  stopRequested: boolean;
  /** The unit's shared in-flight supervisor stop attempt. （そのユニットで共有される、進行中の監督者による停止試行） */
  stop: Promise<ChildRunExitEvidence | null> | null;
  completion: Promise<BackgroundShellReceipt>;
}

// 【補足】バックグラウンド Shell のレジストリ本体。entries は稼働中（保持あり）、finished は終了済みの受領記録。
export class ManagedBackgroundShellRegistry {
  private readonly entries = new Map<string, Entry>();
  // A completed entry's receipt stays until the worker ends: the Broker can
  // only ever know the Shell exited from here, and a repeated exited answer
  // is idempotent, so nothing is consumed on read.
  // 完了したエントリーの受領記録はワーカー終了まで残す: Broker が Shell の終了を知る手段はここしかなく、
  // 「終了済み」という応答を繰り返しても冪等なので、読み取りで消費（削除）はしない。
  private readonly finished = new Map<
    string,
    { readonly sessionId: string; readonly receipt: BackgroundShellReceipt }
  >();

  // 【補足】eofGraceMs: プロセス終了後、stdout/stderr のパイプ EOF を待つ猶予（既定 5 秒）。
  constructor(private readonly eofGraceMs = 5_000) {}

  get size(): number {
    return this.entries.size;
  }

  // 【補足】稼働中または終了済み記録が 1 つでもあれば true。
  get hasActivity(): boolean {
    return this.entries.size > 0 || this.finished.size > 0;
  }

  /** Read-only: an attached or running process holds its Session's Runtime. （読み取り専用: 接続中または実行中のプロセスは、そのセッションの Runtime を保持する） */
  hasHolds(sessionId: string): boolean {
    return this.countBySession(sessionId) > 0;
  }

  // 【補足】指定セッションの稼働中エントリー数。
  countBySession(sessionId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) count++;
    }
    return count;
  }

  /** The live registration of one unit, for the maintenance route. （保守用ルート向けの、1 ユニットの稼働中の登録情報） */
  describe(unitName: string): { readonly sessionId: string } | undefined {
    const entry = this.entries.get(unitName);
    return entry ? { sessionId: entry.sessionId } : undefined;
  }

  /** The retained receipt of one unit that ended on this worker. （このワーカー上で終了した 1 ユニットの、保持されている受領記録） */
  describeFinished(unitName: string):
    | {
        readonly sessionId: string;
        readonly receipt: BackgroundShellReceipt;
      }
    | undefined {
    return this.finished.get(unitName);
  }

  /**
   * Registers a freshly started process and its capture pipeline, and
   * returns the completion promise that resolves with the physical end
   * evidence and the delivered output — or the reason the output never
   * arrived. The hold drops only when that promise resolves.
   *
   * 日本語
   * 起動したばかりのプロセスとそのキャプチャ処理系を登録し、完了 Promise を返す。この Promise は、
   * 物理的な終了の証拠と届けられた出力（または出力が届かなかった理由）で解決される。保持はその
   * Promise が解決したときにだけ解除される。
   * 【補足】`undefined as unknown as Promise<...>` は、complete(entry) が entry 自身を参照するため、
   * いったん仮の値でオブジェクトを作ってから completion を代入するための型上の回避策。
   */
  register(params: {
    unitName: string;
    sessionId: string;
    process: ManagedChildRunProcess;
    sink: ManagedShellCaptureSink;
    publisher: ManagedShellCapturePublisher;
    identity: ToolResultExpectedIdentity;
  }): Promise<BackgroundShellReceipt> {
    const entry: Entry = {
      ...params,
      stopRequested: false,
      stop: null,
      completion: undefined as unknown as Promise<BackgroundShellReceipt>,
    };
    entry.completion = this.complete(entry);
    this.entries.set(params.unitName, entry);
    return entry.completion;
  }

  // 【補足】稼働中エントリーの完了 Promise（無ければ undefined）。
  receipt(unitName: string): Promise<BackgroundShellReceipt> | undefined {
    return this.entries.get(unitName)?.completion;
  }

  /**
   * Stops and drains one entry through the supervisor. An end it cannot
   * prove answers immediately as unproven — the hold stays registered and
   * nothing waits on a completion that may only come later.
   *
   * 日本語
   * 監督者を通じて 1 エントリーを停止し、後処理を流し切る。終了を証明できない場合は直ちに
   * 「証明なし」として応答する — 保持は登録されたまま残り、後になってしか来ないかもしれない完了を
   * 誰も待たない。
   */
  async terminate(
    unitName: string,
    graceMs: number,
  ): Promise<BackgroundShellReceipt | undefined> {
    const entry = this.entries.get(unitName);
    if (!entry) return undefined;
    // The platform asked for this end: mark it before the stop so the
    // completion's finalize projects a requested stop, not a bare exit.
    // The mark is cleared only when the unit's shared attempt proves
    // nothing — an end the supervisor cannot prove keeps the hold, and a
    // run that survives and later exits on its own must record its real
    // end, not a requested stop nobody observed (#13930 R1-42).
    //
    // 日本語
    // プラットフォームがこの終了を求めた: 停止の前に印を付け、完了時の確定処理が単なる終了ではなく
    // 要求された停止として表現するようにする。印が解除されるのは、そのユニットで共有される試行が何も
    // 証明できなかった場合だけ — 監督者が証明できない終了では保持が残り、生き延びて後で自然に終了した
    // 実行は、誰も観測していない「要求された停止」ではなく本当の終了を記録しなければならない（#13930 R1-42）。
    entry.stopRequested = true;
    // Overlapping stops on this unit share ONE in-flight supervisor
    // attempt: a late caller joins the first caller's answer instead of
    // earning its own, so the unproven one's unmark cannot erase the
    // proof another caller is still owed (#14464 P2).
    //
    // 日本語
    // このユニットへの重複した停止は、進行中の監督者の試行を「1 つだけ」共有する: 後の呼び出し元は
    // 自分の試行を始めず最初の呼び出し元の応答に合流するので、証明できなかった側による印の解除が、
    // 別の呼び出し元が受け取るべき証明を消すことはない（#14464 P2）。
    // 【補足】`??=` で、進行中の試行が無いときだけ新たに terminate() を開始する。finally で、
    // 自分が待っていた試行がまだ登録されていればそれをクリアする。
    const pending = (entry.stop ??= entry.process.terminate(graceMs));
    try {
      const evidence = await pending;
      if (evidence === null) {
        entry.stopRequested = false;
        return { unitName, evidence: null, captureError: null };
      }
      return entry.completion;
    } finally {
      if (entry.stop === pending) entry.stop = null;
    }
  }

  /** Worker close: terminate everything; holds release as each drain ends. （ワーカー終了時: すべてを停止する。各後処理が終わるごとに保持が解除される） */
  async stopAll(graceMs: number): Promise<void> {
    const completions = [...this.entries.values()].map(async (entry) => {
      await this.terminate(entry.unitName, graceMs);
    });
    await Promise.allSettled(completions);
  }

  /**
   * Ordered close of one Session's background Shells: terminate each with
   * the same supervisor evidence rules, then wait its completion so the
   * drain's finalizations land before the caller proceeds. A Shell whose
   * stop cannot be proven keeps its hold, and the caller sees it through
   * {@link hasHolds}.
   *
   * 日本語
   * 1 セッションのバックグラウンド Shell を順序立てて閉じる: それぞれを同じ監督者の証拠ルールで停止し、
   * その完了を待って、呼び出し元が先へ進む前に後処理の確定がすべて反映されるようにする。停止を証明
   * できない Shell は保持を残し、呼び出し元は {@link hasHolds} でそれを知る。
   */
  async stopSession(sessionId: string, graceMs: number): Promise<void> {
    await Promise.allSettled(
      [...this.entries.values()]
        .filter((entry) => entry.sessionId === sessionId)
        .map(async (entry) => {
          await this.terminate(entry.unitName, graceMs);
        }),
    );
  }

  // 【補足】エントリーの終了処理（register 時に開始され、プロセス終了まで待機する非同期処理）。
  // 1) ルートプロセスの終了（または起動エラー）を待つ
  // 2) プロセスユニット全体が空になる（子孫も含め終了する）まで settleOnEmpty() で待ち、証拠を得る
  // 3) stdout/stderr の EOF を猶予付きで待つ
  // 4) sink に終了情報を設定し、各ストリームを確定（EOF 到達かつ証拠ありなら完全、そうでなければ打ち切り扱い）
  // 5) 結果エンベロープを確定し、publisher に渡す（finish があれば finish、無ければ accept）
  // 6) entries から外し（保持解除）、受領記録を finished に残して返す
  private async complete(entry: Entry): Promise<BackgroundShellReceipt> {
    const { unitName, process, sink, publisher, identity } = entry;
    let evidence: ChildRunExitEvidence | null = null;
    let captureError: string | null = null;
    try {
      const ended =
        process.exited && process.evidence !== null
          ? Promise.resolve(process.evidence)
          : // A spawn-time 'error' emits no 'exit'; drain either way, or the
            // entry — and its Runtime hold — would outlive the worker.
            // 起動時の 'error' では 'exit' が発生しない。どちらの場合も後処理を進めないと、
            // エントリー（とその Runtime の保持）がワーカーより長生きしてしまう。
            new Promise<ChildRunExitEvidence | null>((resolve) => {
              process.child.once('exit', () => resolve(process.evidence));
              process.child.once('error', (cause: unknown) => {
                captureError ??=
                  cause instanceof Error ? cause.message : String(cause);
                resolve(null);
              });
            });
      const root = await ended;
      // The root's exit alone is never proof: the SHELL ended only once its
      // unit empties. A `setsid` daemon that outlives its launcher keeps
      // this coroutine — and the hold — until membership drains or a stop
      // forces it, instead of settling exited over live members.
      //
      // 日本語
      // ルートプロセスの終了だけでは決して証明にならない: Shell が終わったと言えるのはそのユニットが
      // 空になったときだけである。起動元より長生きする `setsid` デーモンがいれば、メンバーが生きているのに
      // 「終了」と確定するのではなく、メンバーがいなくなるか停止が強制されるまで、このコルーチン
      // （と保持）を引き留める。
      evidence = root === null ? null : await process.settleOnEmpty();
      // A stream seals only after its pipe EOF actually arrived; the exit
      // event may lead it, so wait for each end first. A descendant that
      // inherited the pipes keeps them open past the process's end, so the
      // wait is bounded: past the grace the stream is capped, like a worker
      // cut, never a hang.
      //
      // 日本語
      // ストリームを確定（seal）するのは、パイプの EOF が実際に届いてからである。exit イベントが EOF より
      // 先に来ることがあるので、まずそれぞれの終端を待つ。パイプを継承した子孫プロセスはプロセス終了後も
      // パイプを開いたままにし得るので、待機には上限を設ける: 猶予を過ぎたらワーカーが切断した場合と同様に
      // ストリームを打ち切り扱いにし、決して止まったままにはしない。
      // 【補足】Promise.race で「'end' イベント」と「猶予時間の経過」の早い方を待つ。
      const eof = { stdout: false, stderr: false };
      await Promise.all(
        (['stdout', 'stderr'] as const).map(async (name) => {
          const stream = process.child[name];
          if (!stream || stream.readableEnded) {
            eof[name] = true;
            return;
          }
          await Promise.race([
            once(stream, 'end').then(() => {
              eof[name] = true;
            }),
            delay(this.eofGraceMs),
          ]);
        }),
      );
      sink.setStarted(process.child.pid ?? 0);
      sink.setProcessResult({
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: evidence?.exitCode ?? null,
        signal: signalNumber(evidence?.exitSignal ?? null),
        error: null,
        aborted: false,
        pid: process.child.pid,
        executionMethod: 'child_process',
      });
      if (entry.stopRequested) sink.setStopRequested();
      await sink.finish('stdout', eof.stdout && evidence !== null);
      await sink.finish('stderr', eof.stderr && evidence !== null);
      const envelope = await sink.finalize(
        evidence?.exitCode === 0 ? 'success' : 'error',
        [],
        evidence?.exitCode === 0
          ? undefined
          : {
              message:
                evidence === null
                  ? 'Background Shell ended without exit evidence.'
                  : evidence.exitSignal !== null
                    ? `Background Shell terminated with ${evidence.exitSignal}.`
                    : 'Background Shell exited nonzero.',
            },
      );
      try {
        if (publisher.finish) {
          await publisher.finish(identity, envelope);
        } else if (publisher.accept) {
          await publisher.accept(identity, envelope);
        }
      } catch (cause) {
        captureError = cause instanceof Error ? cause.message : String(cause);
      }
    } catch (cause) {
      captureError ??= cause instanceof Error ? cause.message : String(cause);
    } finally {
      this.entries.delete(unitName);
    }
    const receipt = { unitName, evidence, captureError };
    // The hold drops here; the receipt itself stays answerable for the
    // maintenance route until the worker ends.
    // ここで保持が解除される。受領記録自体は、ワーカー終了まで保守用ルートから参照できるよう残す。
    this.finished.set(entry.unitName, {
      sessionId: entry.sessionId,
      receipt,
    });
    return receipt;
  }
}

// 【補足】シグナル名（例: 'SIGTERM'）を OS のシグナル番号（例: 15）に変換する。不明なら null。
function signalNumber(name: string | null): number | null {
  if (name === null) return null;
  const number = (constants.signals as Record<string, number>)[name];
  return typeof number === 'number' ? number : null;
}
