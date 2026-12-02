/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: Omni の「受動的（passive）メディアメモリー想起」を実装する。
// メインの LLM リクエストを送る直前に、リクエストが明示的に参照しているメディア（画像・音声等の
// セッション内リソースハンドル）について、メモリーに保存済みの候補一覧（マニフェスト）を作り、
// 小さな選別用モデル（selector）に sideQuery（本題とは別の補助 LLM 呼び出し）で関連エントリを選ばせ、
// 選ばれたものだけを recall サービスで実体化して system-reminder として注入する。
// 主な呼び出し元: packages/core/src/core/client.ts（sendMessageStream 系の処理内、
// config.isOmniEnabled() のときに動的 import で runOmniMemorySideQuery / formatOmniMemorySideQueryReminder を使う）。
// 関連: ./memory-recall.ts（recall サービス生成）、./disclosure.ts（リソース注釈の解析）、
// ../utils/sideQuery.ts（補助 LLM 呼び出しとスキーマ検証・リトライ）、../services/media-memory/。
// 設計方針: どんな失敗でも「空の想起 + 理由の記録」に縮退し、メインリクエストは必ず続行する。

import type { Content, Part, PartUnion } from '@google/genai';
import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { runSideQuery } from '../utils/sideQuery.js';
import {
  MediaMemoryRecallRejection,
  type MediaMemoryCandidateSummary,
  type MediaMemoryRecallResult,
} from '../services/media-memory/index.js';
import {
  parseResourceHandleText,
  parseResourcePathText,
} from './disclosure.js';
import { createMediaMemoryRecallService } from './memory-recall.js';

const debugLogger = createDebugLogger('omni:memory');

/**
 * Passive sideQuery recall (memory design M §9.3, D10 sideQuery mode):
 * before the main model request is sent, a bounded selector model reads a
 * candidate manifest of what memory knows about the media the CURRENT
 * request explicitly references, picks the relevant entryIds, and the
 * harness materializes exactly those through the unified recall protocol.
 *
 * Constitutional bounds, enforced here and in the recall service:
 * - only resources the request explicitly carries (parsed from the
 *   resource annotations — the 【媒体资源】 handle form or the 【媒体路径】
 *   path form) are consulted — never a project-wide scan;
 * - the selector sees summaries (no raw media, full text, paths, or
 *   secrets — resource-annotation lines, which for a local file carry the
 *   absolute path, are stripped from the selector's request text) and may
 *   ONLY return manifest entryIds — an unknown id,
 *   cross-root id, or over-budget selection rejects the WHOLE selection;
 * - any failure (timeout, selector error, rejection) degrades to an empty
 *   recall with a recorded reason; the main request always proceeds.
 */
/**
 * 日本語
 * 受動的な sideQuery 想起（メモリー設計 M の §9.3、D10 の sideQuery モード）:
 * メインモデルへのリクエストを送る前に、上限付きの選別用モデル（selector）が、
 * 現在のリクエストが明示的に参照しているメディアについてメモリーが知っている内容の
 * 候補マニフェストを読み、関連する entryId を選ぶ。ハーネスは統一された想起プロトコルを通じて
 * ちょうどそれらだけを実体化（materialize）する。
 *
 * ここと recall サービスで強制される基本的な制約:
 * - 参照するのはリクエストが明示的に持っているリソースだけ（リソース注釈 —
 *   【媒体资源】のハンドル形式、または【媒体路径】のパス形式 — から解析したもの）。
 *   プロジェクト全体の走査は決して行わない。
 * - selector が見るのは要約のみ（生メディア、全文、パス、秘密情報は見せない —
 *   ローカルファイルの場合に絶対パスを含むリソース注釈行は、selector に渡すリクエスト文から
 *   取り除く）。selector はマニフェストの entryId だけを返してよい。未知の id、
 *   別ルートの id、予算超過の選択があれば、選択「全体」を拒否する。
 * - どんな失敗（タイムアウト、selector のエラー、拒否）も、理由を記録した空の想起に縮退する。
 *   メインリクエストは常に続行される。
 */

/** Outcome of one passive recall attempt (the selector ran or was
 * legitimately skipped after handles were found). */
/** 【補足】日本語訳: 受動的想起 1 回分の結果（selector が実行された、または
 * ハンドルが見つかった後で正当にスキップされた場合）。 */
export interface OmniMemorySideQueryOutcome {
  /** Materialized recall to inject, or null when there is nothing. */
  /** 注入する実体化済みの想起結果。何もなければ null。 */
  result: MediaMemoryRecallResult | null;
  /** Recorded reason when `result` is null (M §17: 超时/非法 → 空召回 +
   * 记录原因). */
  /** `result` が null のときに記録される理由（M §17: タイムアウト/不正 → 空の想起 + 理由を記録）。 */
  reason?: string;
  /** Session handles the selector consulted. */
  /** 【補足】日本語訳: selector が参照したセッションのハンドル一覧。 */
  resourceIds: string[];
}

/** JSON face the selector must answer with: entryIds only (M §9.3 — no
 * free text, no new conclusions). */
/** 【補足】日本語訳: selector が返さなければならない JSON の形。entryIds のみ（M §9.3 —
 * 自由記述や新しい結論は不可）。additionalProperties: false で余計なキーも禁止している。 */
const SELECTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    entryIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'entryIds chosen from the candidate manifest.',
    },
  },
  required: ['entryIds'],
  additionalProperties: false,
};

/** Bound on the request text handed to the selector for relevance. */
/** 日本語: selector に関連性判断用として渡すリクエスト文の長さの上限（文字数）。 */
const MAX_SELECTOR_REQUEST_CHARS = 4000;

/** Extract the session resource handles a request explicitly carries: every
 * resource annotation part — the 【媒体资源】 handle form directly, or the
 * 【媒体路径】 path form reversed to its handle via `resolveByFileRef` — that
 * resolves to a binding this session's registry actually issued (M §9.3 —
 * passive recall never guesses beyond what the request references).
 * Deduplicated, in first-appearance order. */
/**
 * 日本語
 * リクエストが明示的に持っているセッションのリソースハンドルを抽出する。対象は
 * すべてのリソース注釈パート — 【媒体资源】のハンドル形式はそのまま、【媒体路径】のパス形式は
 * `resolveByFileRef` で逆引きしてハンドルに変換 — のうち、このセッションのレジストリが
 * 実際に発行したバインディングに解決できるもの（M §9.3 — 受動的想起はリクエストが参照する範囲を
 * 超えて推測しない）。重複を除き、初出順で返す。
 *
 * 【補足】PartUnion は「文字列 | Part オブジェクト」のユニオン型。typeof と `'text' in part`
 * による型の絞り込み（narrowing）で text を安全に取り出している（Java の instanceof 分岐に近い）。
 * `config.getOmniMediaResourceRegistry?.()` の `?.()` はメソッド自体が無い場合（テスト用スタブ等）
 * に undefined を返すオプショナル呼び出し。
 */
export function extractRequestResourceIds(
  config: Config,
  parts: readonly PartUnion[],
): string[] {
  const registry = config.getOmniMediaResourceRegistry?.();
  if (!registry) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const text =
      typeof part === 'string'
        ? part
        : typeof part === 'object' && part !== null && 'text' in part
          ? (part as { text?: string }).text
          : undefined;
    if (!text) continue;
    // Annotations may be embedded per-line inside a larger flattened part.
    // 注釈は、平坦化された大きなパートの中に 1 行ずつ埋め込まれていることがある。
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      // The handle form (path-less media) names the resourceId directly;
      // surrounding whitespace on an embedded line is not part of the
      // grammar, so match against the trimmed line.
      // ハンドル形式（パスを持たないメディア）は resourceId を直接示す。
      // 埋め込まれた行の前後の空白は文法の一部ではないので、trim した行で照合する。
      let resourceId = parseResourceHandleText(trimmed);
      if (!resourceId) {
        // The path form (model-visible local media) names the absolute
        // path, which the registry maps back to the SAME session handle it
        // issued for that file (resolveByFileRef) — so passive recall keys
        // on both forms. A filename may legally END in whitespace (POSIX),
        // so prefer the left-trimmed line (which preserves those trailing
        // characters) and fall back to the fully-trimmed line for the case
        // where the trailing whitespace was only line formatting. A path
        // containing a newline cannot survive this per-line split and is
        // inherently unaddressable here.
        //
        // 日本語
        // パス形式（モデルに見えるローカルメディア）は絶対パスを示し、レジストリはそれを
        // そのファイルに対して発行した「同じ」セッションハンドルへ逆引きする（resolveByFileRef）。
        // そのため受動的想起は両方の形式をキーにできる。ファイル名は（POSIX では）末尾が空白で
        // 終わってもよいので、末尾の文字を保持する左 trim の行を優先し、末尾空白が単なる行の書式
        // だった場合に備えて両側 trim の行にフォールバックする。改行を含むパスはこの行単位の分割を
        // 通過できないため、ここでは本質的に指定不可能である。
        const leftTrimmed = line.replace(/^\s+/, '');
        for (const candidate of [
          parseResourcePathText(leftTrimmed),
          parseResourcePathText(trimmed),
        ]) {
          if (!candidate) continue;
          const binding = registry.resolveByFileRef(candidate);
          if (binding) {
            resourceId = binding.resourceId;
            break;
          }
        }
      }
      if (!resourceId || seen.has(resourceId)) continue;
      // 【補足】レジストリで実在が確認できたハンドルだけを採用する（偽造・失効したハンドルを除外）。
      if (!registry.resolve(resourceId)) continue;
      seen.add(resourceId);
      found.push(resourceId);
    }
  }
  return found;
}

/** Strip every `<system-reminder>…</system-reminder>` block from a text
 * part. Harness reminders are not the user's question, but they can be
 * PREPENDED INTO the user's own text part (IDE context does exactly that,
 * before the passive-recall pass runs) — dropping the whole part on a
 * leading tag would hide the question from the selector entirely. */
/** 日本語: テキストパートからすべての `<system-reminder>…</system-reminder>` ブロックを
 * 取り除く。ハーネスのリマインダーはユーザーの質問ではないが、ユーザー自身のテキストパートの
 * 先頭に「連結」されることがある（IDE コンテキストはまさにそうし、それは受動的想起の処理より前に
 * 行われる）。先頭のタグを理由にパート全体を捨てると、selector から質問自体が見えなくなってしまう。
 * 【補足】正規表現の `[\s\S]*?` は改行を含む任意文字の最短一致（非貪欲）。 */
function stripSystemReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
}

/** Drop every line that actually PARSES as a resource annotation — the
 * handle form (`【媒体资源】<name>：<handle>`) or the path form
 * (`【媒体路径】<absolute path>`). Harness-injected, not the user's question —
 * the selector already has the candidate manifest and judges relevance from
 * the question alone, so these lines add no signal. Critically, the PATH form
 * carries the file's absolute local path (home directory, OS username, project
 * layout); leaving it in would send that to the selector's model call and its
 * API-traffic logs, violating the §17.5 acceptance item "selector 不接收
 * 原始媒体、大文本或本地路径".
 *
 * Gated on a successful parse, NOT on the bare marker prefix: ordinary prose
 * that merely opens with a marker (`【媒体资源】清单`) is the user's question and
 * must survive — the parse side (parseResourceHandleText's id grammar,
 * parseResourcePathText's isAbsolutePathLike) already rejects it and the
 * export keeps it in request.text, so the selector must agree. Mirrors
 * extractRequestResourceIds' candidates (left-trim preserves a filename's
 * legal trailing whitespace; full-trim covers line-formatting whitespace). */
/**
 * 日本語
 * リソース注釈として実際に「解析に成功する」行をすべて取り除く — ハンドル形式
 * （`【媒体资源】<name>：<handle>`）またはパス形式（`【媒体路径】<absolute path>`）。
 * これらはハーネスが挿入したものでユーザーの質問ではない。selector はすでに候補マニフェストを
 * 持っており関連性は質問だけから判断するので、これらの行は情報を追加しない。重要なのは、
 * パス形式がファイルのローカル絶対パス（ホームディレクトリ、OS のユーザー名、プロジェクト構成）を
 * 含むこと。残すとそれが selector のモデル呼び出しと API 通信ログに送られ、§17.5 の受け入れ条件
 * 「selector は生メディア、大きなテキスト、ローカルパスを受け取らない」に違反する。
 *
 * 判定は単なるマーカー接頭辞ではなく、解析の成功に基づく。マーカーで始まるだけの普通の文
 * （`【媒体资源】清单`）はユーザーの質問であり残さなければならない — 解析側
 * （parseResourceHandleText の id 文法、parseResourcePathText の isAbsolutePathLike）がすでに
 * それを拒否し、エクスポート側も request.text に残すので、selector 側も一致させる必要がある。
 * extractRequestResourceIds の候補と同じ扱い（左 trim はファイル名の正当な末尾空白を保持し、
 * 両側 trim は行の書式としての空白をカバーする）。
 *
 * 【補足】`a ?? b ?? c` は null/undefined のときだけ次を評価する（Java の Optional.or 連鎖に近い）。
 * いずれかが文字列を返せば「注釈行」とみなして filter で除外する。
 */
function stripResourceAnnotationLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      const leftTrimmed = line.replace(/^\s+/, '');
      return !(
        parseResourceHandleText(trimmed) ??
        parseResourcePathText(leftTrimmed) ??
        parseResourcePathText(trimmed)
      );
    })
    .join('\n');
}

/** Plain request text (system reminders and resource annotations removed,
 * bounded) — the selector's only view of what the user is asking. */
/** 日本語: 素のリクエスト文（system reminder とリソース注釈を除き、長さを制限したもの）—
 * ユーザーが何を尋ねているかについて selector が見られる唯一の情報。
 * 【補足】MAX_SELECTOR_REQUEST_CHARS（4000 文字）で切り詰め、selector 呼び出しのコストを抑える。 */
function selectorRequestText(parts: readonly PartUnion[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    const text =
      typeof part === 'string'
        ? part
        : typeof part === 'object' && part !== null && 'text' in part
          ? (part as { text?: string }).text
          : undefined;
    if (!text) continue;
    const stripped = stripResourceAnnotationLines(
      stripSystemReminders(text),
    ).trim();
    if (stripped) texts.push(stripped);
  }
  let joined = texts.join('\n');
  if (joined.length > MAX_SELECTOR_REQUEST_CHARS) {
    joined = joined.slice(0, MAX_SELECTOR_REQUEST_CHARS);
  }
  return joined;
}

/**
 * Run the passive selector for one outgoing request. Returns null when
 * the passive path does not apply at all (memory off, mode !== sideQuery,
 * or the request references no session media); otherwise an outcome whose
 * `result` is the recall to inject (or null with a recorded reason).
 *
 * Latency is bounded by `sideQuery.timeoutMs` — the caller awaits this
 * BEFORE sending the main request (M §9.3: 选中结果必须在主请求发送前注入).
 *
 * 日本語
 * 送信される 1 つのリクエストに対して受動的 selector を実行する。受動的経路がまったく
 * 適用されない場合（メモリー無効、mode !== sideQuery、リクエストがセッションのメディアを
 * 参照していない）は null を返す。それ以外は結果（outcome）を返し、その `result` は注入する
 * 想起結果（または理由付きの null）となる。
 *
 * 待ち時間は `sideQuery.timeoutMs` で上限が決まる — 呼び出し元はメインリクエストを送る「前に」
 * これを await する（M §9.3: 選択結果はメインリクエスト送信前に注入しなければならない）。
 *
 * 【補足】処理手順:
 *  1. 設定確認（mode が sideQuery か）→ リクエストからハンドル抽出 → recall サービス生成。
 *     いずれかが無ければ null（モデル通信なし）。
 *  2. service.candidateSummaries() で候補マニフェストを取得。失敗/空なら理由付きで縮退。
 *  3. タイムアウト用 AbortSignal と呼び出し元の signal を AbortSignal.any で合成し、
 *     runSideQuery で selector モデルに entryIds を選ばせる（validate で件数とマニフェスト所属を検査）。
 *  4. service.recallSelection() で選ばれたエントリを実体化し、空でなければ返す。
 */
export async function runOmniMemorySideQuery(params: {
  config: Config;
  requestParts: readonly PartUnion[];
  promptId?: string;
  signal?: AbortSignal;
}): Promise<OmniMemorySideQueryOutcome | null> {
  const { config } = params;
  const memoryConfig = config.getOmniMemoryConfig?.();
  if (!memoryConfig || memoryConfig.recall.mode !== 'sideQuery') return null;
  const resourceIds = extractRequestResourceIds(config, params.requestParts);
  if (resourceIds.length === 0) return null;
  const service = createMediaMemoryRecallService(config);
  if (!service) return null;
  const sideQuery = memoryConfig.recall.sideQuery;

  let manifest: MediaMemoryCandidateSummary[];
  try {
    manifest = await service.candidateSummaries(resourceIds);
  } catch (err) {
    const reason = `manifest_failed: ${err instanceof Error ? err.message : err}`;
    debugLogger.debug(`omni sideQuery recall degraded: ${reason}`);
    return { result: null, reason, resourceIds };
  }
  if (manifest.length === 0) {
    return { result: null, reason: 'no_candidates', resourceIds };
  }

  const manifestIds = new Set(manifest.map((c) => c.entryId));
  // 【補足】AbortSignal.timeout は指定ミリ秒後に自動で abort されるシグナル。AbortSignal.any は
  // 複数のシグナルのどれかが abort されたら abort される合成シグナル（ユーザーの中断 or タイムアウト）。
  const timeoutSignal = AbortSignal.timeout(sideQuery.timeoutMs);
  const abortSignal = params.signal
    ? AbortSignal.any([params.signal, timeoutSignal])
    : timeoutSignal;

  // 【補足】selector への入力はリクエスト文と候補マニフェストを JSON 化した 1 つの user メッセージ。
  const contents: Content[] = [
    {
      role: 'user',
      parts: [
        {
          text: JSON.stringify(
            {
              request: selectorRequestText(params.requestParts),
              candidates: manifest,
            },
            null,
            1,
          ),
        } as Part,
      ],
    },
  ];

  // 【補足】`...(cond ? { key: v } : {})` は条件付きでプロパティを含めるスプレッド構文の定番パターン。
  // model 未指定（null）ならデフォルトの補助モデルが使われる。skipOutputLanguagePreference は
  // 出力言語の指定（ユーザー言語で答えよ等）を付けないためのフラグ（出力は JSON の id のみのため）。
  let selection: { entryIds: string[] };
  try {
    selection = await runSideQuery<{ entryIds: string[] }>(config, {
      contents,
      schema: SELECTION_SCHEMA,
      abortSignal,
      ...(sideQuery.model !== null ? { model: sideQuery.model } : {}),
      systemInstruction:
        'You select which persisted media-memory entries are relevant to ' +
        'the current request. Input: {request, candidates}. Return ONLY ' +
        `{"entryIds": [...]}: at most ${sideQuery.maxSelectedEntries} ids, ` +
        'each copied verbatim from the candidates. Return an empty array ' +
        'when nothing is relevant. Never invent ids, never add other keys.',
      ...(params.promptId !== undefined ? { promptId: params.promptId } : {}),
      purpose: 'omni-memory-sidequery-selector',
      maxAttempts: sideQuery.maxAttempts,
      skipOutputLanguagePreference: true,
      validate: (response) => {
        if (!Array.isArray(response.entryIds))
          return 'entryIds must be an array';
        if (response.entryIds.length > sideQuery.maxSelectedEntries) {
          return `at most ${sideQuery.maxSelectedEntries} entryIds`;
        }
        const unknown = response.entryIds.find(
          (id) => typeof id !== 'string' || !manifestIds.has(id),
        );
        return unknown !== undefined
          ? `entryId ${String(unknown)} is not in the candidate manifest`
          : null;
      },
    });
  } catch (err) {
    // Timeout, generation failure, or a selection our `validate` refused.
    // Note the asymmetry: `maxAttempts` governs the client's own retry loop
    // (unparseable output, schema violations), while `validate` runs once
    // afterwards — so a selection that parses but names an id outside the
    // manifest throws on the first offense and is not retried. Either way:
    // empty recall, main request proceeds (M §17).
    //
    // 日本語
    // タイムアウト、生成失敗、または `validate` が拒否した選択。
    // 非対称性に注意: `maxAttempts` はクライアント自身の再試行ループ（解析不能な出力、スキーマ違反）を
    // 制御するが、`validate` はその後に 1 回だけ実行される — そのため、解析は通るがマニフェスト外の
    // id を示す選択は最初の違反で例外となり、再試行されない。いずれにせよ空の想起となり、
    // メインリクエストは続行する（M §17）。
    const reason = timeoutSignal.aborted
      ? 'selector_timeout'
      : `selector_failed: ${err instanceof Error ? err.message : err}`;
    debugLogger.debug(`omni sideQuery recall degraded: ${reason}`);
    return { result: null, reason, resourceIds };
  }

  if (selection.entryIds.length === 0) {
    return { result: null, reason: 'selector_selected_nothing', resourceIds };
  }

  try {
    const result = await service.recallSelection(
      resourceIds,
      selection.entryIds,
    );
    // Every pick can drop out in the availability pass (the artifacts were
    // deleted between the walk and now). Injecting the empty shell would
    // spend the reminder on a payload that says nothing.
    // 選んだものがすべて可用性チェックで脱落することがある（走査から今までの間に成果物が
    // 削除された場合）。空の入れ物を注入すると、何も言わないペイロードにリマインダーを費やすことになる。
    if (result.entries.length === 0) {
      return { result: null, reason: 'materialized_nothing', resourceIds };
    }
    return { result, resourceIds };
  } catch (err) {
    // Defense in depth: validate() should have caught any bad selection,
    // but a whole-rejection here still degrades to an empty recall.
    // 多層防御: 不正な選択は validate() で捕捉されるはずだが、ここで選択全体が拒否されても
    // 空の想起に縮退する。
    const reason =
      err instanceof MediaMemoryRecallRejection
        ? `selection_rejected: ${err.reason}`
        : `materialize_failed: ${err instanceof Error ? err.message : err}`;
    debugLogger.debug(`omni sideQuery recall degraded: ${reason}`);
    return { result: null, reason, resourceIds };
  }
}

/** Model-facing injection block for a materialized passive recall. Framed
 * as a system reminder so provider converters treat it as harness text;
 * the JSON body is the same unified protocol shape the active tool
 * returns (M §9.4). */
/** 日本語: 実体化された受動的想起をモデルに渡すための注入ブロック。system reminder として
 * 囲むことで、プロバイダー変換処理がハーネス由来のテキストとして扱う。JSON 本体は、
 * 能動的（active）ツールが返すものと同じ統一プロトコルの形（M §9.4）。
 * 【補足】client.ts でこの戻り値が systemReminders に push され、ユーザー発話と一緒に送られる。 */
export function formatOmniMemorySideQueryReminder(
  result: MediaMemoryRecallResult,
): string {
  return (
    '<system-reminder>\n' +
    '【媒体记忆】Recalled media memory for the resources referenced in ' +
    'this request (passive mode). Entries below were persisted by ' +
    'earlier processing; resourceIds in them are session handles you may ' +
    'pass to omni media tools.\n' +
    `${JSON.stringify(result, null, 1)}\n` +
    '</system-reminder>'
  );
}
