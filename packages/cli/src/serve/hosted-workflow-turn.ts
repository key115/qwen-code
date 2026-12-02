/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted（qwen serve のマネージド実行）で、ワークフロー用の子セッションの
// 最初のターンを「プロンプトではなくワークフロースクリプトの実行」として処理する実行器。
// 1. ブロック 1 つだけのプロンプトが `workflow_launch` かを parseHostedWorkflowLaunchBlock() で判定する
// 2. runHostedWorkflowTurn() がスクリプトの SHA-256 をピン（definitionDigest）と照合してから、
//    core の WorkflowRunner をプロセス内で起動する
// 3. 完了結果を 32 KiB 以内のテキストに整形し、通常のモデル応答と同じ形で返す
// 主な呼び出し元: packages/cli/src/serve/hosted-harness-session/turn.ts（ターン実行時に
// runHostedWorkflowTurn()、プロンプト受理時に parseHostedWorkflowLaunchBlock() と
// workflowLaunchSummaryText() を使う）。
import { createHash } from 'node:crypto';
import type { Part } from '@google/genai';
import { parseDefinitionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import type { DefinitionPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { WorkflowRunner } from '@qwen-code/qwen-code-core/agents/runtime/workflow-runner.js';
import type { WorkflowRunOutcome } from '@qwen-code/qwen-code-core/agents/runtime/workflow-orchestrator.js';
import { loadCliConfig, type CliArgs } from '../config/config.js';
import type { HostedModelConfigReader } from './hosted-model-config.js';
import { loadSettings } from '../config/settings.js';
import { getSeparatedHookSettings } from '../config/hook-approvals.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  applyHostedModelPin,
  type HostedHarnessModelResult,
} from './hosted-harness-model.js';
import {
  HostedModelUnavailableError,
  type HostedAgentDefinition,
} from './hosted-agent-definition.js';

// #13803 (K1): the workflow child Session's first Turn executes a workflow
// instead of a prompt. The Java creation arm mints the Turn with one
// `workflow_launch` input block; this module is the daemon-side executor —
// it re-verifies the launch pin against the script bytes before anything
// runs (decision 2), drives the ordinary headless WorkflowRunner
// in-process (decision 4), and renders the settled outcome as the Turn's
// final content, bounded so the relay's 64 KiB result copy always fits.
// The script's agent() calls dispatch to in-process AgentHeadless
// subagents under the ordinary background posture — safe calls
// auto-allow, approval-needing calls are denied model-visibly, nothing
// interactive exists — never managed grandchild Sessions (decision 5).
//
// 日本語
// #13803 (K1): ワークフロー用の子セッション（Session）の最初のターン（Turn）は、プロンプトではなく
// ワークフローを実行する。Java 側の作成処理は `workflow_launch` 入力ブロックを 1 つだけ持つ Turn を
// 生成する。このモジュールはデーモン側の実行器であり、
// - 何かを実行する前に、起動ピン（launch pin）をスクリプトのバイト列に対して再検証し（決定 2）、
// - 通常のヘッドレス WorkflowRunner をプロセス内で駆動し（決定 4）、
// - 確定した結果を Turn の最終コンテンツとして描画する。その際、リレーが保持する 64 KiB の結果コピーに
//   必ず収まるようサイズを制限する。
// スクリプト内の agent() 呼び出しは、プロセス内の AgentHeadless サブエージェントに通常の
// バックグラウンド方針でディスパッチされる。安全な呼び出しは自動許可、承認が必要な呼び出しは
// モデルに見える形で拒否され、対話的な要素は存在しない。マネージドな孫セッションには決してならない（決定 5）。

// 【補足】プロンプトブロックの `type` がこの値ならワークフロー起動ブロックとみなす。
export const HOSTED_WORKFLOW_LAUNCH_BLOCK = 'workflow_launch';

/** The workflow payload of a `workflow_launch` prompt block. （`workflow_launch` プロンプトブロックが運ぶワークフローのペイロード） */
// 【補足】definition は実行する定義のピン（id・revision・SHA-256 digest）、script は実行する
// スクリプト本文、args はスクリプトに渡す任意の引数（unknown 型 = 何でも入りうるが、使う前に
// 型の絞り込みが必要。Java の Object に近い）。readonly は再代入不可の宣言（Java の final に相当）。
export interface HostedWorkflowLaunch {
  readonly definition: DefinitionPin;
  readonly script: string;
  readonly args: unknown;
}

/**
 * Parses one prompt block as a workflow launch, or returns undefined. The
 * block's closed keys are `type`, `definition`, `script` and an optional
 * `args`; the pin's shape is the record contract's own (`definitionId` id
 * text, `definitionRevision` count from 1, `definitionDigest` lowercase
 * SHA-256 hex), as the route's boundary mirror of the envelope decoder.
 *
 * 日本語
 * 1 つのプロンプトブロックをワークフロー起動として解析する。該当しなければ undefined を返す。
 * ブロックが持てるキーは `type`、`definition`、`script` と省略可能な `args` に閉じている。
 * ピンの形はレコード契約そのもの（`definitionId` は ID 文字列、`definitionRevision` は 1 から数える
 * 版数、`definitionDigest` は小文字の SHA-256 16 進数）で、ルート境界でエンベロープデコーダーを
 * 鏡写しにしたものである。
 * 【補足】呼び出し元: hosted-harness-session/turn.ts で、プロンプトがブロック 1 つだけのときに
 * その prompt[0] に対して呼ばれる。例外を投げずに undefined を返すので、通常のテキストプロンプトとして扱う分岐に進める。
 */
export function parseHostedWorkflowLaunchBlock(
  value: unknown,
): HostedWorkflowLaunch | undefined {
  // 【補足】プレーンなオブジェクト（{} リテラル由来、プロトタイプが Object.prototype）以外は拒否する。
  // null・配列・クラスインスタンスなどを弾き、JSON から来た素の値だけを受け付けるため。
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return undefined;
  }
  const block = value as Record<string, unknown>;
  const keys = Object.keys(block).sort();
  // 【補足】ソート済みキー一覧を文字列比較し、余分なキーや欠けたキーがあれば拒否する
  // （args の有無で期待値を切り替える）。script は空でない文字列であることも要求する。
  if (
    block['type'] !== HOSTED_WORKFLOW_LAUNCH_BLOCK ||
    keys.join(',') !==
      (block['args'] === undefined
        ? 'definition,script,type'
        : 'args,definition,script,type') ||
    typeof block['script'] !== 'string' ||
    block['script'].length === 0
  ) {
    return undefined;
  }
  const definition = block['definition'];
  // The pin's shape and id bounds are the record layer's own: delegate
  // so both lanes refuse the same bytes (the hand-rolled check used to
  // admit a 513-byte or control-character definitionId the envelope
  // decoder beside it refused).
  // ピンの形と ID の上限はレコード層自身のもの。両方の経路が同じバイト列を拒否するよう委譲する
  // （以前の手書きチェックは、隣のエンベロープデコーダーが拒否していた 513 バイトや制御文字を含む
  // definitionId を受け入れてしまっていた）。
  // 【補足】parseDefinitionPin は不正な値で例外を投げるので、catch して undefined に変換する。
  try {
    const parsed = parseDefinitionPin(definition, 'workflow launch definition');
    return {
      definition: parsed,
      script: block['script'],
      args: block['args'],
    };
  } catch {
    return undefined;
  }
}

/** The one-line journal summary of a launched workflow child. （起動されたワークフロー子セッションの、ジャーナル用 1 行要約） */
// 【補足】例: `<workflow my-def@3 sha256:0123456789abcdef>`。スクリプト本文ではなく、定義 ID・版数・
// digest の先頭 16 桁だけを記録する。turn.ts がプロンプトの要約テキストとして使う。
export function workflowLaunchSummaryText(
  launch: HostedWorkflowLaunch,
): string {
  return `<workflow ${launch.definition.definitionId}@${launch.definition.definitionRevision} sha256:${launch.definition.definitionDigest.slice(0, 16)}>`;
}

/**
 * The workflow outcome could not settle completed: carried to the Turn's
 * catch so the settlement names the run's own failure — aborted arms land
 * on cancelled through the ordinary signal check, everything else on
 * turn error and the relay's `child_failed` (decision 4's 4b row).
 *
 * 日本語
 * ワークフローの結果が「完了」として確定できなかったことを表す。Turn の catch まで運ばれ、
 * 確定処理（settlement）が実行自身の失敗理由を名指しできるようにする。中断（abort）されたものは通常の
 * シグナル確認を通じて cancelled に、それ以外はすべてターンエラーとリレーの `child_failed` に
 * 着地する（決定 4 の 4b 行）。
 * 【補足】ピン不一致や実行失敗時に runHostedWorkflowTurn() から投げられる。
 */
export class HostedWorkflowTurnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostedWorkflowTurnError';
  }
}

/** The run did not settle ok: its message is the evidence, never thrown raw. （実行が正常に確定しなかった場合。そのメッセージを証拠として使い、生のまま投げることはしない） */
// 【補足】details があれば JSON 化して先頭 2048 文字だけ添える（巨大な詳細でエラー文が膨らむのを防ぐ）。
function describeFailure(message: string, details?: unknown): string {
  const rendered =
    details === undefined
      ? message
      : `${message} (${safeJson(details).slice(0, 2048)})`;
  return `Workflow run failed: ${rendered}`;
}

// 【補足】JSON.stringify は循環参照や BigInt で例外を投げ、undefined や関数では undefined を返すため、
// どちらの場合も String(value) にフォールバックして必ず文字列を返す。
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * The content bound one Turn's final workflow text carries, sitting far
 * below both the Session Store inline limit and the relay's 64 KiB result
 * copy bound even after JSON and XML escape inflation.
 *
 * 日本語
 * 1 つの Turn の最終ワークフローテキストが持てるコンテンツ上限。JSON や XML のエスケープで
 * 膨らんだ後でも、Session Store のインライン上限とリレーの 64 KiB 結果コピー上限の両方を十分に下回る。
 */
const WORKFLOW_TURN_RESULT_LIMIT = 32 * 1024;

// 【補足】UTF-8 で上限バイト数を超えるテキストを、文字の途中で切らないように切り詰め、末尾に
// 切り詰めた旨のマーカーを付ける。
function bounded(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= WORKFLOW_TURN_RESULT_LIMIT) {
    return text;
  }
  // R1-5: never spread the whole outcome into a code-point array — the
  // byte check usually makes it unnecessary, and the walk-back below costs
  // one buffer instead of an array plus a slice-and-join per search step.
  // R1-32: no pointer to the run snapshot — it lives on the Harness host,
  // which this Session's tools never read, and an unwritten one would send
  // the model to nothing. The script itself is what can return less.
  //
  // 日本語
  // R1-5: 結果全体をコードポイント配列に展開しない。たいていはバイト数チェックだけで済み、下の
  // 後退処理は、配列と探索ステップごとの slice・join の代わりにバッファ 1 つで済む。
  // R1-32: 実行スナップショットへの参照は載せない。スナップショットは Harness ホスト上にあり、
  // このセッションのツールは読めないうえ、書かれていない場合はモデルを存在しない場所に誘導してしまう。
  // より少なく返せるのはスクリプト自身である。
  const marker = `\n… (truncated: the outcome exceeded ${WORKFLOW_TURN_RESULT_LIMIT} bytes; have the script return a smaller result to see all of it)`;
  const budget = WORKFLOW_TURN_RESULT_LIMIT - Buffer.byteLength(marker, 'utf8');
  const bytes = Buffer.from(text, 'utf8');
  let end = Math.min(budget, bytes.length);
  // Walk back to a code-point boundary: a UTF-8 continuation byte carries
  // the 0x80 low bits, so ending on one would split a sequence.
  // コードポイントの境界まで戻る。UTF-8 の継続バイトは上位 2 ビットが 10（0x80）なので、そこで
  // 終えるとマルチバイト列を分断してしまう。
  // 【補足】`bytes[end]!` の `!` は非 null アサーション（TypeScript に「undefined ではない」と伝える）。
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return bytes.subarray(0, end).toString('utf8') + marker;
}

// 【補足】成功したワークフロー結果を、モデル/利用者向けのテキストに整形する。
// 「Workflow run <id> completed.」「Result:」+ 結果 JSON、フェーズ一覧とログがあれば追記し、
// 最後に bounded() で 32 KiB 以内に収める。
function renderOutcome(outcome: WorkflowRunOutcome): string {
  const sections = [
    `Workflow run ${outcome.runId} completed.`,
    'Result:',
    safeJson(outcome.result ?? null),
  ];
  if (outcome.phases.length > 0) {
    sections.push(
      'Phases:',
      outcome.phases.map((phase) => `- ${phase}`).join('\n'),
    );
  }
  if (outcome.logs.length > 0) {
    sections.push('Logs:', outcome.logs.join('\n'));
  }
  return bounded(sections.join('\n'));
}

/** The shape the caller commits and classifies like any model answer. （呼び出し元が通常のモデル応答と同様にコミット・分類する形を返す） */
// 【補足】ワークフローターン本体。手順:
// 1. スクリプトの SHA-256 を計算し、ピンの digest と一致しなければ HostedWorkflowTurnError
// 2. ワークスペース設定を除外し信頼しないワークスペースとして設定を読み込み、safeMode の CliArgs で Config を作る
// 3. （セッションのモデル設定が無ければ）モデルピンを適用し、config.initialize() → refreshAuth() でツールレジストリと
//    コンテンツ生成器（LLM クライアント）を用意する
// 4. WorkflowRunner.start() でスクリプトを実行し、AbortSignal を handle.abort() に中継する
// 5. completion を待ち、失敗なら例外、成功なら renderOutcome() の結果を返す
// 6. 成否にかかわらず finally で config.shutdown() し、後始末の失敗は stderr に書くだけにする
// 呼び出し元: hosted-harness-session/turn.ts（ワークフロー起動ブロックを持つターンで呼ばれる）。
export async function runHostedWorkflowTurn(input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly launch: HostedWorkflowLaunch;
  readonly signal: AbortSignal;
  /** The Session's pinned definition: its model governs every agent()
   * dispatch of the run, exactly as it governs the sibling text Turn.
   * （セッションに固定された定義。テキスト Turn を支配するのと同じく、そのモデルが
   * この実行の agent() ディスパッチすべてを支配する） */
  readonly agentDefinition?: HostedAgentDefinition;
  // 【補足】セッション単位のモデル設定を非同期に読む関数。指定があれば agentDefinition のモデルより優先される。
  readonly modelConfig?: HostedModelConfigReader;
}): Promise<HostedHarnessModelResult> {
  // The pin binds the bytes that run: the launch's digest must equal the
  // script's own, or this Turn never starts (decision 2).
  // ピンは実行されるバイト列を拘束する。起動ブロックの digest がスクリプト自身の digest と
  // 一致しなければ、この Turn は開始しない（決定 2）。
  // 【補足】改ざんや取り違えたスクリプトの実行を防ぐセキュリティ上のチェック。
  const digest = createHash('sha256')
    .update(input.launch.script, 'utf8')
    .digest('hex');
  if (digest !== input.launch.definition.definitionDigest) {
    throw new HostedWorkflowTurnError(
      `Workflow launch pin does not match its script: pinned ${input.launch.definition.definitionDigest.slice(0, 16)}, script ${digest.slice(0, 16)}.`,
    );
  }
  // 【補足】.env の読み込みとワークスペース設定をスキップし、ワークスペースを信頼しない前提で設定を読む。
  // Harness ホストの cwd 配下にある設定がワークフローの挙動を変えないようにするため。
  const settings = loadSettings(input.cwd, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  const argv = {
    acp: true,
    safeMode: true,
    chatRecording: false,
    sessionIdGenerated: true,
    sessionId: input.sessionId,
  } as CliArgs;
  // 【補足】`as CliArgs` は型アサーション（Java のキャストに似るが実行時チェックはない）。必要な
  // フィールドだけを持つオブジェクトを CliArgs として扱っている。
  // The config is the per-turn hosted shape (safeMode, untrusted
  // Workspace), with NO tool-invocation guard refitted onto it: the
  // runner's AgentHeadless subagents need the ordinary headless registry
  // posture, where destructive calls are denied model-visibly instead of
  // everything failing the same way (decision 5). A fresh config is
  // unauthenticated and uninitialized until told otherwise: its registry
  // exists only after initialize() and its content generator only after
  // refreshAuth() — both are exactly what an agent() dispatch reads, so
  // a script with agent() calls needs the sibling text turn's lifecycle,
  // not a bare loadCliConfig (runHostedHarnessTextTurn's own per-turn
  // pattern, mirrored).
  //
  // Every agent() chat opens with this config's startup context unless it
  // is skipped: this Harness's cwd and a listing of it, which is host
  // filesystem metadata and never the Session's Workspace. The sibling text
  // turn replaces that prelude with the Session's own history; these agents
  // have none to replace it with, so they start without it.
  //
  // 日本語
  // この Config はターンごとの Hosted 向けの形（safeMode、信頼しない Workspace）であり、ツール呼び出し
  // ガードは後付けしない。runner の AgentHeadless サブエージェントには通常のヘッドレスなレジストリ方針が
  // 必要で、そこでは破壊的な呼び出しがすべて同じように失敗するのではなく、モデルに見える形で拒否される
  // （決定 5）。新しい Config は、指示されるまで未認証・未初期化である。レジストリは initialize() の後に
  // しか存在せず、コンテンツ生成器は refreshAuth() の後にしか存在しない。どちらも agent() ディスパッチが
  // 読むものなので、agent() 呼び出しを含むスクリプトには、素の loadCliConfig ではなく兄弟のテキスト
  // ターンと同じライフサイクルが必要になる（runHostedHarnessTextTurn 自身のターンごとのパターンを踏襲）。
  //
  // すべての agent() チャットは、スキップしない限りこの Config の起動コンテキスト（startup context）で
  // 始まる。それはこの Harness の cwd とその一覧であり、ホストのファイルシステムのメタデータであって、
  // セッションの Workspace ではない。兄弟のテキストターンはその前置きをセッション自身の履歴で置き換えるが、
  // これらのエージェントには置き換える履歴がないため、前置きなしで開始する。
  // 【補足】そのため下で model.skipStartupContext: true を設定している。`?.()` はオプショナル呼び出しで、
  // modelConfig が未指定なら呼ばずに undefined になる。
  const sessionModelConfig = await input.modelConfig?.();
  const config = await loadCliConfig(
    {
      ...settings.merged,
      model: { ...settings.merged.model, skipStartupContext: true },
    },
    argv,
    input.cwd,
    undefined,
    getSeparatedHookSettings(settings),
    undefined,
    undefined,
    undefined,
    true,
    {
      lspDisabled: true,
      ...(sessionModelConfig ? { modelConfiguration: sessionModelConfig } : {}),
    },
  );
  // 【補足】使用モデルの決定: セッションのモデル設定があればそれ（loadCliConfig に渡済み）、
  // 無ければエージェント定義のモデルピンを applyHostedModelPin() で Config に適用する。
  const model = sessionModelConfig
    ? { id: sessionModelConfig.model }
    : input.agentDefinition?.model;
  if (!sessionModelConfig) await applyHostedModelPin(config, model);
  try {
    // 【補足】フック・MCP 探索・スキル・ファイルチェックポイントを省いた軽量初期化。
    // ワークフロー実行に不要な外部接続や副作用を避ける。
    await config.initialize({
      signal: input.signal,
      skipHooks: true,
      skipMcpDiscovery: true,
      skipSkillManager: true,
      skipFileCheckpointing: true,
      lenientToolWarmup: true,
    });
    const authType = config.getModelsConfig().getCurrentAuthType();
    if (!authType) {
      throw new Error('Hosted Harness model authentication is unavailable.');
    }
    // 【補足】認証に失敗したとき、モデルが明示指定されていれば「指定モデルが使えない」専用エラー
    // （HostedModelUnavailableError）に包み、呼び出し元がモデル起因の失敗として分類できるようにする。
    try {
      await config.refreshAuth(authType, true);
    } catch (cause) {
      if (model) throw new HostedModelUnavailableError(cause);
      throw cause;
    }
    const handle = await WorkflowRunner.start({
      config,
      signal: input.signal,
      script: input.launch.script,
      args: input.launch.args ?? undefined,
      // Admission refuses a script that lexically calls `workflow(`; this
      // runtime line refuses every nested resolution, by name or path,
      // because this run may execute only the bytes its pin examined.
      // 受理段階で `workflow(` を字面上呼ぶスクリプトは拒否されるが、この実行時の設定は名前・パスを
      // 問わず入れ子の解決をすべて拒否する。この実行はピンが検査したバイト列しか実行してはならないため。
      restrictNestedScriptPaths: true,
      refuseNestedWorkflows: true,
      // The in-process subagents' tools would dispatch against this
      // Harness's own cwd and host, never the Session's Workspace — until
      // they route through the Hosted broker, the child declares none.
      // プロセス内サブエージェントのツールは、セッションの Workspace ではなくこの Harness 自身の cwd と
      // ホストに対して実行されてしまう。Hosted ブローカー経由でルーティングされるようになるまで、
      // この子はツールを一切宣言しない。
      refuseSubagentTools: true,
    });
    // 【補足】ターンの中断シグナル（AbortSignal）が発火したら、ワークフロー実行も中断する。
    // once: true で一度だけ呼ばれるリスナーとして登録する。
    input.signal.addEventListener('abort', () => handle.abort(), {
      once: true,
    });
    // 【補足】settlement は ok で判別するユニオン型（判別可能ユニオン / discriminated union）。
    // ok: false なら message/details、ok: true なら outcome を持つ。
    const settlement = await handle.completion;
    if (!settlement.ok) {
      throw new HostedWorkflowTurnError(
        describeFailure(settlement.message, settlement.details),
      );
    }
    const text = renderOutcome(settlement.outcome);
    const parts: Part[] = [{ text }];
    // 【補足】model は固定値 'workflow'。LLM の応答ではなくワークフロー結果であることを示す。
    return Object.freeze({ text, parts, model: 'workflow' });
  } finally {
    // 【補足】Config が持つリソース（ツール・子プロセス等）を必ず解放する。後始末の失敗でターンの
    // 結果を上書きしないよう、例外は stderr に記録するだけにする。
    try {
      await config.shutdown({
        shutdownTelemetry: false,
        strictResourceCleanup: true,
      });
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: Hosted Harness model cleanup failed: ${String(cause)}`,
      );
    }
  }
}
