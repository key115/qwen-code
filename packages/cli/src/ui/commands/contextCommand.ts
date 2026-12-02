/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CommandContext,
  type SlashCommand,
  CommandKind,
} from './types.js';
import {
  MessageType,
  type HistoryItemContextUsage,
  type ContextCategoryBreakdown,
  type ContextTier,
  type ContextToolDetail,
  type ContextMemoryDetail,
  type ContextSkillDetail,
} from '../types.js';
import type { Content, Part } from '@google/genai';
import {
  DiscoveredMCPTool,
  uiTelemetryService,
  getMainSessionBaseSystemPrompt,
  DEFAULT_TOKEN_LIMIT,
  ToolNames,
  buildAvailableSkillsReminder,
  isSkillListingReminder,
  computeThresholds,
  getStartupContextLength,
  estimateContextTextTokens,
  resolveSlimmingConfig,
  formatContextFileDisplayPath,
  getAllMemoryFilenames,
  isSubpath,
  Storage,
  type CompactionThresholds,
} from '@qwen-code/qwen-code-core';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  getAutoMemorySnapshot,
  withoutAutoMemorySnapshots,
} from '@qwen-code/qwen-code-core/memory/request-context.js';
import { t } from '../../i18n/index.js';
import * as path from 'node:path';
import { getSanitizedExtensionDisplayName } from '../../utils/extension-mention.js';

// 【補足】このファイルの役割: スラッシュコマンド `/context [detail]` の定義と、
// コンテキストウィンドウ使用量の集計ロジック。現在のセッションがモデルへ送るリクエストの中身を
// カテゴリ別（システムプロンプト・組み込みツール・MCP ツール・指示ファイル（QWEN.md 等）・
// 自動メモリ・スキル・起動時コンテキスト・会話メッセージ）にトークン数で見積もり、
// 圧縮（compaction）のしきい値と現在の段階（tier: safe / warn / auto / hard）も示す。
//   - collectContextData(): 集計本体。acp-integration/acpAgent.ts や
//     nonInteractive/control/controllers/systemController.ts からも再利用される。
//   - formatContextUsageText(): 集計結果をテキスト化（非対話モード・ACP 用）。
//     対話モードでは CONTEXT_USAGE 型の履歴項目として ContextUsage.tsx コンポーネントが描画する。
// 【補足】全体の考え方: 各トークンが「ちょうど 1 つのカテゴリ」に計上（billing）されるよう、
// 他カテゴリが既に計上した部分（スキル本文・スキル一覧のリマインダー等）は会話側から除外している。
// トークン数は estimateContextTextTokens()（packages/core/src/services/tokenEstimation.ts）による推定値で、
// 合計の「Used」だけはプロバイダー（API）が報告した実測値を優先する。
// services/BuiltinCommandLoader.ts で登録される。

/**
 * Classify a token count against the three-tier compaction ladder. Mirrors
 * the gating logic in `chatCompressionService` / `llmChat` so the
 * `/context` output's "current tier" label reflects exactly which tier the
 * runtime would treat the session as sitting in.
 *
 * 日本語
 * トークン数を 3 段階の圧縮しきい値に照らして分類する。`chatCompressionService` / `llmChat` の
 * 判定ロジックと同じにしてあり、`/context` 出力の「current tier」ラベルが、実行時に
 * セッションがどの段階にあるとみなされるかを正確に反映するようにしている。
 * 【補足】warn: 警告表示、auto: 自動圧縮の発動、hard: 強制的な対処が必要な上限、の目安。
 */
function currentTier(
  tokens: number,
  thresholds: CompactionThresholds,
): ContextTier {
  if (tokens >= thresholds.hard) return 'hard';
  if (tokens >= thresholds.auto) return 'auto';
  if (tokens >= thresholds.warn) return 'warn';
  return 'safe';
}

/**
 * Absolute context-file path → its extension-attributed display label.
 *
 * An extension's context file is resident in every request of every session it
 * is active in, and its marker path alone does not say which extension is
 * paying for it (#12030). Built from the live extension list so a row can name
 * the owner instead of an opaque path.
 *
 * 日本語
 * コンテキストファイルの絶対パス → 拡張機能名を添えた表示ラベル、の対応表。
 *
 * 拡張機能のコンテキストファイルは、その拡張が有効なすべてのセッションの毎リクエストに常駐するが、
 * マーカーのパスだけでは、どの拡張機能がそのコストを払っているのか分からない（#12030）。
 * 現在有効な拡張機能の一覧から作ることで、意味の分かりにくいパスではなく所有者名を行に表示できる。
 */
function extensionContextFileOwners(
  config: import('@qwen-code/qwen-code-core').Config,
  workingDir: string,
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const extension of config.getActiveExtensions?.() ?? []) {
    const displayName = getSanitizedExtensionDisplayName(extension);
    for (const contextFile of extension.contextFiles ?? []) {
      const absolutePath = path.resolve(workingDir, contextFile);
      const fileLabel = formatContextFileDisplayPath(
        absolutePath,
        extension.path,
      );
      owners.set(
        absolutePath,
        `${t('Extension')}: ${displayName} · ${fileLabel}`,
      );
    }
  }
  return owners;
}

/**
 * Parse concatenated memory content into individual file entries.
 * Memory content format: "--- Context from: <path> ---\n<content>\n--- End of Context from: <path> ---"
 *
 * 日本語
 * 連結されたメモリ内容（QWEN.md などの指示ファイル群）を、ファイルごとの項目に分解する。
 * メモリ内容の形式は上記のとおり、開始マーカーと終了マーカーでファイル内容を囲んだもの。
 * 【補足】各項目には表示用パスと推定トークン数、クライアントが開ける場合だけ absolutePath を付ける。
 */
function parseMemoryFiles(
  memoryContent: string,
  workingDir: string,
  extensionOwners: ReadonlyMap<string, string> = new Map(),
  admissionRoot: string = workingDir,
): ContextMemoryDetail[] {
  if (!memoryContent || memoryContent.trim().length === 0) return [];

  const results: ContextMemoryDetail[] = [];
  // The preview resolves the owning workspace from the session's admission
  // root (status.workspaceRoot), which stays put when session/cd relocates
  // the live cwd. Gate on that same root — not the live working dir — so a
  // row is a link exactly when the client can read it; a global memory file
  // is read through the workspace-independent memory route. Normalize both
  // sides of the global-dir comparison: getGlobalQwenDir() returns an
  // absolute QWEN_HOME verbatim, trailing separator included, while
  // path.dirname() never produces one.
  //
  // 日本語
  // プレビュー機能は、所有するワークスペースをセッションの受け入れルート（status.workspaceRoot）から
  // 解決する。これは session/cd で実際の cwd が移動しても変わらない。そこで実際の作業ディレクトリでは
  // なく同じルートで判定し、クライアントが読めるときに限り行をリンクにする。グローバルのメモリファイルは
  // ワークスペースに依存しないメモリ用ルート経由で読まれる。グローバルディレクトリの比較では両辺を
  // 正規化する。getGlobalQwenDir() は絶対パスの QWEN_HOME を末尾の区切り文字ごとそのまま返すが、
  // path.dirname() は決して末尾に区切り文字を付けないため。
  const root = path.resolve(admissionRoot);
  const globalDir = path.resolve(Storage.getGlobalQwenDir());
  const memoryFilenames = new Set(getAllMemoryFilenames());
  const openablePath = (absolutePath: string): string | undefined =>
    isSubpath(root, absolutePath) ||
    (path.resolve(path.dirname(absolutePath)) === globalDir &&
      memoryFilenames.has(path.basename(absolutePath)))
      ? absolutePath
      : undefined;
  // Use backreference (\1) to ensure start/end path markers match
  // 後方参照（\1）を使い、開始マーカーと終了マーカーのパスが一致することを保証する
  const regex =
    /--- Context from: (.+?) ---\n([\s\S]*?)--- End of Context from: \1 ---/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(memoryContent)) !== null) {
    const filePath = match[1]!;
    const content = match[2]!;
    // Marker paths are relative to the session working directory (where
    // memory discovery ran, which may differ from process.cwd() in
    // ACP/daemon-served sessions); shorten home-dir files to `~/...` so
    // global memory files don't render as `../../..` chains.
    //
    // 日本語
    // マーカーのパスはセッションの作業ディレクトリ（メモリ探索を実行した場所。ACP/デーモンが提供する
    // セッションでは process.cwd() と異なることがある）からの相対パス。ホームディレクトリ配下の
    // ファイルは `~/...` に短縮し、グローバルなメモリファイルが `../../..` の連なりで表示されないようにする。
    const absolutePath = path.resolve(workingDir, filePath);
    const owner = extensionOwners.get(absolutePath);
    const openPath = openablePath(absolutePath);
    results.push({
      // An extension's file is named by its extension rather than by a path
      // under the install directory, which is what makes the row actionable:
      // the reader can disable or migrate that extension.
      //
      // 日本語
      // 拡張機能のファイルは、インストール先ディレクトリ配下のパスではなく拡張機能名で示す。
      // そうすることで、読む人がその拡張機能を無効化・移行するといった行動に移せる。
      path: owner ?? formatContextFileDisplayPath(absolutePath, workingDir),
      tokens: estimateContextTextTokens(content),
      ...(openPath !== undefined ? { absolutePath: openPath } : {}),
    });
  }

  // If no structured markers found, treat as a single memory block
  // 構造化されたマーカーが見つからなければ、全体を 1 つのメモリブロックとして扱う
  if (results.length === 0 && memoryContent.trim().length > 0) {
    results.push({
      path: t('memory'),
      tokens: estimateContextTextTokens(memoryContent),
    });
  }

  return results;
}

/**
 * Inverse of core's `escapeXml`; `&amp;` is decoded last.
 *
 * 日本語
 * core の `escapeXml` の逆変換。`&amp;` は最後にデコードする。
 * 【補足】`&amp;` を最後にするのは、`&amp;lt;`（元の文字列 "&lt;"）を誤って `<` まで戻さないため。
 */
function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// 【補足】スキル一覧リマインダー内の 1 スキル分（<skill><name>名前</name>...</skill>）に一致する正規表現。
// グループ 1 がスキル名。g フラグ付きなので matchAll() で全件を列挙できる。
const SKILL_LISTING_ENTRY =
  /<skill>\n<name>\n([\s\S]*?)\n<\/name>[\s\S]*?<\/skill>/g;

interface SkillListingEntryCost {
  /** Name exactly as rendered in the listing (unescaped, original case). （一覧に描画されたとおりの名前。エスケープ解除済み、大文字小文字は元のまま。） */
  name: string;
  tokens: number;
}

interface SkillListingCost {
  /** The whole listing reminder as sent, wrapper included. （送信されたとおりの一覧リマインダー全体のトークン数。外側の囲みも含む。） */
  tokens: number;
  /** Per-entry cost, keyed by lower-cased skill name. （項目ごとのコスト。キーは小文字化したスキル名。） */
  byName: Map<string, SkillListingEntryCost>;
}

// Measured from the rendered text rather than re-derived from skill configs,
// so budget trimming and XML escaping are reflected exactly (#12033).
//
// 日本語
// スキル設定から再計算するのではなく描画済みテキストから測定する。こうすると、予算に合わせた
// 切り詰めや XML エスケープが正確に反映される（#12033）。
function measureSkillListing(text: string): SkillListingCost {
  const byName = new Map<string, SkillListingEntryCost>();
  for (const match of text.matchAll(SKILL_LISTING_ENTRY)) {
    const name = unescapeXml(match[1]!);
    byName.set(name.toLowerCase(), {
      name,
      tokens: estimateContextTextTokens(match[0]),
    });
  }
  return { tokens: estimateContextTextTokens(text), byName };
}

// 【補足】一覧のコストを into に加算する（同名の項目は from で上書き）。
function mergeSkillListing(
  into: SkillListingCost,
  from: SkillListingCost,
): void {
  into.tokens += from.tokens;
  for (const [name, entry] of from.byName) {
    into.byName.set(name, entry);
  }
}

/**
 * Skill-listing reminders that landed *after* the startup prelude. A skill
 * enabled mid-session is announced by a tail `<system-reminder>` carrying an
 * `<available_skills>` block (`buildChangedSkillsReminder`), which
 * `getStartupContextLength` never inspects. Those tokens are listing cost, not
 * conversation, so they are measured here and billed with the startup listing
 * under `skills` — otherwise the entry is billed to `messages` while its
 * detail row prints `0`.
 *
 * Only core's own listing reminders qualify (`isSkillListingReminder`); other
 * text that mentions `<available_skills>` stays in `messages`. A qualifying
 * reminder with no `<skill>` entry is left there too: only measured listings
 * are excluded from `messages`.
 *
 * The scheduler's path-activation block is deliberately not covered:
 * `coreToolScheduler` folds that envelope into `functionResponse.response.output`
 * via `convertToFunctionResponse`, so it never reaches this scan as `part.text`
 * and is billed with its tool result under `messages`. The activated skill
 * still has its own detail row, since `listSkills()` returns it whether or
 * not it is active; that row carries only what a text-part listing billed for
 * it, which is 0 for a skill that was path-gated at startup (#12540).
 *
 * 日本語
 * 起動時の前置き（startup prelude）より*後*に追加されたスキル一覧リマインダー。セッション途中で
 * 有効化されたスキルは、末尾の `<system-reminder>`（`<available_skills>` ブロックを含む。
 * `buildChangedSkillsReminder` が生成）で告知されるが、`getStartupContextLength` はそれを見ない。
 * そのトークンは会話ではなく一覧のコストなので、ここで測定し、起動時の一覧と一緒に `skills` に計上する。
 * そうしないと、項目は `messages` に計上される一方で、その詳細行には `0` と表示されてしまう。
 *
 * 対象は core 自身の一覧リマインダーだけ（`isSkillListingReminder`）。`<available_skills>` に
 * 言及するだけの他のテキストは `messages` に残る。対象のリマインダーでも `<skill>` 項目を
 * 1 つも含まないものは `messages` に残す。`messages` から除外するのは測定済みの一覧だけ。
 *
 * スケジューラーのパス起動（path-activation）ブロックは意図的に対象外。`coreToolScheduler` が
 * `convertToFunctionResponse` によってその囲みを `functionResponse.response.output` に畳み込むため、
 * `part.text` としてこの走査に現れることはなく、ツール結果と一緒に `messages` に計上される。
 * 起動されたスキル自体は、`listSkills()` が有効・無効にかかわらず返すので独自の詳細行を持つ。
 * その行にはテキスト part の一覧がそのスキルに計上した分だけが載り、起動時にパス条件で
 * 除外されていたスキルでは 0 になる（#12540）。
 */
function measureTailSkillListings(conversation: Content[]): {
  listing: SkillListingCost;
  /** The exact part texts whose cost the listing already carries. （一覧側が既にコストを計上した part のテキストそのもの。） */
  billedTexts: Set<string>;
} {
  const listing: SkillListingCost = { tokens: 0, byName: new Map() };
  const billedTexts = new Set<string>();
  for (const content of conversation) {
    for (const part of content.parts ?? []) {
      const text = part.text;
      if (typeof text !== 'string' || !isSkillListingReminder(text)) continue;
      const measured = measureSkillListing(text);
      if (measured.byName.size === 0) continue;
      mergeSkillListing(listing, measured);
      billedTexts.add(text);
    }
  }
  return { listing, billedTexts };
}

interface StartupPreludeCost {
  skillListing: SkillListingCost;
  /** Prelude text outside the skill listing (environment context, MCP server instructions, deferred-tools reminder). （スキル一覧以外の前置きテキスト。環境コンテキスト、MCP サーバーの指示、遅延ツールのリマインダーなど。） */
  startupContextTokens: number;
}

// 【補足】起動時の前置き（履歴の先頭にある環境情報などのメッセージ群）を、
// スキル一覧の部分とそれ以外（startupContextTokens）に分けて測定する。
function measureStartupPrelude(prelude: Content[]): StartupPreludeCost {
  const skillListing: SkillListingCost = { tokens: 0, byName: new Map() };
  let startupContextTokens = 0;
  for (const content of prelude) {
    for (const part of content.parts ?? []) {
      if (typeof part.text !== 'string') continue;
      if (isSkillListingReminder(part.text)) {
        mergeSkillListing(skillListing, measureSkillListing(part.text));
      } else {
        startupContextTokens += estimateContextTextTokens(part.text);
      }
    }
  }
  return { skillListing, startupContextTokens };
}

/**
 * Estimate of a tool response. Only the text-bearing envelope is serialized:
 * qwen-code attaches media to `functionResponse.parts` (an extension to the
 * `@google/genai` schema; see `coreToolScheduler.createFunctionResponsePart`),
 * and `JSON.stringify`ing the whole part would bill that raw base64 as ASCII
 * text, greatly inflating the conversation estimate. Nested
 * media is charged at the flat per-image budget core uses for the same carrier
 * (`estimatePartChars` in `compactionInputSlimming`).
 *
 * 日本語
 * ツール応答のトークン推定。テキストを持つ外枠だけをシリアライズする。qwen-code はメディアを
 * `functionResponse.parts` に添付する（`@google/genai` のスキーマに対する独自拡張。
 * `coreToolScheduler.createFunctionResponsePart` を参照）ため、part 全体を `JSON.stringify` すると
 * 生の base64 を ASCII テキストとして計上してしまい、会話の推定値が大きく膨らむ。入れ子のメディアは、
 * core が同じ運搬形式に使う画像 1 枚あたりの固定予算（`compactionInputSlimming` の
 * `estimatePartChars`）で計上する。
 */
function estimateFunctionResponseTokens(
  part: Part,
  imageTokenEstimate: number,
): number {
  const response = part.functionResponse!;
  let tokens = estimateContextTextTokens(
    JSON.stringify({
      id: response.id,
      name: response.name,
      response: response.response,
    }),
  );
  // Same carrier core's slimmer strips, read the same way.
  // core の縮小処理（slimmer）が取り除くのと同じ運搬部分を、同じ方法で読む。
  const nested = (response as { parts?: unknown }).parts;
  if (Array.isArray(nested)) {
    for (const inner of nested as Part[]) {
      if (inner.inlineData || inner.fileData) {
        tokens += imageTokenEstimate;
      } else if (typeof inner.text === 'string') {
        tokens += estimateContextTextTokens(inner.text);
      }
    }
  }
  return tokens;
}

/**
 * Consume one `skill` response carrying a body that `skills` already bills
 * (`loadedBodiesTokens`). Membership is by body, not by tool name: the Skill
 * tool also returns raw command output for a same-named non-skill command
 * without tracking it — "the result is raw command text, not a skill body"
 * (`tools/skill.ts`) — and tracking is cleared by `/restore`, by compression and
 * by a startup resume that declines to match (`clearLoadedSkillTracking`). Those
 * responses are ordinary conversation content, so a name-keyed skip dropped them
 * out of `messages` and into `unattributed`, which owns nothing. Core accepts the
 * same two shapes when it restores tracking (`restoreLoadedSkillsFromHistory`):
 * the body verbatim, or the body with a suffix appended after a newline.
 *
 * 日本語
 * `skills` が既に計上している本文（`loadedBodiesTokens`）を持つ `skill` 応答を 1 つ消費する。
 * 判定はツール名ではなく本文で行う。Skill ツールは、同名のスキル以外のコマンドに対しては
 * 生のコマンド出力を記録せずに返す（「結果は生のコマンドテキストであり、スキル本文ではない」
 * ― `tools/skill.ts`）。また記録は `/restore`、圧縮、一致しない起動時の再開
 * （`clearLoadedSkillTracking`）で消去される。それらの応答は通常の会話内容なので、名前で
 * 読み飛ばすと `messages` から外れて、何も所有しない `unattributed` に落ちてしまっていた。
 * core が記録を復元するとき（`restoreLoadedSkillsFromHistory`）も同じ 2 つの形を受け入れる:
 * 本文そのもの、または本文の後に改行を挟んで接尾辞が付いたもの。
 * 【補足】戻り値 true は「この応答は skills 側で計上済みなので会話側では数えない」の意味。
 * 一致した本文は集合から削除し、同じ本文を 2 回以上読み飛ばさない（2 回目以降は会話として計上）。
 */
function consumeBilledSkillBody(
  part: Part,
  billedSkillBodies: Set<string>,
): boolean {
  if (billedSkillBodies.size === 0) return false;
  const output = (
    part.functionResponse?.response as { output?: unknown } | undefined
  )?.output;
  if (typeof output !== 'string') return false;
  if (billedSkillBodies.delete(output)) return true;
  for (const body of billedSkillBodies) {
    if (output.startsWith(`${body}\n`)) {
      billedSkillBodies.delete(body);
      return true;
    }
  }
  return false;
}

interface ConversationBilling {
  imageTokenEstimate: number;
  /** `buildSkillLlmContent` bodies already billed under `skills`. （`skills` に計上済みの `buildSkillLlmContent` の本文。） */
  billedSkillBodies: ReadonlySet<string>;
  /** Tail `<available_skills>` reminder texts already billed under `skills`. （`skills` に計上済みの、末尾の `<available_skills>` リマインダーのテキスト。） */
  billedListingTexts: ReadonlySet<string>;
}

/**
 * Content estimate of the conversation after the startup prelude. A part whose
 * cost another category already owns is skipped here: tracked skill bodies and
 * tail skill-listing reminders are both billed under `skills`. Top-level media
 * is charged at the same flat per-image budget as the nested carrier: a pasted
 * screenshot is the ordinary shape, and leaving it uncounted would hide it from
 * `freeSpace` and `tierTokens`, which read this estimate.
 *
 * 日本語
 * 起動時の前置きより後の会話内容の推定。他のカテゴリが既にコストを所有している part はここでは
 * 読み飛ばす（記録済みのスキル本文と末尾のスキル一覧リマインダーは、どちらも `skills` に計上される）。
 * トップレベルのメディアも、入れ子の運搬形式と同じ画像 1 枚あたりの固定予算で計上する。
 * スクリーンショットの貼り付けはごく普通の形であり、数えないままだとこの推定値を読む
 * `freeSpace` と `tierTokens` から隠れてしまう。
 * 【補足】part の種類ごとの計上方法: テキスト → 文字列から推定、画像/ファイル → 固定値、
 * ツール呼び出し（functionCall）→ JSON 化して推定、ツール応答 → estimateFunctionResponseTokens()。
 */
function estimateConversationTokens(
  conversation: Content[],
  billing: ConversationBilling,
): number {
  let tokens = 0;
  // The historical body map bills each distinct body once under skills.
  // 過去の本文マップは、異なる本文ごとに 1 回だけ skills に計上する。
  // 【補足】元の集合を壊さないよう、ここでコピー（new Set）してから消費する。
  const remainingSkillBodies = new Set(billing.billedSkillBodies);
  for (const content of conversation) {
    for (const part of content.parts ?? []) {
      if (typeof part.text === 'string') {
        if (billing.billedListingTexts.has(part.text)) continue;
        tokens += estimateContextTextTokens(part.text);
      } else if (part.inlineData || part.fileData) {
        tokens += billing.imageTokenEstimate;
      } else if (part.functionCall) {
        tokens += estimateContextTextTokens(JSON.stringify(part.functionCall));
      } else if (part.functionResponse) {
        if (
          part.functionResponse.name === ToolNames.SKILL &&
          consumeBilledSkillBody(part, remainingSkillBodies)
        ) {
          continue;
        }
        tokens += estimateFunctionResponseTokens(
          part,
          billing.imageTokenEstimate,
        );
      }
    }
  }
  return tokens;
}

// 【補足】/context の集計本体。手順の概要:
//   1. 合計トークン: アクティブなチャットが API から受け取った直近のプロンプトトークン数を優先
//   2. 履歴を「起動時の前置き」と「それ以降の会話」に分割して測定
//   3. システムプロンプト、ツール宣言（組み込み / MCP）を JSON 化して測定
//   4. 指示ファイル（QWEN.md 等）と自動メモリを測定
//   5. スキル（ツール定義＋一覧＋読み込み済み本文）を測定し、スキルごとの詳細行を作る
//   6. 会話を測定（他カテゴリ計上済みの部分は除外）
//   7. 圧縮しきい値・空き容量・現在の段階を計算し、カテゴリ別内訳を返す
// showDetails が false なら詳細行（ツール別・ファイル別・スキル別）は空配列にする。
// `import('@qwen-code/qwen-code-core').Config` は型だけをインラインで参照する書き方（import type と同等）。
export async function collectContextData(
  config: import('@qwen-code/qwen-code-core').Config,
  showDetails: boolean,
): Promise<HistoryItemContextUsage> {
  const modelName = config.getModel() || 'unknown';
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  const contextWindowSize =
    contentGeneratorConfig.contextWindowSize ?? DEFAULT_TOKEN_LIMIT;

  // Prefer the per-session chat's API-reported count. `uiTelemetryService` is
  // a process-global singleton shared by every session in a `serve` daemon, so
  // reading it here reports whichever session most recently completed a turn
  // (#5763). The active chat carries the correct per-session value; fall back
  // to the global singleton only when no chat exists yet (first /context,
  // --continue resume before any send).
  //
  // 日本語
  // セッションごとのチャットが API から報告されたトークン数を優先する。`uiTelemetryService` は
  // プロセス全体で共有されるシングルトンで、`serve` デーモンではすべてのセッションが共有するため、
  // ここで読むと直近にターンを完了した別のセッションの値が報告されてしまう（#5763）。
  // アクティブなチャットは正しいセッション単位の値を持つ。チャットがまだ存在しない場合
  // （最初の /context や、送信前の --continue による再開）に限り、グローバルなシングルトンに頼る。
  const llmClient = config.getLlmClient?.();
  const activeChat = llmClient?.isInitialized?.()
    ? llmClient.getChat()
    : undefined;
  const apiTotalTokens = activeChat
    ? activeChat.getLastPromptTokenCount()
    : uiTelemetryService.getLastPromptTokenCount();
  // Same per-session preference as the total (#5763 / #12047): the global
  // singleton reports whichever session last completed a turn in a `serve`
  // daemon. Fall back only when no chat exists yet.
  //
  // 日本語
  // 合計と同じく、セッション単位の値を優先する（#5763 / #12047）。`serve` デーモンでは、グローバルな
  // シングルトンは直近にターンを完了したセッションの値を報告するため。チャットがまだ無い場合だけ頼る。
  // 【補足】cachedTokens はプロンプトキャッシュにヒットした先頭部分のトークン数。
  const apiCachedTokens =
    activeChat?.getLastCachedContentTokenCount?.() ??
    uiTelemetryService.getLastCachedContentTokenCount();

  // The startup prelude and the conversation after it are billed request
  // content, so both are measured from the history the chat will send.
  // `getHistory()` is `structuredClone(this.history)` — a full deep copy of
  // every base64 payload for a caller that only reads. Prefer the shallow
  // reader (core's own pattern, `client.ts`), falling back for chat objects
  // that don't implement it. Never pass `curated: true`: curation merges the
  // prelude into the first user prompt, which would defeat
  // `getStartupContextLength` and bill the whole prelude to `messages`.
  //
  // 日本語
  // 起動時の前置きとその後の会話はどちらもリクエストとして課金される内容なので、チャットが送信する
  // 履歴から両方を測定する。`getHistory()` は `structuredClone(this.history)`、つまり読むだけの
  // 呼び出し元のためにすべての base64 データまで深くコピーする。浅い読み取り（core 自身のやり方、
  // `client.ts`）を優先し、それを実装していないチャットオブジェクトの場合だけ代替する。
  // `curated: true` は決して渡さないこと。整理（curation）は前置きを最初のユーザープロンプトに
  // 統合してしまい、`getStartupContextLength` が機能せず、前置き全体が `messages` に計上されてしまう。
  const history =
    activeChat?.getHistoryShallow?.() ?? activeChat?.getHistory?.() ?? [];
  // Determine the boundary before filtering; catalog-only entries can disappear.
  // 境界はフィルタリングの前に決める。カタログだけの項目は消えることがあるため。
  // 【補足】withoutAutoMemorySnapshots() は自動メモリのスナップショット part を除外する
  // （それらは下で「自動メモリ」カテゴリとして別に計上する）。
  const preludeLength = getStartupContextLength(history);
  const prelude = measureStartupPrelude(
    withoutAutoMemorySnapshots(history.slice(0, preludeLength)),
  );
  const conversationHistory = withoutAutoMemorySnapshots(
    history.slice(preludeLength),
  );
  // Skill-listing reminders appended after the prelude are listing cost, not
  // conversation, and are billed with the startup listing under `skills`.
  //
  // 日本語
  // 前置きの後に追加されたスキル一覧リマインダーは会話ではなく一覧のコストであり、
  // 起動時の一覧と一緒に `skills` に計上する。
  const tailSkillListings = measureTailSkillListings(conversationHistory);
  // Measured below, once the set of skill bodies `skills` actually bills is
  // known: a `skill` response is skipped here only when that set owns its body.
  //
  // 日本語
  // `skills` が実際に計上するスキル本文の集合が分かった後で、下で測定する。
  // `skill` 応答をここで読み飛ばすのは、その集合が本文を所有している場合だけ。
  let conversationTokens = 0;

  const systemPromptText = getMainSessionBaseSystemPrompt(config);
  const systemPromptTokens = estimateContextTextTokens(systemPromptText);

  const toolRegistry = config.getToolRegistry();
  const allTools = toolRegistry ? toolRegistry.getAllTools() : [];
  // Match client.ts's declaration source: registered tools can be hidden, and
  // code mode can generate schemas that differ from the registered originals.
  //
  // 日本語
  // client.ts の宣言の取得元に合わせる。登録済みツールは非表示にされることがあり、
  // コードモードでは登録された元のものと異なるスキーマが生成されることがある。
  // 【補足】ツール宣言（名前・説明・パラメーターの JSON Schema）は毎リクエスト送られるため、
  // JSON 文字列化した長さからトークンを推定する。Skill ツールの定義は skills カテゴリ側で計上する。
  const toolDeclarations = toolRegistry
    ? toolRegistry.getFunctionDeclarations()
    : [];
  const toolsJsonStr = JSON.stringify(toolDeclarations);
  const allToolsTokens = estimateContextTextTokens(toolsJsonStr);

  const builtinTools: ContextToolDetail[] = [];
  const mcpTools: ContextToolDetail[] = [];
  for (const declaration of toolDeclarations) {
    const tool = allTools.find((tool) => tool.name === declaration.name);
    const toolJsonStr = JSON.stringify(declaration);
    const tokens = estimateContextTextTokens(toolJsonStr);
    if (tool instanceof DiscoveredMCPTool) {
      mcpTools.push({
        name: `${tool.serverName}__${tool.serverToolName || tool.name}`,
        tokens,
      });
    } else if (declaration.name !== ToolNames.SKILL) {
      builtinTools.push({
        name: declaration.name!,
        tokens,
      });
    }
  }

  // 【補足】指示ファイル（QWEN.md / AGENTS.md 等、階層的に読み込まれたもの）のトークン。
  const memoryContent = config.getUserMemory();
  const instructionFiles = parseMemoryFiles(
    memoryContent,
    config.getWorkingDir(),
    extensionContextFileOwners(config, config.getWorkingDir()),
    config.storage.getProjectRoot(),
  );
  const memoryFiles: ContextMemoryDetail[] = [];
  const instructionFilesTokens = instructionFiles.reduce(
    (sum, f) => sum + f.tokens,
    0,
  );
  const catalog = config.getAutoMemoryContext?.() ?? '';
  // Older snapshots remain in the request too; suppression hides all of them.
  // 古いスナップショットもリクエストに残っている。抑制（上の withoutAutoMemorySnapshots）はそれらすべてを隠す。
  // 【補足】そこで自動メモリのカテゴリでは、履歴中の全スナップショット＋次に送られる予定のスナップショット＋
  // 自動メモリ用プロンプトを合計して計上する。
  const snapshots = catalog
    ? history.flatMap((content) =>
        (content.parts ?? []).filter(
          (part) => part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true,
        ),
      )
    : [];
  const pendingSnapshot = getAutoMemorySnapshot(history, catalog);
  if (pendingSnapshot) snapshots.push(pendingSnapshot);
  const autoMemoryTokens =
    estimateContextTextTokens(config.getAutoMemoryPrompt()) +
    snapshots.reduce(
      (sum, part) => sum + estimateContextTextTokens(part.text ?? ''),
      0,
    );
  if (autoMemoryTokens > 0) {
    memoryFiles.push({
      path: t('auto memory'),
      tokens: autoMemoryTokens,
    });
  }
  const memoryFilesTokens = memoryFiles.reduce((sum, f) => sum + f.tokens, 0);

  // 【補足】スキル関連のコストは 3 つから成る: Skill ツールの定義、スキル一覧（リマインダー）、
  // 読み込み済みのスキル本文（loadedBodiesTokens）。本文は Skill ツールが記録している
  // 「本文 → スキル名」のマップ（getLoadedSkillContentNames）から求める。
  const skillTool = allTools.find((tool) => tool.name === ToolNames.SKILL);
  const skillDeclaration = toolDeclarations.find(
    (declaration) => declaration.name === ToolNames.SKILL,
  );
  const skillToolDefinitionTokens = skillDeclaration
    ? estimateContextTextTokens(JSON.stringify(skillDeclaration))
    : 0;

  const loadedContentNames: ReadonlyMap<string, string> =
    skillTool && 'getLoadedSkillContentNames' in skillTool
      ? (
          skillTool as {
            getLoadedSkillContentNames(): ReadonlyMap<string, string>;
          }
        ).getLoadedSkillContentNames()
      : new Map();
  const bodyTokensByName = new Map<string, number>();
  for (const [content, name] of loadedContentNames) {
    bodyTokensByName.set(
      name,
      (bodyTokensByName.get(name) ?? 0) + estimateContextTextTokens(content),
    );
  }
  const loadedBodiesTokens = [...bodyTokensByName.values()].reduce(
    (sum, tokens) => sum + tokens,
    0,
  );

  const skillManager = config.getSkillManager();
  const skillConfigs = skillManager ? await skillManager.listSkills() : [];
  const enabledSkillNames = new Set(
    skillConfigs
      .filter((skill) => config.isSkillEnabled(skill))
      .map((skill) => skill.name.toLowerCase()),
  );
  // Before a chat exists there is no prelude to read; measure the listing the
  // session would send so the pre-conversation estimate still includes it.
  //
  // 日本語
  // チャットが存在する前は読むべき前置きが無い。そこでセッションが送るはずの一覧を測定し、
  // 会話前の推定値にも一覧が含まれるようにする。
  let skillListing = prelude.skillListing;
  if (!activeChat) {
    const reminder = await buildAvailableSkillsReminder(config);
    if (reminder) {
      skillListing = measureSkillListing(reminder.reminder);
    }
  }
  mergeSkillListing(skillListing, tailSkillListings.listing);

  const billedSkillBodies = new Set(loadedContentNames.keys());
  const skills: ContextSkillDetail[] = skillConfigs.map((skill) => {
    const listingTokens =
      skillListing.byName.get(skill.name.toLowerCase())?.tokens ?? 0;
    const bodyTokens = bodyTokensByName.get(skill.name);
    const isLoaded = bodyTokens !== undefined;
    return {
      name: skill.name,
      tokens: listingTokens,
      loaded: isLoaded,
      bodyTokens,
    };
  });

  // 【補足】発見済みのスキル一覧に無いが本文が読み込まれているもの（後で無効化・削除されたスキル等）にも行を作る。
  const discoveredNames = new Set(skillConfigs.map((skill) => skill.name));
  for (const [name, bodyTokens] of bodyTokensByName) {
    if (!discoveredNames.has(name)) {
      skills.push({
        name,
        tokens: skillListing.byName.get(name.toLowerCase())?.tokens ?? 0,
        loaded: true,
        bodyTokens,
      });
    }
  }

  // The listing also carries model-invocable commands — a user's own
  // `.qwen/commands/*.toml`, extension saved workflows with `whenToUse` — which
  // `listSkills()` never returns, while their tokens are inside the measured
  // listing that `skillsTokens` bills. Give each one a row so the rows and the
  // category cover the same set. Rows never feed `skillsTokens`: Built-in tools
  // subtracts the Skill tool definition *because* `skills` carries it.
  //
  // 日本語
  // 一覧には、モデルが呼び出せるコマンド（ユーザー自身の `.qwen/commands/*.toml` や、
  // `whenToUse` を持つ拡張機能の保存済みワークフロー）も含まれる。`listSkills()` はそれらを返さないが、
  // そのトークンは `skillsTokens` が計上する測定済みの一覧の中にある。それぞれに行を与え、
  // 詳細行とカテゴリが同じ集合を対象とするようにする。行は決して `skillsTokens` に加算しない。
  // 組み込みツールの値から Skill ツールの定義を差し引いているのは、`skills` がそれを持つ*からこそ*である。
  const rowedNames = new Set(skills.map((s) => s.name.toLowerCase()));
  for (const [key, entry] of skillListing.byName) {
    // Rendered into the listing, so model-invocable by definition. That holds
    // for a skill disabled after the listing went out as well: its entry is
    // still billed under `skills`, so its row must not be filtered away.
    //
    // 日本語
    // 一覧に描画されているのだから、定義上モデルから呼び出せる。一覧の送信後に無効化されたスキルでも
    // それは同じで、その項目はまだ `skills` に計上されているため、行をフィルターで消してはならない。
    enabledSkillNames.add(key);
    if (rowedNames.has(key)) continue;
    rowedNames.add(key);
    skills.push({ name: entry.name, tokens: entry.tokens, loaded: false });
  }

  conversationTokens = estimateConversationTokens(conversationHistory, {
    imageTokenEstimate: resolveSlimmingConfig(config.getChatCompression?.())
      .imageTokenEstimate,
    billedSkillBodies,
    billedListingTexts: tailSkillListings.billedTexts,
  });

  const skillsTokens =
    skillToolDefinitionTokens + skillListing.tokens + loadedBodiesTokens;
  const startupContextTokens = prelude.startupContextTokens;

  // 【補足】ウィンドウサイズと自動圧縮しきい値の設定から、warn / auto / hard の各しきい値を計算する
  // （packages/core/src/services/chatCompressionService.ts の computeThresholds()）。
  const thresholds = computeThresholds(
    contextWindowSize,
    config.getAutoCompactThreshold(),
  );
  // Keep the `(window - auto)` buffer for the legacy three-segment progress
  // bar in ContextUsage.tsx — it visualizes the headroom between the auto
  // threshold and the window edge, which is exactly `contextWindowSize -
  // thresholds.auto`. New consumers should read `breakdown.thresholds`
  // directly.
  //
  // 日本語
  // ContextUsage.tsx の旧来の 3 区分プログレスバーのために `(window - auto)` のバッファーを残す。
  // これは自動しきい値とウィンドウ端の間の余白を可視化するもので、まさに
  // `contextWindowSize - thresholds.auto` に等しい。新しい利用側は `breakdown.thresholds` を直接読むこと。
  const autocompactBuffer = Math.max(
    0,
    Math.round(contextWindowSize - thresholds.auto),
  );

  const rawOverhead =
    systemPromptTokens +
    allToolsTokens +
    instructionFilesTokens +
    memoryFilesTokens +
    skillListing.tokens +
    loadedBodiesTokens +
    startupContextTokens;
  // Everything the session already holds, measured locally: the request
  // overhead plus the conversation after the startup prelude.
  //
  // 日本語
  // セッションが既に保持しているすべてをローカルで測定したもの。リクエストのオーバーヘッドに、
  // 起動時の前置き以降の会話を加えたもの。
  const rawContent = rawOverhead + conversationTokens;

  const hasTokenCount = apiTotalTokens > 0;
  const isEstimated =
    !hasTokenCount || activeChat?.isLastPromptTokenCountEstimated() === true;

  const mcpToolsTotalTokens = mcpTools.reduce(
    (sum, tool) => sum + tool.tokens,
    0,
  );

  const totalTokens = hasTokenCount ? apiTotalTokens : 0;

  // Keep the tool-category allocation bounded by the declared tool-list estimate.
  // ツール関連カテゴリへの割り当て合計が、宣言済みツール一覧全体の推定値を超えないように抑える。
  // 【補足】個別に JSON 化した合計は、全体を一度に JSON 化した値（allToolsTokens）とずれることがある。
  // 超過分（clampDeficit）はまず MCP ツールから差し引き、それでも余ればスキルから差し引く。
  const clampDeficit = Math.max(
    0,
    skillToolDefinitionTokens + mcpToolsTotalTokens - allToolsTokens,
  );
  const clampedMcpTools = Math.max(0, mcpToolsTotalTokens - clampDeficit);
  const clampedSkills =
    skillsTokens - Math.max(0, clampDeficit - mcpToolsTotalTokens);
  const clampedBuiltinTools = Math.max(
    0,
    allToolsTokens - skillToolDefinitionTokens - clampedMcpTools,
  );
  // The MCP detail rows sit under the mcp row, so they carry its deficit too.
  // MCP の詳細行は mcp 行の下にぶら下がるので、その不足分も比例配分で負担させる。
  const mcpDetailShare =
    mcpToolsTotalTokens > 0 ? clampedMcpTools / mcpToolsTotalTokens : 1;
  const detailMcpTools =
    mcpDetailShare < 1
      ? mcpTools.map((item) => ({
          ...item,
          tokens: Math.round(item.tokens * mcpDetailShare),
        }))
      : mcpTools;

  // Tier classification: prefer the API-reported total when available.
  // When no API call has happened yet (first /context, --continue resume,
  // sub-agent inheritance, or a `/model` switch that zeroes the count while
  // leaving the history intact), classify against everything the session
  // already holds — overhead plus conversation — so neither a system-prompt-
  // heavy nor a history-heavy session silently shows "safe" on the render right
  // before the cheap gate compacts. (R2.2)
  //
  // SCOPE GAP (R5.1): `estimateConversationTokens` is still not the cheap
  // gate's estimator — this file measures with the CJK-aware
  // `estimateContextTextTokens` and skips the parts another category already
  // owns (tracked skill bodies, skill listings), while
  // chatCompressionService uses `estimatePromptTokens(history, ...)` over the
  // real history. The tier can therefore land on the far side of a threshold
  // from the runtime's own answer, for a single render, until a send replaces
  // the estimate with a provider count.
  //
  // TODO: use estimatePromptTokens(history, undefined, 0, 0,
  // imageTokenEstimate) here for same-source-of-truth as the cheap gate.
  //
  // 日本語
  // 段階の分類: API が報告した合計があればそれを優先する。まだ API 呼び出しが行われていない場合
  // （最初の /context、--continue による再開、サブエージェントへの引き継ぎ、または履歴は残したまま
  // カウントを 0 にする `/model` の切り替え）は、セッションが既に保持しているすべて（オーバーヘッド＋会話）で
  // 分類する。こうすることで、システムプロンプトが重いセッションでも履歴が重いセッションでも、
  // 軽量ゲート（cheap gate）が圧縮する直前の描画で黙って「safe」と表示されることがない。（R2.2）
  //
  // 範囲の欠落（R5.1）: `estimateConversationTokens` はまだ軽量ゲートの推定器と同じではない。
  // このファイルは CJK（日中韓の文字）を考慮した `estimateContextTextTokens` で測定し、他カテゴリが
  // 所有する part（記録済みのスキル本文、スキル一覧）を読み飛ばす。一方 chatCompressionService は
  // 実際の履歴に対して `estimatePromptTokens(history, ...)` を使う。そのため、送信によって推定値が
  // プロバイダーの値に置き換わるまでの 1 回の描画では、段階が実行時の判定としきい値の反対側に
  // 出ることがありうる。
  //
  // TODO: 軽量ゲートと同じ唯一の情報源を使うため、ここで estimatePromptTokens(history, undefined, 0, 0,
  // imageTokenEstimate) を使う。
  const tierTokens = hasTokenCount ? apiTotalTokens : rawContent;
  const freeSpace = Math.max(
    0,
    contextWindowSize - tierTokens - autocompactBuffer,
  );

  // 【補足】カテゴリ別内訳。対話モードでは ContextUsage.tsx がこれを描画し、
  // 非対話モードでは formatContextUsageText() がテキスト化する。
  const breakdown: ContextCategoryBreakdown = {
    systemPrompt: systemPromptTokens,
    builtinTools: clampedBuiltinTools,
    mcpTools: clampedMcpTools,
    instructionFiles: instructionFilesTokens,
    memoryFiles: memoryFilesTokens,
    skills: clampedSkills,
    startupContext: startupContextTokens,
    messages: conversationTokens,
    cachedTokens: hasTokenCount ? apiCachedTokens : 0,
    freeSpace,
    autocompactBuffer,
    thresholds,
    currentTier: currentTier(tierTokens, thresholds),
  };

  return {
    type: MessageType.CONTEXT_USAGE,
    modelName,
    totalTokens,
    contextWindowSize,
    breakdown,
    builtinTools: showDetails ? builtinTools : [],
    mcpTools: showDetails ? detailMcpTools : [],
    instructionFiles: showDetails ? instructionFiles : [],
    memoryFiles: showDetails ? memoryFiles : [],
    skills: showDetails
      ? skills.filter(
          (skill) =>
            skill.loaded || enabledSkillNames.has(skill.name.toLowerCase()),
        )
      : [],
    isEstimated,
    showDetails,
  };
}

/**
 * Format token count for display (e.g. 1234 -> "1.2k", 123456 -> "123.5k")
 *
 * 日本語
 * 表示用にトークン数を整形する（例: 1234 → "1.2k"、123456 → "123.5k"）。
 */
function fmtTokens(tokens: number): string {
  // 999,950 rounds to 1000.0k, so it belongs in the next unit.
  // 999,950 は丸めると 1000.0k になってしまうので、次の単位（m）で表す。
  if (tokens >= 999_950) {
    return `${(tokens / 1_000_000).toFixed(1)}m`;
  }
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return `${tokens}`;
}

/**
 * Format a category row as text: "  label .............. 1.2k tokens (3.4%)"
 *
 * 日本語
 * カテゴリの 1 行をテキストに整形する（ラベル、空白での桁揃え、トークン数、ウィンドウに対する割合）。
 * 【注意: 実装との差異】コメントの例はドットで埋めているが、実装では空白で埋めて全体を 56 桁に揃えている。
 */
function fmtCategoryRow(
  label: string,
  tokens: number,
  contextWindowSize: number,
  indent = '  ',
): string {
  const percentage =
    contextWindowSize > 0
      ? ((tokens / contextWindowSize) * 100).toFixed(1)
      : '0.0';
  const right = `${fmtTokens(tokens)} tokens (${percentage}%)`;
  const leftPart = `${indent}${label}`;
  const totalWidth = 56;
  const dots = Math.max(1, totalWidth - leftPart.length - right.length);
  return `${leftPart}${' '.repeat(dots)}${right}`;
}

/** Locale-grouped integer (e.g. 147000 -> "147,000"). （桁区切り付きの整数。例: 147000 → "147,000"） */
function formatNum(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/**
 * Convert a HistoryItemContextUsage to a human-readable text string,
 * mirroring the layout of the interactive ContextUsage component.
 *
 * 日本語
 * HistoryItemContextUsage を人が読めるテキスト（Markdown）に変換する。
 * 対話モードの ContextUsage コンポーネントのレイアウトに合わせている。
 * 【補足】API の実測値が無い場合は「推定値である」旨の見出しを出し、しきい値の表は省略する。
 * 呼び出し元: 本ファイルの contextCommand（非対話モード）、acp-integration/acpAgent.ts。
 */
export function formatContextUsageText(data: HistoryItemContextUsage): string {
  const {
    modelName,
    totalTokens,
    contextWindowSize,
    breakdown,
    builtinTools,
    mcpTools,
    instructionFiles = [],
    memoryFiles,
    skills,
    isEstimated,
    showDetails,
  } = data;
  const hasTokenCount = totalTokens > 0;
  const memoryLabel =
    breakdown.instructionFiles === undefined ? 'Memory files' : 'Auto memory';

  const lines: string[] = [];
  lines.push('## Context Usage');
  lines.push('');

  if (!hasTokenCount) {
    // After /model, /restore or a resume the history is intact while the
    // provider total is 0; the rows then include the conversation, so the
    // captions must not call them pre-conversation overhead (#12235).
    //
    // 日本語
    // /model、/restore、再開（resume）の後は、履歴は残っているのにプロバイダーの合計は 0 になる。
    // そのとき各行には会話も含まれるので、見出しで「会話前のオーバーヘッド」と呼んではならない（#12235）。
    const includesConversation = breakdown.messages > 0;
    lines.push(
      includesConversation
        ? '*No provider usage yet. These are local estimates, including the conversation.*'
        : '*No API response yet. Send a message to see actual usage.*',
    );
    lines.push('');
    lines.push(
      includesConversation
        ? '**Estimated usage, including the conversation**'
        : '**Estimated pre-conversation overhead**',
    );
    lines.push(
      `Model: ${modelName}  Context window: ${fmtTokens(contextWindowSize)} tokens`,
    );
    lines.push('');
  } else {
    lines.push(
      `Model: ${modelName}  Context window: ${fmtTokens(contextWindowSize)} tokens`,
    );
    lines.push('');
    if (isEstimated) {
      lines.push(
        '*Token usage is estimated until provider usage is received.*',
      );
      lines.push('');
    }
    lines.push(fmtCategoryRow('Used', totalTokens, contextWindowSize));
    if ((breakdown.cachedTokens ?? 0) > 0) {
      lines.push(
        fmtCategoryRow(
          'Cached prefix',
          breakdown.cachedTokens!,
          contextWindowSize,
          '  └ ',
        ),
      );
    }
    lines.push(fmtCategoryRow('Free', breakdown.freeSpace, contextWindowSize));
    lines.push('');
    lines.push('**Compaction thresholds**');
    lines.push(
      `  Effective window:   ${formatNum(breakdown.thresholds.effectiveWindow)}  (window − ${formatNum(contextWindowSize - breakdown.thresholds.effectiveWindow)} reserve)`,
    );
    lines.push(`  Warn threshold:     ${formatNum(breakdown.thresholds.warn)}`);
    lines.push(`  Auto threshold:     ${formatNum(breakdown.thresholds.auto)}`);
    lines.push(`  Hard threshold:     ${formatNum(breakdown.thresholds.hard)}`);
    lines.push(`  Current tier:       ${breakdown.currentTier}`);
    lines.push('');
    lines.push('**Usage by category**');
  }

  lines.push(
    fmtCategoryRow('System prompt', breakdown.systemPrompt, contextWindowSize),
  );
  lines.push(
    fmtCategoryRow('Built-in tools', breakdown.builtinTools, contextWindowSize),
  );
  if (breakdown.mcpTools > 0) {
    lines.push(
      fmtCategoryRow('MCP tools', breakdown.mcpTools, contextWindowSize),
    );
  }
  if (breakdown.instructionFiles !== undefined) {
    lines.push(
      fmtCategoryRow(
        'Instruction files',
        breakdown.instructionFiles,
        contextWindowSize,
      ),
    );
  }
  lines.push(
    fmtCategoryRow(memoryLabel, breakdown.memoryFiles, contextWindowSize),
  );
  lines.push(fmtCategoryRow('Skills', breakdown.skills, contextWindowSize));
  if ((breakdown.startupContext ?? 0) > 0) {
    lines.push(
      fmtCategoryRow(
        'Startup context',
        breakdown.startupContext!,
        contextWindowSize,
      ),
    );
  }
  if (hasTokenCount || breakdown.messages > 0) {
    lines.push(
      fmtCategoryRow('Messages', breakdown.messages, contextWindowSize),
    );
  }

  if (showDetails) {
    const sortedBuiltin = [...builtinTools].sort((a, b) => b.tokens - a.tokens);
    const sortedMcp = [...mcpTools].sort((a, b) => b.tokens - a.tokens);
    const sortedMemory = [...memoryFiles].sort((a, b) => b.tokens - a.tokens);
    // 【補足】スキルは「読み込み済みを先に」、次に「一覧＋本文の合計が大きい順」に並べる。
    // `!a.loaded !== !b.loaded` は undefined を false に揃えてから比較するための二重否定の書き方。
    const sortedSkills = [...skills].sort((a, b) => {
      if (!a.loaded !== !b.loaded) return a.loaded ? -1 : 1;
      return b.tokens + (b.bodyTokens ?? 0) - (a.tokens + (a.bodyTokens ?? 0));
    });

    if (sortedBuiltin.length > 0) {
      lines.push('');
      lines.push('**Built-in tools**');
      for (const tool of sortedBuiltin) {
        lines.push(
          fmtCategoryRow(tool.name, tool.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (sortedMcp.length > 0) {
      lines.push('');
      lines.push('**MCP tools**');
      for (const tool of sortedMcp) {
        lines.push(
          fmtCategoryRow(tool.name, tool.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (instructionFiles.length > 0) {
      lines.push('', '**Instruction files**');
      for (const file of [...instructionFiles].sort(
        (a, b) => b.tokens - a.tokens,
      )) {
        lines.push(
          fmtCategoryRow(file.path, file.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (sortedMemory.length > 0) {
      lines.push('');
      lines.push('**' + memoryLabel + '**');
      for (const file of sortedMemory) {
        lines.push(
          fmtCategoryRow(file.path, file.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (sortedSkills.length > 0) {
      lines.push('');
      lines.push('**Skills**');
      for (const skill of sortedSkills) {
        lines.push(
          fmtCategoryRow(skill.name, skill.tokens, contextWindowSize, '  └ '),
        );
        if (skill.loaded && skill.bodyTokens && skill.bodyTokens > 0) {
          lines.push(
            fmtCategoryRow(
              'body loaded',
              skill.bodyTokens,
              contextWindowSize,
              '    └ ',
            ),
          );
        }
      }
    }
  } else {
    lines.push('');
    lines.push('*Run /context detail for per-item breakdown.*');
  }

  return lines.join('\n');
}

export const contextCommand: SlashCommand = {
  name: 'context',
  get description() {
    return t(
      'Show context window usage breakdown. Use "/context detail" for per-item breakdown.',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context: CommandContext, args?: string) => {
    // 【補足】`/context detail` または `/context -d` で詳細表示。
    // 対話モードでは履歴項目として追加（ContextUsage.tsx が描画）、それ以外はテキストを返す。
    const normalizedArgs = args?.trim().toLowerCase();
    const showDetails = normalizedArgs === 'detail' || normalizedArgs === '-d';
    const executionMode = context.executionMode ?? 'interactive';
    const { config } = context.services;
    if (!config) {
      if (executionMode === 'interactive') {
        context.ui.addItem(
          {
            type: MessageType.ERROR,
            text: t('Config not loaded.'),
          },
          Date.now(),
        );
        return;
      }
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const contextUsageItem = await collectContextData(config, showDetails);

    if (executionMode === 'interactive') {
      context.ui.addItem(contextUsageItem, Date.now());
      return;
    }
    return {
      type: 'message',
      messageType: 'info',
      content: formatContextUsageText(contextUsageItem),
    };
  },
  subCommands: [
    {
      name: 'detail',
      get description() {
        return t('Show per-item context usage breakdown.');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: async (context: CommandContext) => {
        // Delegate to main action with 'detail' arg to show detailed view
        // 引数 'detail' を付けてメインの action に委譲し、詳細表示を出す
        // 【注意: 実装との差異】メインの action の戻り値を await するだけで return していない。
        // 対話モードでは action 内で addItem() するので表示されるが、非対話/ACP モードでは
        // 戻り値のメッセージが捨てられ、詳細が表示されない可能性がある【推測】。
        await contextCommand.action!(context, 'detail');
      },
    },
  ],
};
