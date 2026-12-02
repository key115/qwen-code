/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Document-transform specifics of the agent-prepared Batch workflow:
// assemble one self-contained chat request per item, then validate and
// deliver what comes back. The product contract is "one source document ->
// one complete target document": the model returns content only, paths and
// commands inside its output are data, never executed.
// エージェントが用意する Batch ワークフローのうち、文書変換に固有の処理。
// 各項目につき単独で成立するチャット要求を1つ組み、返った結果を検証して渡す。
// 入力文書1つに対して完成した出力文書1つを返す仕様で、モデルは本文だけを返す。
// 出力内のパスやコマンドはデータとして扱い、実行しない。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  isQwenFamilyWireModel,
  isTieredEffortWireModel,
} from '@qwen-code/qwen-code-core/core/modalityDefaults.js';
import { isWithinRoot } from '../config/path-comparison.js';
import type { BatchPlan, TaskItem } from './batch-task.js';
import { customIdOf, targetProblem } from './batch-task.js';

export const sha256 = (text: string) =>
  crypto.createHash('sha256').update(text).digest('hex');

/**
 * Rough token estimate for budgeting only: ~4 chars/token for Latin text and
 * ~1.5 for CJK and other wide scripts, counted per character so a Chinese
 * document is not under-estimated by half. Never shown as metering; actual
 * usage comes back in the batch output lines.
 */
// 予算決めだけに使うトークン数の概算。
// ラテン文字は約4文字、CJK などの幅の広い文字は約1.5文字を1トークンとして文字ごとに数え、中国語文書の量を半分ほどに過小評価しないようにする。
// 従量計測としては表示せず、実際の利用量はバッチ出力の各行を参照する。
export const estimateTokens = (text: string) => {
  let latin = 0;
  let wide = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) < 0x2e80) latin++;
    else wide++;
  }
  // latin / 4 + wide / 1.5, in integers so the result is exact.
  // 計算は latin / 4 + wide / 1.5 に相当する。
  // 結果を正確にするため整数で計算する。
  return Math.max(1, Math.ceil((3 * latin + 8 * wide) / 12));
};

export interface AssembledRequest {
  customId: string;
  itemId: string;
  line: Record<string, unknown>;
  inputTokens: number;
  sourceSha256: string;
}

export class AssemblyError extends Error {}

/**
 * Request parameters frozen from the realtime generation config when a task
 * is created, so Batch runs the same sampling and thinking mode the user
 * already runs — a Batch-only default would make the cost/quality comparison
 * against realtime meaningless — and every retry reuses them instead of
 * whatever the config says later.
 */
// タスク作成時にリアルタイムの生成設定からリクエストのパラメーターを固定する。
// サンプリングや思考モードを Batch だけの既定値にすると、リアルタイムとの費用・品質の比較ができない。
// 再試行も後で変更した設定ではなく固定した値を使う。
export interface FrozenRequest {
  /** Chat-completions body fields (sampling, `max_tokens`, `enable_thinking`). */
  // Chat Completions のリクエスト本文のフィールド（サンプリング設定、max_tokens、enable_thinking）。
  params: Record<string, unknown>;
  /** The model rejects `enable_thinking: false`. */
  // このモデルは enable_thinking: false を受け付けない。
  thinkingMandatory?: boolean;
  /** Configured settings Batch requests do not reproduce, for the summary. */
  // 設定済みだが Batch のリクエストには反映しない項目。
  // 要約に使う。
  notes: string[];
}

export interface GenerationConfigLike {
  samplingParams?: Record<string, unknown>;
  extra_body?: Record<string, unknown>;
  reasoning?: false | { effort?: string; budget_tokens?: number };
  thinkingMandatory?: boolean;
}

// Output-budget keys some endpoints read instead of `max_tokens`. When the
// frozen params carry one, the limit goes there: realtime never sends it
// alongside `max_tokens`, because some endpoints reject the pair.
// エンドポイントによっては出力上限を max_tokens 以外のキーから読む。
// 固定したパラメーターにそのキーがあれば、そこに上限を設定する。
// 両方同時に送ると拒否するエンドポイントがあるため、リアルタイム経路と同じく max_tokens と併記しない。
const PROVIDER_OUTPUT_BUDGET_KEYS = ['max_completion_tokens', 'max_new_tokens'];

/** The body key an output limit is written under for these params. */
// このパラメーターで出力上限を書き込む本文のキー。
export const outputBudgetKey = (params: Record<string, unknown> = {}) =>
  PROVIDER_OUTPUT_BUDGET_KEYS.find((key) => params[key] !== undefined) ??
  'max_tokens';

/**
 * The Qwen-on-DashScope wire shape for "thinking off", as realtime emits it:
 * the tiered family reads `reasoning_effort`, the rest `enable_thinking`.
 * Enabling a tiered model removes the disable override, preserving its default
 * or an explicitly configured effort. Other model families get nothing here.
 */
// DashScope 上の Qwen で思考を無効にするリアルタイム経路の形式。
// 段階指定に対応する系列では reasoning_effort、それ以外の Qwen では enable_thinking を使う。
// 段階指定モデルで有効にする場合は無効化用の上書きを外し、既定値か明示した強度を残す。
// ほかのモデル系列には何も設定しない。
export function setThinking(
  params: Record<string, unknown>,
  model: string | undefined,
  enabled: boolean,
): boolean {
  if (isTieredEffortWireModel(model)) {
    delete params['enable_thinking'];
    delete params['thinking_budget'];
    if (!enabled) params['reasoning_effort'] = 'none';
    else if (params['reasoning_effort'] === 'none')
      delete params['reasoning_effort'];
    return true;
  }
  if (isQwenFamilyWireModel(model)) {
    if (enabled && params['reasoning_effort'] === 'none')
      delete params['reasoning_effort'];
    params['enable_thinking'] = enabled;
    return true;
  }
  return false;
}

export function freezeRequest(
  config: GenerationConfigLike | undefined,
  model?: string,
): FrozenRequest {
  const notes: string[] = [];
  // Realtime sends samplingParams and extra_body to the wire verbatim, with
  // extra_body merged last; Batch reproduces exactly that.
  // リアルタイム経路は samplingParams と extra_body をそのまま送信し、extra_body を最後に統合する。
  // Batch でもこの順序と値を再現する。
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries({
    ...config?.samplingParams,
    ...config?.extra_body,
  })) {
    if (value !== undefined && value !== null) params[key] = value;
  }
  // Realtime applies `reasoning: false` after merging extra_body (pipeline
  // disable path), so a preset's `extra_body.enable_thinking: true` does not
  // keep thinking on there; it must not here either.
  // リアルタイム経路は extra_body の統合後に reasoning: false を適用するため、プリセットに extra_body.enable_thinking: true があっても思考が有効にならない。
  // ここでも同じ結果にする。
  if (
    config?.reasoning === false &&
    !config.thinkingMandatory &&
    !setThinking(params, model, false)
  ) {
    notes.push(
      `disabled reasoning is not reproduced for ${model ?? 'this model'} in Batch requests; the provider default thinking mode applies`,
    );
  }
  if (
    config?.thinkingMandatory &&
    (config.reasoning === false ||
      params['enable_thinking'] === false ||
      params['reasoning_effort'] === 'none')
  ) {
    if (params['enable_thinking'] === false) delete params['enable_thinking'];
    if (params['reasoning_effort'] === 'none')
      delete params['reasoning_effort'];
    notes.push('thinking cannot be disabled for this model; left on');
  }
  if (
    config?.reasoning &&
    (config.reasoning.effort !== undefined ||
      config.reasoning.budget_tokens !== undefined) &&
    params['enable_thinking'] === undefined &&
    params['reasoning_effort'] === undefined &&
    params['thinking_budget'] === undefined
  ) {
    notes.push(
      'the configured reasoning effort is not reproduced in Batch requests; the provider default thinking mode applies',
    );
  }
  return {
    params,
    ...(config?.thinkingMandatory ? { thinkingMandatory: true } : {}),
    notes,
  };
}

/** One-line description of the thinking mode a frozen request runs with. */
// 固定済みの要求がどの思考モードで実行されるかを1行で示す。
export function describeThinking(request: FrozenRequest | undefined): string {
  const value =
    request?.params['reasoning_effort'] === 'none'
      ? false
      : request?.params['enable_thinking'];
  return value === true
    ? 'thinking on'
    : value === false
      ? 'thinking off'
      : 'thinking: provider default';
}

/**
 * Read each item's source and build its request line. Sources are resolved
 * against the project root recorded in the task; anything escaping it
 * (`../`, absolute paths) is refused before a byte leaves the machine.
 */
// 項目ごとに元の文書を読み、要求の行を組み立てる。
// タスクに記録したプロジェクトルートを基準にパスを解決し、親参照や絶対パスなどで外を指すものはデータを送信する前に拒否する。
export function assembleRequests(
  plan: BatchPlan,
  items: TaskItem[],
  attempt: number,
  projectRoot: string,
  model: string,
  request?: FrozenRequest,
): AssembledRequest[] {
  const requests: AssembledRequest[] = [];
  for (const item of items) {
    const sourcePath = resolveInsideRoot(projectRoot, item.source);
    if (sourcePath === undefined) {
      throw new AssemblyError(
        `item "${item.id}": source "${item.source}" escapes the project root`,
      );
    }
    // The lexical check above does not see symlinks: a source like
    // `docs/key.md -> ~/.ssh/id_rsa` would otherwise be read and uploaded.
    // 上の文字列上の確認だけではシンボリックリンクの参照先は分からない。
    // プロジェクト外のファイルを誤って読み取りアップロードするのを防ぐため、実際の参照先を確認する。
    if (!isRealPathInsideRoot(projectRoot, sourcePath)) {
      throw new AssemblyError(
        `item "${item.id}": source "${item.source}" resolves outside the project root`,
      );
    }
    let content: string;
    try {
      content = fs.readFileSync(sourcePath, 'utf8');
    } catch (error) {
      throw new AssemblyError(
        `item "${item.id}": cannot read source ${sourcePath}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    const messages: Array<Record<string, string>> = [];
    if (plan.shared.system) {
      messages.push({ role: 'system', content: plan.shared.system });
    }
    // The source body is data for the transform, so it travels inside an
    // explicit envelope that cannot be confused with the instructions.
    // 元の本文は変換対象のデータなので、指示文と区別できるよう明示的に囲んで渡す。
    messages.push({
      role: 'user',
      content:
        `${plan.shared.instructions}\n\n` +
        `<document path="${item.source}">\n${content}\n</document>`,
    });
    // Frozen realtime parameters first; the plan only overrides what it
    // sets explicitly.
    // 固定済みのリアルタイム用パラメーターを先に適用し、計画では明示した値だけを上書きする。
    const body: Record<string, unknown> = {
      ...request?.params,
      model,
      messages,
    };
    if (plan.maxOutputTokens !== undefined) {
      body[outputBudgetKey(request?.params)] = plan.maxOutputTokens;
    }
    if (plan.enableThinking !== undefined) {
      setThinking(body, model, plan.enableThinking);
    }
    const inputTokens = estimateTokens(JSON.stringify(messages));
    requests.push({
      customId: customIdOf(item.id, attempt),
      itemId: item.id,
      line: {
        custom_id: customIdOf(item.id, attempt),
        method: 'POST',
        url: '/v1/chat/completions',
        body,
      },
      inputTokens,
      sourceSha256: sha256(content),
    });
  }
  return requests;
}

// A path that does not exist yet has nothing to follow; the read that
// comes next reports it by name.
// まだ存在しないパスにはたどれる実体がない。
// その後の読み取りで該当の名前を含むエラーが出る。
function isRealPathInsideRoot(projectRoot: string, p: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    return true;
  }
  const realRoot = fs.realpathSync(projectRoot);
  return isWithinRoot(real, realRoot);
}

function resolveInsideRoot(
  projectRoot: string,
  relative: string,
): string | undefined {
  if (path.isAbsolute(relative)) return undefined;
  const resolved = path.resolve(projectRoot, relative);
  return isWithinRoot(resolved, projectRoot) ? resolved : undefined;
}

export interface OutputLine {
  custom_id?: string;
  response?: { status_code?: number; body?: unknown };
  error?: unknown;
}

/**
 * Parse a provider result file. Without `onMalformed` a bad line throws;
 * with it the line is reported and skipped, so one corrupt line cannot
 * block every other item's delivery — its item then fails as "no result".
 */
// プロバイダーの結果ファイルを解析する。
// 不正な行があれば、onMalformed がなければ例外、あればその行を報告して読み飛ばす。
// 1行の破損で他の結果まで配信できなくなるのを防ぎ、当該項目だけが「結果なし」で失敗する。
export function parseOutputJsonl(
  text: string,
  onMalformed?: (message: string) => void,
): OutputLine[] {
  const lines: OutputLine[] = [];
  let lineNo = 0;
  for (const raw of text.split('\n')) {
    lineNo += 1;
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw) as OutputLine);
    } catch (error) {
      const message = `output line ${lineNo}: ${error instanceof Error ? error.message : String(error)}`;
      if (!onMalformed) throw new Error(message);
      onMalformed(message);
    }
  }
  return lines;
}

export type ResultVerdict =
  | { kind: 'ok'; content: string }
  | {
      kind: 'failed';
      reason: string;
      /** Hit the output limit: resending unchanged would fail the same way. */
      // 出力上限に達したため、同じまま送り直すと同様に失敗する。
      truncated?: boolean;
    };

/**
 * Turn one provider output line into a delivery decision. A billed request
 * can still be unusable — refusal, truncation, an unexpected tool call — so
 * "HTTP 200 from the batch" is necessary but never sufficient.
 */
// プロバイダーの出力1行から、結果を渡せるか判断する。
// 課金済みでも生成拒否、途中での切れ、想定外のツール呼び出しなどで成果を使えない場合がある。
// バッチが HTTP 200 を返しただけでは不十分。
export function classifyResult(line: OutputLine): ResultVerdict {
  if (line.error !== undefined && line.error !== null) {
    return {
      kind: 'failed',
      reason: `provider error: ${summarize(line.error)}`,
    };
  }
  const status = line.response?.status_code;
  if (status !== 200) {
    return {
      kind: 'failed',
      reason: `request status ${String(status)}: ${summarize(line.response?.body)}`,
    };
  }
  const body = line.response?.body as
    | {
        choices?: Array<{
          finish_reason?: string | null;
          message?: { content?: unknown; tool_calls?: unknown };
        }>;
      }
    | undefined;
  const choice = body?.choices?.[0];
  if (!choice) {
    return { kind: 'failed', reason: 'response body has no choices' };
  }
  if (choice.finish_reason === 'length') {
    return {
      kind: 'failed',
      reason: 'output truncated (finish_reason=length)',
      truncated: true,
    };
  }
  if (choice.finish_reason !== 'stop' && choice.finish_reason != null) {
    return {
      kind: 'failed',
      reason: `unexpected finish_reason=${String(choice.finish_reason)}`,
    };
  }
  const message = choice.message ?? {};
  const toolCalls = message.tool_calls;
  if (Array.isArray(toolCalls) ? toolCalls.length > 0 : toolCalls != null) {
    return {
      kind: 'failed',
      reason: 'model returned tool calls; this workflow executes none of them',
    };
  }
  if (typeof message.content !== 'string' || !message.content.trim()) {
    return { kind: 'failed', reason: 'empty completion content' };
  }
  // Deliver exactly what the model returned: leading whitespace and the
  // trailing newline can be meaningful (an indented code block), so trim()
  // only guards emptiness, never edits the document. Truncation is caught by
  // finish_reason above.
  // 行頭の空白や末尾の改行はインデント付きコードブロックなどで意味を持つため、モデルの出力をそのまま渡す。
  // trim() は空かどうかの判定だけに使い、本文を変更しない。
  // 出力が途中で切れた場合は前段の finish_reason で検出する。
  return { kind: 'ok', content: message.content };
}

const summarize = (value: unknown) => JSON.stringify(value)?.slice(0, 300);

export type DeliveryOutcome =
  | { kind: 'delivered'; targetPath: string }
  | { kind: 'held'; reason: string; sourceChanged?: true };

/**
 * Publish one validated result. No-overwrite is the contract: a target that
 * exists with different content is a conflict to report, not something to
 * clobber; a target that already holds exactly this content counts as
 * delivered, which is what makes re-running collect idempotent.
 */
// 検証済みの結果を1つ公開する。
// 異なる内容のファイルがすでにあれば上書きせず競合を報告する。
// すでに内容が完全に一致していれば配信済みとみなすので、collect を繰り返しても同じ結果になる。
export function deliverResult(
  item: TaskItem,
  content: string,
  projectRoot: string,
  expectedSourceSha256: string | undefined,
): DeliveryOutcome {
  const targetPath = resolveInsideRoot(projectRoot, item.target);
  if (targetPath === undefined) {
    return {
      kind: 'held',
      reason: `target "${item.target}" escapes the project root`,
    };
  }
  if (expectedSourceSha256 !== undefined) {
    const sourcePath = resolveInsideRoot(projectRoot, item.source);
    let current: string | undefined;
    try {
      current =
        sourcePath === undefined
          ? undefined
          : sha256(fs.readFileSync(sourcePath, 'utf8'));
    } catch {
      current = undefined;
    }
    if (current === undefined) {
      return {
        kind: 'held',
        reason: `source "${item.source}" is no longer readable; not writing a transform of a vanished input`,
      };
    }
    if (current !== expectedSourceSha256) {
      return {
        kind: 'held',
        reason: `source "${item.source}" changed since submission; \`qwen batch retry\` resubmits it against the new source`,
        sourceChanged: true,
      };
    }
  }
  const parent = path.dirname(targetPath);
  const realRoot = fs.realpathSync(projectRoot);
  // Containment must be proven before anything is created: with a symlink
  // in the existing chain (linked -> /outside), a recursive mkdir would
  // otherwise create the missing tail outside the project first.
  // 何かを作成する前に、保存先がプロジェクト内に収まることを確認する。
  // 既存のディレクトリの経路に外部を指すシンボリックリンクがあると、再帰的な mkdir が不足分をプロジェクトの外に作ってしまう。
  let ancestor = parent;
  while (!fs.existsSync(ancestor)) {
    const up = path.dirname(ancestor);
    if (up === ancestor) break;
    ancestor = up;
  }
  if (!isWithinRoot(fs.realpathSync(ancestor), realRoot)) {
    return {
      kind: 'held',
      reason: `target directory "${item.target}" resolves outside the project root`,
    };
  }
  const ancestorProblem = targetProblem(
    path.relative(realRoot, fs.realpathSync(ancestor)),
  );
  if (ancestorProblem) {
    return {
      kind: 'held',
      reason: `target directory "${item.target}" ${ancestorProblem}`,
    };
  }
  fs.mkdirSync(parent, { recursive: true });
  // Revalidate the created parent: the chain must really live under the
  // project at delivery time, not just before the mkdir.
  // 作成した親ディレクトリを再検証する。
  // mkdir の前に確認しただけでなく、実際に配信するときもプロジェクトの配下にある必要がある。
  const realParent = fs.realpathSync(parent);
  if (!isWithinRoot(realParent, realRoot)) {
    return {
      kind: 'held',
      reason: `target directory "${item.target}" resolves outside the project root`,
    };
  }
  const parentProblem = targetProblem(path.relative(realRoot, realParent));
  if (parentProblem) {
    return {
      kind: 'held',
      reason: `target directory "${item.target}" ${parentProblem}`,
    };
  }
  if (fs.existsSync(targetPath)) {
    const existing = fs.readFileSync(targetPath, 'utf8');
    if (existing === content) {
      return { kind: 'delivered', targetPath };
    }
    return {
      kind: 'held',
      reason: `target "${item.target}" already exists with different content; kept both`,
    };
  }
  // Exclusive create: a target that appeared since the check above (another
  // collect, an editor save) is refused, never overwritten.
  // 排他的に作成する。
  // 直前の確認後に別の回収処理やエディターが作った保存先は拒否し、上書きしない。
  try {
    fs.writeFileSync(targetPath, content, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      // The exclusive create means a file left at targetPath is this write's
      // own partial: remove it, or the next collect reads the truncated
      // debris as a user edit and wedges the item as a permanent conflict.
      // 排他的に作成したので、失敗後に targetPath にあるファイルは今回の書き込みの途中結果。
      // 削除しないと、次の回収がこれを利用者の編集と取り違え、恒久的な競合として処理が止まる。
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
        // The write error is the one to report.
        // 報告すべきものは書き込み時のエラー。
      }
      throw error;
    }
    return {
      kind: 'held',
      reason: `target "${item.target}" appeared while delivering; kept both`,
    };
  }
  return { kind: 'delivered', targetPath };
}
