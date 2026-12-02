/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/workflows` コマンドの定義。Workflow ツール（複数のサブエージェントを
// スクリプトで組み合わせて実行する仕組み）で起動したワークフロー実行（run）を一覧・詳細表示し、
// バックグラウンド実行の協調的な一時停止/再開を行う。
// - `/workflows`: 実行中（Active）と終了済み（Recent）の一覧
// - `/workflows <runId>`: 1 実行の詳細（フェーズ、トークン、ログ、失敗したエージェント、結果のプレビュー）
// - `/workflows p <runId>`: 一時停止/再開の切替（対話モードのみ）
// - `/workflows mode [status|on|off]`: このセッションの Workflow ガイダンスモードの表示・変更
// データ源はメモリ上のレジストリ（packages/core/src/agents/workflow-run-registry.ts）と、ディスクに永続化された
// スナップショット（packages/core/src/agents/workflow-snapshot.ts）の 2 つで、両者を統合して表示する。

import type {
  Config,
  WorkflowTask,
  WorkflowSnapshot,
} from '@qwen-code/qwen-code-core';
import {
  isActiveWorkflowStatus,
  isTerminalWorkflowStatus,
} from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import {
  listWorkflowSnapshots,
  readWorkflowSnapshot,
} from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import {
  buildFailureLines,
  MAX_FAILURE_LINE_CHARS,
  REPORTED_FAILURE_KEYS,
  reportedFailureLines,
} from '@qwen-code/qwen-code-core/agents/workflow-failure-lines.js';
import { isWorkflowRunId } from '@qwen-code/qwen-code-core/agents/runtime/workflow-saved.js';
import {
  sanitizeWorkflowText,
  truncateWorkflowText,
} from '@qwen-code/qwen-code-core/agents/workflow-result-format.js';
import {
  buildWorkflowResultPreview,
  MAX_WORKFLOW_RESULT_PREVIEW_CHARS,
  type WorkflowResultPreview,
} from '@qwen-code/qwen-code-core/agents/workflow-result-preview.js';
import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { formatDuration, formatTokenCount } from '../utils/formatters.js';

/**
 * P7b: adapt a persisted snapshot to the `WorkflowTask` shape the row /
 * detail formatters expect. The dialog-only fields (`abortController`,
 * `outputFile`, etc.) are filled with inert values — a snapshot is always
 * terminal, so the controls that read those fields are never reached.
 *
 * 日本語
 * P7b: 永続化されたスナップショットを、一覧行・詳細表示の整形関数が期待する `WorkflowTask` の形に変換する。
 * ダイアログ専用のフィールド（`abortController`、`outputFile` など）には無害な値を入れる。スナップショットは
 * 常に終了済みの実行なので、それらのフィールドを読む操作（キャンセルなど）に到達することはない。
 * 【補足】`...(条件 ? { key: value } : {})` は、値があるときだけプロパティを追加するスプレッドの定石。
 * 配列やオブジェクトはコピー（`{ ...x }`、`map`）して、スナップショット側と参照を共有しないようにしている。
 */
export function snapshotToTask(s: WorkflowSnapshot): WorkflowTask {
  return {
    id: s.runId,
    kind: 'workflow',
    runId: s.runId,
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
    ...(s.toolUseId ? { toolUseId: s.toolUseId } : {}),
    ...(s.sourceRef ? { sourceRef: { ...s.sourceRef } } : {}),
    ...(s.workflowCalls
      ? { workflowCalls: s.workflowCalls.map((call) => ({ ...call })) }
      : {}),
    ...(s.workflowCallsTruncated ? { workflowCallsTruncated: true } : {}),
    ...(s.workflowName ? { workflowName: s.workflowName } : {}),
    description: s.meta?.name ?? s.runId,
    meta: s.meta,
    status: s.status,
    currentPhase: null,
    currentPhaseVisitId: null,
    phases: s.phases ?? [],
    phaseVisits: s.phaseVisits ?? [],
    dispatches: s.dispatches ?? [],
    sourceRunId: s.sourceRunId,
    startMode: s.startMode,
    agentsDispatched: s.agentsDispatched ?? 0,
    agentsCompleted: s.agentsCompleted ?? 0,
    recentLogs: s.recentLogs ?? [],
    events: s.events ?? [],
    tokensSpent: s.tokensSpent ?? 0,
    tokenBudgetTotal: s.tokenBudgetTotal ?? null,
    perPhaseTokens: new Map(s.perPhaseTokens ?? []),
    pendingApprovals: [],
    script: s.script ?? '',
    scriptPath: s.scriptPath,
    result: s.result,
    error: s.error,
    startTime: s.startTime,
    endTime: s.endTime,
    outputFile: '',
    outputOffset: 0,
    notified: true,
    abortController: new AbortController(),
  };
}

/**
 * Format one workflow run as a one-line summary used by both the
 * top-level listing and the per-run detail view.
 *
 * 日本語
 * ワークフロー実行 1 件を 1 行の要約に整形する。一覧表示と実行ごとの詳細表示の両方で使う。
 * 【補足】形式: `runId 状態 経過時間  名前 · 現在フェーズ · 完了/起動エージェント数 · フェーズ数 · トークン · エラー`
 * （padEnd/padStart で列幅をそろえる）。
 */
function rowLine(entry: WorkflowTask, now: number): string {
  const endTime = entry.endTime ?? now;
  const runtime = formatDuration(endTime - entry.startTime, {
    hideTrailingZeros: true,
  });
  const label = entry.meta?.name ?? entry.runId;
  const phase = entry.currentPhase ? ` · ${entry.currentPhase}` : '';
  const counts =
    entry.agentsDispatched > 0
      ? ` · ${entry.agentsCompleted}/${entry.agentsDispatched} agents`
      : '';
  const phaseCount =
    entry.phases.length > 0
      ? ` · ${entry.phases.length} ${entry.phases.length === 1 ? 'phase' : 'phases'}`
      : '';
  // P5: budget chip — `tokens/cap` when capped, plain `tokens` otherwise.
  // Skipped on the listing row when nothing is spent AND no cap; the
  // detail view (`detailLines`) always renders both fields so an
  // operator inspecting one run sees the cap state regardless.
  // P5 R1 (#7): use `formatTokenCount` so large counts render as
  // `1.2k / 50k` instead of raw integers, matching the formatting used
  // by `statusLinePresets` and other token-bearing UI surfaces.
  //
  // 日本語
  // P5: 予算チップ — 上限があれば `使用量/上限`、無ければ使用量のみ。何も消費しておらず上限も無い場合は
  // 一覧行では省略する。詳細表示（`detailLines`）は常に両方の項目を出すので、1 つの実行を調べる運用者は
  // 上限の状態を必ず確認できる。
  // P5 R1 (#7): `formatTokenCount` を使い、大きな数を生の整数ではなく `1.2k / 50k` のように表示する。
  // `statusLinePresets` などトークン数を扱う他の UI と表記をそろえるため。
  const budgetChip =
    entry.tokensSpent > 0 || entry.tokenBudgetTotal !== null
      ? entry.tokenBudgetTotal !== null
        ? ` · ${formatTokenCount(entry.tokensSpent)}/${formatTokenCount(entry.tokenBudgetTotal)}t`
        : ` · ${formatTokenCount(entry.tokensSpent)}t`
      : '';
  const errorTail =
    entry.status === 'failed' && entry.error
      ? ` — ${entry.error.slice(0, 80)}`
      : '';
  return `  ${entry.runId.padEnd(20)} ${entry.status.padEnd(10)} ${runtime.padStart(8)}  ${label}${phase}${counts}${phaseCount}${budgetChip}${errorTail}`;
}

/** Matches the bound the registry puts on a run's error when it fails. （実行失敗時にレジストリがエラー文字列に課す上限と同じ値。） */
const MAX_DETAIL_ERROR_CHARS = 4_096;

/** A detail view rendered from disk rather than from the live registry. （稼働中のレジストリではなくディスクから描画する詳細表示の情報源。） */
interface SnapshotSource {
  snapshot: WorkflowSnapshot;
  /** Set only once the file is confirmed to hold this run. （ファイルにこの実行が保存されていると確認できた場合にだけ設定する。） */
  file?: string;
}

/** Arrays and objects with nothing but more of the same, such as `[{}]`. （`[{}]` のように、中身が空の配列・オブジェクトだけで構成された「空洞」の値か。再帰的に判定する。） */
function isHollow(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).every(isHollow);
}

/**
 * An older snapshot's result with the reported-failure fields plain JSON
 * emptied left out: `{ errors: [new Error('x')] }` was stored as
 * `{ errors: [{}] }`, which says nothing about what failed.
 *
 * 日本語
 * 古いスナップショットの結果から、素の JSON 化で中身が空になった「報告された失敗」のフィールドを取り除いたもの。
 * `{ errors: [new Error('x')] }` は `{ errors: [{}] }` として保存されており、何が失敗したのかを何も伝えない。
 * 【補足】Error オブジェクトは JSON.stringify で列挙可能なプロパティが無いため `{}` になってしまう。
 */
function withoutHollowFailures(result: unknown): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return result;
  }
  const kept: Record<string, unknown> = { ...result };
  for (const key of REPORTED_FAILURE_KEYS) {
    try {
      if (isHollow(kept[key])) delete kept[key];
    } catch {
      // Nested too deep to check; show it as stored.
      // 入れ子が深すぎて判定できない（再帰でスタックあふれ）。保存されたまま表示する。
    }
  }
  return kept;
}

/**
 * Whether plain JSON may have emptied an older snapshot's result: an object
 * can have held an Error, Map, or Set, and an unserializable result was
 * replaced with a placeholder. Strings, numbers, and booleans are kept whole.
 *
 * 日本語
 * 素の JSON 化によって古いスナップショットの結果の中身が失われた可能性があるか。オブジェクトは Error、Map、Set を
 * 含んでいた可能性があり、シリアライズできない結果はプレースホルダー文字列に置き換えられている。
 * 文字列・数値・真偽値はそのまま完全に保存される。
 */
function mayHaveLostDetail(result: unknown): boolean {
  return (
    (typeof result === 'object' && result !== null) ||
    (typeof result === 'string' && result.startsWith('(non-JSON-serializable '))
  );
}

/**
 * The preview a completed run is shown with. A live entry is rendered from
 * its value; a snapshot uses the preview it stored, or, when it predates
 * them, whatever its plain-JSON `result` kept. `legacy` marks an older
 * snapshot whose result may be missing detail.
 *
 * 日本語
 * 完了した実行を表示するときのプレビュー。稼働中のエントリはその値から描画する。スナップショットは保存された
 * プレビューを使い、プレビュー導入前の古いものなら素の JSON の `result` に残っている内容を使う。
 * `legacy` は、結果の詳細が欠けているかもしれない古いスナップショットであることを示す。
 */
function resultPreviewFor(
  entry: WorkflowTask,
  source: SnapshotSource | undefined,
): { preview?: WorkflowResultPreview; legacy: boolean } {
  if (entry.status !== 'completed') return { legacy: false };
  if (!source) {
    return { preview: buildWorkflowResultPreview(entry.result), legacy: false };
  }
  const { snapshot } = source;
  if (snapshot.resultPreview) {
    return { preview: snapshot.resultPreview, legacy: false };
  }
  // Without a stored preview an absent `result` is not "returned nothing":
  // older snapshots dropped undefined and never-recorded alike.
  // 日本語: 保存されたプレビューが無い場合、`result` が無いことは「何も返さなかった」を意味しない。
  // 古いスナップショットは、undefined の結果も記録されなかった結果も同じように落としていたため。
  if (!Object.hasOwn(snapshot, 'result')) return { legacy: true };
  const { result } = snapshot;
  return {
    preview: {
      ...buildWorkflowResultPreview(result),
      reportedFailures: reportedFailureLines(withoutHollowFailures(result)),
    },
    legacy: mayHaveLostDetail(result),
  };
}

// 【補足】複数行テキストの各行の先頭に prefix（字下げ）を付ける。
function indent(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

/** Persisted path of a run, when this Config's storage holds it. （この Config のストレージが保持している場合の、実行の永続化ファイルのパス。） */
async function confirmedSnapshotFile(
  config: Config,
  runId: string,
): Promise<string | undefined> {
  if (!isWorkflowRunId(runId) || !config.storage) return undefined;
  return (await readWorkflowSnapshot(config, runId))
    ? config.storage.getWorkflowRunSnapshotPath(runId)
    : undefined;
}

// 【補足】`/workflows <runId>` の詳細表示を行配列として組み立てる。基本情報、トークンと上限、エラー、
// スナップショットファイル、フェーズごとのトークン、最近のログ、失敗したエージェント、報告された失敗、結果のプレビューの順。
// エラーや結果などの外部由来の文字列は sanitizeWorkflowText で無害化し、truncateWorkflowText で長さを制限する。
function detailLines(
  entry: WorkflowTask,
  now: number,
  source?: SnapshotSource,
): string[] {
  const lines: string[] = [];
  const endTime = entry.endTime ?? now;
  const runtime = formatDuration(endTime - entry.startTime, {
    hideTrailingZeros: true,
  });

  lines.push(`Workflow ${entry.runId}`);
  if (entry.meta?.name) {
    lines.push(`  name        : ${entry.meta.name}`);
  }
  if (entry.meta?.description) {
    lines.push(`  description : ${entry.meta.description}`);
  }
  if (entry.meta?.whenToUse) {
    lines.push(`  whenToUse   : ${entry.meta.whenToUse}`);
  }
  lines.push(`  status      : ${entry.status}`);
  lines.push(`  runtime     : ${runtime}`);
  if (entry.currentPhase) {
    lines.push(`  currentPhase: ${entry.currentPhase}`);
  }
  lines.push(
    `  agents      : ${entry.agentsCompleted}/${entry.agentsDispatched}`,
  );
  // P5: surface budget + token usage. `tokens` shows actual usage even
  // when no cap is set (operators care about uncapped runs too); `cap`
  // is the env override or `(no cap)` when null.
  // P5 R1 (#7): apply `formatTokenCount` for consistency with `statusLinePresets`.
  //
  // 日本語
  // P5: 予算とトークン使用量を表示する。`tokens` は上限が無くても実際の使用量を表示する（運用者は上限なしの
  // 実行も気にするため）。`cap` は環境変数による上書き値、null なら `(no cap)`。
  // P5 R1 (#7): `statusLinePresets` と表記をそろえるため `formatTokenCount` を使う。
  lines.push(`  tokens      : ${formatTokenCount(entry.tokensSpent)}`);
  lines.push(
    `  cap         : ${entry.tokenBudgetTotal !== null ? formatTokenCount(entry.tokenBudgetTotal) : '(no cap)'}`,
  );
  if (entry.error) {
    const error = truncateWorkflowText(
      sanitizeWorkflowText(entry.error),
      MAX_DETAIL_ERROR_CHARS,
    );
    lines.push(`  error       : ${error.split('\n').join('\n    ')}`);
  }
  if (source?.file) {
    lines.push(`  snapshotFile: ${source.file}`);
  }
  if (entry.phases.length > 0) {
    lines.push('');
    lines.push(`  Phases (${entry.phases.length})`);
    for (const phase of entry.phases) {
      const phaseTokens = entry.perPhaseTokens.get(phase) ?? 0;
      const chip =
        phaseTokens > 0 ? ` · ${formatTokenCount(phaseTokens)}t` : '';
      lines.push(`    · ${phase}${chip}`);
    }
    // P5 R1 (#6): surface null-sentinel attribution — tokens spent BEFORE
    // the first `phase()` call accumulate under the `null` key. Without
    // this branch the entire pre-phase spend was invisible in the dump.
    // 日本語: P5 R1 (#6): null を番兵（sentinel）とした帰属を表示する — 最初の `phase()` 呼び出しより前に
    // 消費したトークンは `null` キーに積算される。この分岐が無いと、フェーズ開始前の消費がすべて出力から見えなかった。
    const prePhaseTokens = entry.perPhaseTokens.get(null) ?? 0;
    if (prePhaseTokens > 0) {
      lines.push(`    · (no phase) · ${formatTokenCount(prePhaseTokens)}t`);
    }
  }
  if (entry.recentLogs.length > 0) {
    lines.push('');
    lines.push(`  Logs (last ${entry.recentLogs.length})`);
    for (const line of entry.recentLogs) {
      lines.push(`    ${line}`);
    }
  }
  // 【補足】古いスナップショットにはエージェントの起動記録（dispatches）が無いので、「記録なし」と明示する。
  if (source && source.snapshot.dispatches === undefined) {
    lines.push('', '  Failed agents: not recorded in this snapshot');
  } else {
    const failures = buildFailureLines(entry);
    if (failures.length > 0) {
      const count = entry.dispatches.filter(
        (d) => d.status === 'failed',
      ).length;
      lines.push('', `  Failed agents (${count})`);
      for (const line of failures) lines.push(indent(line, '    '));
    }
  }
  const { preview, legacy } = resultPreviewFor(entry, source);
  // A stored preview is re-cleaned: the file is outside this process's control.
  // 保存されたプレビューも改めて無害化する。ファイルはこのプロセスの管理外にある（改ざんされうる）ため。
  const reported = (preview?.reportedFailures ?? []).map((line) =>
    truncateWorkflowText(sanitizeWorkflowText(line), MAX_FAILURE_LINE_CHARS),
  );
  if (reported.length > 0) {
    lines.push('', '  Reported failures');
    for (const line of reported) lines.push(indent(line, '    '));
  }
  if (entry.status === 'completed') {
    lines.push('', '  Result');
    if (!preview) {
      lines.push('    (this snapshot did not record a result)');
    } else {
      // Cleaning can widen a stored preview (a tab becomes two spaces), so
      // it is bounded again and the cut reported alongside a stored one.
      // 日本語: 無害化によって保存済みプレビューが長くなることがある（タブが空白 2 つになるなど）。そのため
      // 改めて長さを制限し、保存時の切り詰めと合わせて、切り詰めたことを表示する。
      const sanitized = sanitizeWorkflowText(preview.text);
      const text = truncateWorkflowText(
        sanitized,
        MAX_WORKFLOW_RESULT_PREVIEW_CHARS,
      );
      lines.push(indent(text, '    '));
      if (preview.truncated || text !== sanitized) {
        lines.push(
          `    (preview truncated to ${MAX_WORKFLOW_RESULT_PREVIEW_CHARS} characters)`,
        );
      }
    }
    if (legacy) {
      lines.push(
        '    (older snapshot: result details such as Error, Map, and Set values may be incomplete)',
      );
    }
  }
  return lines;
}

export const workflowsCommand: SlashCommand = {
  name: 'workflows',
  get description() {
    return t('List workflow runs or cooperatively pause/resume a live run');
  },
  get argumentHint() {
    return t('[mode [status|on|off] | runId | p <runId>]');
  },
  kind: CommandKind.BUILT_IN,
  // Same triple-mode coverage as `/tasks`: the dialog is richer in
  // interactive mode but headless / acp consumers need the text dump
  // as their only inspection path.
  // 日本語: `/tasks` と同じく 3 モードすべてに対応する。対話モードではダイアログの方が充実しているが、
  // ヘッドレス / acp の利用側にとってはこのテキスト出力が唯一の確認手段になる。
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  subCommands: [
    {
      name: 'mode',
      // 【補足】`/workflows mode`: Workflow ガイダンスモード（packages/core/src/core/workflow-mode.ts。モデルへの
      // リクエストに <system-reminder> を付けて Workflow ツールの利用へ誘導する）の表示・切替。requested は要求値、effective は実際に有効か（環境により使えない場合は reason に理由）。
      description: 'Show or change this session’s Workflow guidance mode',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'],
      canRunDuringStreaming: true,
      action: async (context, args) => {
        const config = context.services.config;
        if (!config?.isWorkflowModeSupported()) {
          return {
            type: 'message',
            messageType: 'error',
            content: 'Workflow mode is unavailable for this session owner.',
          };
        }
        const value = args.trim() || 'status';
        if (!['status', 'on', 'off'].includes(value)) {
          return {
            type: 'message',
            messageType: 'error',
            content: 'Usage: /workflows mode [status|on|off]',
          };
        }
        try {
          const state =
            value === 'status'
              ? config.getWorkflowMode()
              : await config.setWorkflowMode(value === 'on');
          return {
            type: 'message',
            messageType: 'info',
            content: `Workflow mode: ${state.requested ? 'on' : 'off'}${state.requested && !state.effective ? ' (unavailable)' : ''}${state.reason ? ` — ${state.reason}` : ''}`,
          };
        } catch (error) {
          return {
            type: 'message',
            messageType: 'error',
            content: error instanceof Error ? error.message : String(error),
          };
        }
      },
    },
  ],
  action: async (context, args) => {
    const { config } = context.services;
    if (!config) {
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: 'Config not available.',
      };
    }
    if (!config.isWorkflowsEnabled()) {
      return {
        type: 'message',
        messageType: 'error',
        content:
          'Workflows are disabled. Use /workflows mode status or off to manage the saved mode.',
      };
    }
    // 【補足】ここから先は args の形で分岐する: `p <runId>` → 一時停止/再開、それ以外の文字列 → 詳細表示、
    // 空 → 一覧表示。
    const registry = config.getWorkflowRunRegistry();
    const allEntries = registry.list();
    const trimmedArgs = (args ?? '').trim();
    const tokens = trimmedArgs.split(/\s+/);

    if (tokens[0] === 'p') {
      if (context.executionMode !== 'interactive') {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content:
            'Workflow pause controls are available only in the interactive TUI.',
        };
      }
      if (tokens.length !== 2 || !tokens[1]) {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: 'Usage: /workflows p <runId>',
        };
      }
      const runId = tokens[1];
      let target = registry.get(runId);
      let fromSnapshot = false;
      if (!target) {
        // Fall back to a persisted snapshot — the same source the listing
        // and detail view merge in. A terminal run evicted from the
        // in-memory registry (10-entry cap) or left behind by an earlier
        // CLI process is still known to this command; answering "Unknown
        // live workflow runId" for it contradicts the listing.
        //
        // 日本語
        // 永続化されたスナップショットにフォールバックする — 一覧と詳細表示が統合しているのと同じ情報源。
        // メモリ上のレジストリから追い出された終了済みの実行（保持上限 10 件）や、以前の CLI プロセスが残した実行も、
        // このコマンドは把握している。それに対して「Unknown live workflow runId」と答えると一覧表示と矛盾する。
        const snapshot = (await listWorkflowSnapshots(config)).find(
          (s) => s.runId === runId,
        );
        if (snapshot) {
          target = snapshotToTask(snapshot);
          fromSnapshot = true;
        }
      }
      if (!target) {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: `Unknown live workflow runId: ${runId}`,
        };
      }
      // Terminal status before the foreground gate: a still-retained
      // terminal foreground run must get the same terminal wording a
      // snapshot-only hit gets, not the foreground wording (which
      // implies backgrounding would help — impossible for a run that
      // already settled).
      //
      // 日本語
      // フォアグラウンドかどうかの判定より先に終了状態を判定する: まだ保持されている終了済みのフォアグラウンド実行にも、
      // スナップショットだけで見つかった場合と同じ「終了済み」の文言を返すべきで、フォアグラウンド用の文言
      // （バックグラウンドにすれば解決するかのような表現 — 既に決着した実行には不可能）を返してはならない。
      if (isTerminalWorkflowStatus(target.status)) {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: `Workflow ${runId} is ${target.status} and cannot be paused or resumed.`,
        };
      }
      if (!fromSnapshot && !target.isBackgrounded) {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content:
            'Foreground workflow runs cannot be paused or resumed; only background runs support cooperative pause.',
        };
      }
      // 【補足】状態遷移: running → (pause) → pausing → paused → (resume) → running。
      // 「協調的（cooperative）」とは強制停止ではなく、ワークフロー側が区切りのよい所で停止に応じる方式のこと。
      // pause()/resume() は状態が想定外に変わっていれば false を返す。
      if (target.status === 'pausing') {
        return {
          type: 'message' as const,
          messageType: 'warning' as const,
          content: `Workflow ${runId} is still pausing; wait until it reaches paused before resuming.`,
        };
      }
      if (target.status === 'running') {
        return registry.pause(runId)
          ? {
              type: 'message' as const,
              messageType: 'info' as const,
              content: `Cooperative pause requested for workflow ${runId}.`,
            }
          : {
              type: 'message' as const,
              messageType: 'error' as const,
              content: `Workflow ${runId} could not be paused because its state changed.`,
            };
      }
      if (target.status === 'paused') {
        return registry.resume(runId)
          ? {
              type: 'message' as const,
              messageType: 'info' as const,
              content: `Resume requested for workflow ${runId}.`,
            }
          : {
              type: 'message' as const,
              messageType: 'error' as const,
              content: `Workflow ${runId} could not be resumed because its state changed.`,
            };
      }
      return {
        type: 'message' as const,
        messageType: 'error' as const,
        content: `Workflow ${runId} is ${target.status} and cannot be paused or resumed.`,
      };
    }

    // Targeted detail view: `/workflows wf_abc123` opens the detail
    // dump for that run if it exists. Reject early on unknown runId so
    // the user sees a clear error instead of an empty listing.
    // 日本語: 対象を絞った詳細表示: `/workflows wf_abc123` は、その実行が存在すれば詳細を出力する。
    // 未知の runId は早めに拒否し、空の一覧ではなく分かりやすいエラーをユーザーに見せる。
    if (trimmedArgs.length > 0) {
      let target = registry.get(trimmedArgs);
      let source: SnapshotSource | undefined;
      if (!target) {
        // Fall back to a persisted snapshot — the run may predate this CLI
        // process (the in-memory registry dies with the process, the
        // snapshot on disk does not).
        // 日本語: 永続化されたスナップショットにフォールバックする — その実行はこの CLI プロセスより前のもの
        // かもしれない（メモリ上のレジストリはプロセスと共に消えるが、ディスク上のスナップショットは残る）。
        const snapshot = (await listWorkflowSnapshots(config)).find(
          (s) => s.runId === trimmedArgs,
        );
        if (snapshot) {
          target = snapshotToTask(snapshot);
          source = {
            snapshot,
            file: await confirmedSnapshotFile(config, snapshot.runId),
          };
        }
      }
      if (!target) {
        return {
          type: 'message' as const,
          messageType: 'error' as const,
          content: `Unknown workflow runId: ${trimmedArgs}`,
        };
      }
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: detailLines(target, Date.now(), source).join('\n'),
      };
    }

    // Merge persisted snapshots (runs from earlier CLI processes) into the
    // listing. In-memory registry entries win on a runId collision — they
    // carry live status, while a snapshot is a frozen terminal projection.
    // 日本語: 永続化されたスナップショット（以前の CLI プロセスの実行）を一覧に統合する。runId が衝突したら
    // メモリ上のレジストリのエントリを優先する。そちらは最新の状態を持つが、スナップショットは終了時点で凍結された写しだから。
    const snapshots = await listWorkflowSnapshots(config);
    const liveRunIds = new Set(allEntries.map((e) => e.runId));
    const snapshotTasks = snapshots
      .filter((s) => !liveRunIds.has(s.runId))
      .map(snapshotToTask);

    if (allEntries.length === 0 && snapshotTasks.length === 0) {
      return {
        type: 'message' as const,
        messageType: 'info' as const,
        content: 'No workflow runs recorded yet.',
      };
    }

    const now = Date.now();
    // Order: active first (oldest startTime first inside the bucket so
    // long-runners stay visible), then terminal by endTime DESC. Mirrors
    // the dialog's two-bucket sort. Snapshots are always terminal, so they
    // only ever join the second bucket.
    //
    // 日本語
    // 並び順: 実行中を先に（長時間実行が見えるよう、その中では開始時刻の古い順）、次に終了済みを終了時刻の新しい順。
    // ダイアログの 2 グループ方式のソートと同じ。スナップショットは常に終了済みなので、2 つ目のグループにだけ入る。
    const active = allEntries
      .filter((e) => isActiveWorkflowStatus(e.status))
      .sort((a, b) => a.startTime - b.startTime);
    const terminal = [
      ...allEntries.filter((e) => !isActiveWorkflowStatus(e.status)),
      ...snapshotTasks,
    ].sort((a, b) => (b.endTime ?? 0) - (a.endTime ?? 0));

    const lines: string[] = [];
    if (context.executionMode === 'interactive') {
      lines.push(
        t(
          'Tip: use `/workflows p <runId>` or Background tasks + p to cooperatively pause/resume; use `/workflows <runId>` for details.',
        ),
        '',
      );
    }
    lines.push(
      `Workflow runs (${active.length + terminal.length} total · ${active.length} active)`,
      '',
    );
    if (active.length > 0) {
      lines.push('Active');
      for (const entry of active) lines.push(rowLine(entry, now));
      lines.push('');
    }
    if (terminal.length > 0) {
      lines.push('Recent');
      for (const entry of terminal) lines.push(rowLine(entry, now));
    }

    return {
      type: 'message' as const,
      messageType: 'info' as const,
      content: lines.join('\n'),
    };
  },
};
