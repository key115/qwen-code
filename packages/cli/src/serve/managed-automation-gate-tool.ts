/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The Runtime worker's gate probe: a worker-internal tool the hosted
// Harness runs as an ordinary Tool v2 execution before it claims a gated
// automation run. It is admitted beside the model tools by name and never
// declared to a model. It runs the command with the scheduled-task gate's
// runner over the worker's per-call configuration — the Session's context
// directory, the worker's environment, stdout and stderr apart — and
// answers the runner's structured result as one JSON text part, which the
// Broker stores as the execution's settled result so a retried fire reads
// it back instead of running the command again. See
// docs/design/2026-10-22-managed-automation-gate.md.
//
// 日本語
// Runtime ワーカーのゲート判定プローブ: ホスト型 Harness が、ゲート付き自動化実行を確定（claim）する前に
// 通常の Tool v2 実行として走らせる、ワーカー内部専用のツール。モデル用ツールと並んで名前で
// 許可されるが、モデルに宣言されることは決してない。コマンドは、ワーカーの呼び出しごとの設定
// （セッションのコンテキストディレクトリ、ワーカーの環境変数、stdout と stderr は分離）の上で、
// スケジュールタスク用ゲートのランナーにより実行される。そしてランナーの構造化結果を 1 つの JSON
// テキストパートとして返し、Broker はそれを実行の確定結果として保存する。これにより、再試行された
// 発火はコマンドを再実行せず、保存済みの結果を読み戻す。docs/design/2026-10-22-managed-automation-gate.md 参照。
//
// 【補足】このファイルの役割（まとめ）: 「ゲート」とは、自動化（スケジュール実行）を本当に走らせるかを
// 決める事前チェック用のシェルコマンド。結果は quiet（出力なし＝実行不要）/ output / failed / blocked の
// いずれか（core の services/cron-gate.ts の CronGateResult）。
// - ManagedAutomationGateTool: ツール定義（BaseDeclarativeTool）。managed-runtime-tool-executor.ts が登録・実行する。
// - parseManagedAutomationGateResult(): ツール応答から結果を読み戻す。hosted-automation-gate.ts が使う。

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  createCronGateRunner,
  gateCommandError,
  type CronGateResult,
} from '@qwen-code/qwen-code-core/services/cron-gate.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from '@qwen-code/qwen-code-core/tools/tools.js';

// 【補足】ツール名（ワーカーがツール呼び出しを照合する名前）。
export const MANAGED_AUTOMATION_GATE_TOOL = 'managed_automation_gate';

/**
 * The probe's own bound, under the scheduled-task gate's 60 s: the control
 * plane relays `fire_run` under a 30 s request timeout, so a Runtime acquire
 * plus a probe has to answer inside it in the ordinary case. An overrun is a
 * lost reply the scanner re-drives, and the Broker's receipt answers it.
 *
 * 日本語
 * プローブ自身の時間上限で、スケジュールタスク用ゲートの 60 秒より短い: コントロールプレーンは
 * `fire_run` を 30 秒のリクエストタイムアウトで中継するので、通常は Runtime の取得とプローブを合わせて
 * その時間内に応答する必要がある。超過した場合は応答が失われたことになり、スキャナーが再駆動し、
 * Broker が保存済みの受領記録（receipt）で応答する。
 */
export const MANAGED_AUTOMATION_GATE_TIMEOUT_MS = 20_000;

// 【補足】ツールの引数。gate は実行するゲートコマンド文字列。
export interface ManagedAutomationGateParams {
  gate: string;
}

// 【補足】execute の第 4 引数 onProcessGroup の位置は Shell ツールの呼び出しと同じで、ワーカーが
// Shell と同じ方法で停止・後始末できるようにしている。
/** A probe invocation as the worker runs it, with its group handed back. （ワーカーが実行する形のプローブ呼び出し。プロセスグループを呼び出し元に返す） */
export interface ManagedAutomationGateExecution {
  execute(
    signal: AbortSignal,
    updateOutput?: undefined,
    shellExecutionConfig?: undefined,
    onProcessGroup?: (pgid: number) => void,
  ): Promise<ToolResult>;
}

// 【補足】ツール呼び出し 1 回分（core の BaseToolInvocation を継承）。ジェネリクス
// <引数型, 結果型> は Java のジェネリクスとほぼ同じ書き方。
class ManagedAutomationGateInvocation extends BaseToolInvocation<
  ManagedAutomationGateParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ManagedAutomationGateParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Automation gate: ${this.params.gate}`;
  }

  /**
   * `onProcessGroup` gets the command's process group as it starts, in the
   * same position as a Shell call's, so the worker stops and sweeps it the
   * same way.
   *
   * 日本語
   * `onProcessGroup` は、コマンド開始時にそのプロセスグループを受け取る。Shell 呼び出しと同じ
   * 引数位置にあるので、ワーカーは Shell と同じ方法でそれを停止・一掃できる。
   * 【補足】結果は CronGateResult を JSON 文字列化して llmContent に入れて返す（モデルには渡らない）。
   */
  async execute(
    signal: AbortSignal,
    _updateOutput?: unknown,
    _shellExecutionConfig?: unknown,
    onProcessGroup?: (pgid: number) => void,
  ): Promise<ToolResult> {
    const run = createCronGateRunner(this.config, {
      timeoutMs: MANAGED_AUTOMATION_GATE_TIMEOUT_MS,
      ...(onProcessGroup ? { onProcessGroup } : {}),
    });
    // The definition's author approved the command when they wrote it; the
    // worker runs admitted tools under yolo, so this is the in-process mark.
    // 定義の作成者は、コマンドを書いた時点でそれを承認している。ワーカーは許可済みツールを yolo
    // （確認なし）モードで実行するので、これがプロセス内での承認済みの印となる。
    const result: CronGateResult = await run(this.params.gate, {
      signal,
      approvedInProcess: true,
    });
    return {
      llmContent: JSON.stringify(result),
      returnDisplay: `Automation gate ${result.kind}`,
    };
  }
}

// 【補足】ツール定義本体。コンストラクタで名前・表示名・説明・種類（Kind.Execute）・引数の
// JSON スキーマを登録する。validateToolParamValues はコマンド文字列の妥当性（gateCommandError）を検査し、
// 問題があればエラーメッセージを返す（null なら OK）。
export class ManagedAutomationGateTool extends BaseDeclarativeTool<
  ManagedAutomationGateParams,
  ToolResult
> {
  static readonly Name = MANAGED_AUTOMATION_GATE_TOOL;

  constructor(private readonly config: Config) {
    super(
      ManagedAutomationGateTool.Name,
      'Automation gate',
      'Runs a managed automation definition gate command outside the model. Internal to the Runtime worker.',
      Kind.Execute,
      {
        type: 'object',
        properties: {
          gate: {
            type: 'string',
            description: 'The gate command to run in the Session directory.',
          },
        },
        required: ['gate'],
      },
    );
  }

  protected override validateToolParamValues(
    params: ManagedAutomationGateParams,
  ): string | null {
    const error = gateCommandError(params.gate);
    return error === null ? null : `gate ${error}`;
  }

  protected createInvocation(
    params: ManagedAutomationGateParams,
  ): ManagedAutomationGateInvocation {
    return new ManagedAutomationGateInvocation(this.config, params);
  }
}

// 【補足】Broker に保存された応答パート（unknown 型＝信頼できない入力）を検証しながら CronGateResult に
// 復元する。最初のパートの text を JSON として解析し、kind ごとに必須フィールドの型を確認する。
// 1 つでも欠けていれば null（＝ゲート結果ではない）を返す。
/** Reads the probe result a gate execution answered, or null if it is not one. （ゲート実行が返したプローブ結果を読み取る。そうでなければ null） */
export function parseManagedAutomationGateResult(
  responseParts: readonly unknown[],
): CronGateResult | null {
  const first = responseParts[0];
  const text =
    first && typeof first === 'object' && 'text' in first
      ? (first as { text?: unknown }).text
      : undefined;
  if (typeof text !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const result = parsed as Record<string, unknown>;
  // A whole, non-negative count, as the records store it: a worker whose
  // wall clock stepped back mid-probe must not leave a claim whose output
  // can never be read back.
  // レコードが保存するのと同じ、0 以上の整数にそろえる: プローブ中にワーカーの壁時計が巻き戻っても、
  // 出力を二度と読み戻せない claim を残してはならない。
  const durationMs =
    typeof result['durationMs'] === 'number' &&
    Number.isFinite(result['durationMs'])
      ? Math.max(0, Math.round(result['durationMs']))
      : undefined;
  switch (result['kind']) {
    case 'quiet':
      return durationMs !== undefined ? { kind: 'quiet', durationMs } : null;
    case 'output':
      return typeof result['stdout'] === 'string' &&
        typeof result['truncated'] === 'boolean' &&
        durationMs !== undefined
        ? {
            kind: 'output',
            stdout: result['stdout'],
            truncated: result['truncated'],
            durationMs,
          }
        : null;
    case 'failed':
      return typeof result['detail'] === 'string' &&
        typeof result['stderr'] === 'string' &&
        durationMs !== undefined
        ? {
            kind: 'failed',
            detail: result['detail'],
            stderr: result['stderr'],
            durationMs,
          }
        : null;
    case 'blocked':
      return typeof result['reason'] === 'string'
        ? {
            kind: 'blocked',
            reason: result['reason'],
            ...(typeof result['rule'] === 'string'
              ? { rule: result['rule'] }
              : {}),
          }
        : null;
    default:
      return null;
  }
}
