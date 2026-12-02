import {
  lookupModelCatalog,
  versionSpellingAlias,
} from '../models/model-catalog.js';
import { KIMI_K3_GENERATION } from '../models/constants.js';

// 【補足】このファイルの役割: モデル名から「入力コンテキストウィンドウの大きさ」と「1 回の応答で生成できる
// 最大出力トークン数」を推定し、出力リクエスト（max_tokens）をウィンドウの残り容量に収める計算を提供する。
// - モデル名の正規化（normalize()）→ モデルカタログ（models.dev 由来、models/model-catalog.ts）→
//   組み込みの正規表現テーブル（PATTERNS / OUTPUT_PATTERNS）の順に上限を探す。
// - 主な呼び出し元: packages/core/src/config/config.ts・models/modelsConfig.ts（設定初期化時の自動検出）、
//   llm-chat.ts・baseLlmClient.ts（送信時の max_tokens 計算: clampOutputTokensToWindow / defaultOutputCeiling）、
//   anthropicContentGenerator.ts・openaiContentGenerator/pipeline.ts（reconcileMaxTokens 等）、
//   services/chatCompressionService.ts（圧縮時の出力予算）。
// - normalize() はモデル名の正規化関数として reasoning-effort.ts など他モジュールからも広く使われる。
// 【補足】このファイルにはライセンスヘッダーが無い。また camelCase のファイル名は旧来のもの（AGENTS.md の命名規約参照）。

// 【補足】`type A = B` は型エイリアス（別名）。実体は string / number で、意味を明示するために使っている。
type Model = string;
type TokenCount = number;

/**
 * Token limit types for different use cases.
 * - 'input': Maximum input context window size
 * - 'output': Maximum output tokens that can be generated in a single response
 *
 * 日本語
 * 用途別のトークン上限の種類。
 * - 'input': 入力コンテキストウィンドウの最大サイズ
 * - 'output': 1 回の応答で生成できる最大出力トークン数
 */
export type TokenLimitType = 'input' | 'output';

// 【補足】どのテーブルにも該当しないモデルに使う既定値（入力 200K / 出力 32K）。`200_000` の `_` は数値区切り。
export const DEFAULT_TOKEN_LIMIT: TokenCount = 200_000; // 200K tokens （20 万トークン）
export const DEFAULT_OUTPUT_TOKEN_LIMIT: TokenCount = 32_000; // 32K tokens （3.2 万トークン）

// Below this window, the 85% auto-compaction threshold can leave less than
// the 4K minimum output budget. Keep those catalog values from becoming
// automatic defaults; existing family tables remain the fallback.
// これより小さいウィンドウでは、85% の自動圧縮（auto-compaction）しきい値の時点で、最低 4K の出力予算すら
// 残らないことがある。そのようなカタログ値が自動の既定値にならないようにし、既存のモデルファミリー別
// テーブルをフォールバックとして使う。
export const MIN_AUTO_DETECTED_CONTEXT_WINDOW: TokenCount = 32_000;

// 【補足】出力が途中で切れた（MAX_TOKENS で打ち切られた）ときに引き上げる max_tokens の目標値（64K）。
export const ESCALATED_MAX_TOKENS: TokenCount = 64_000;

/**
 * Ceiling on the auto (non-user-configured) output request. Models
 * advertising output limits above this are clipped down; users who
 * genuinely need more set max_tokens explicitly (respected up to the
 * model's real limit). Same value as the MAX_TOKENS escalation target —
 * escalation-on-truncation raises the request up to this ceiling, never
 * past it.
 *
 * 日本語
 * 自動（ユーザー未設定）の出力リクエストの上限。これを超える出力上限を公表しているモデルは
 * この値まで切り詰められる。本当にそれ以上が必要なユーザーは max_tokens を明示的に設定する
 * （モデルの実際の上限までは尊重される）。MAX_TOKENS による引き上げ目標と同じ値であり、
 * 打ち切り時の引き上げはこの上限まで要求を増やすが、決してそれを超えない。
 */
export const OUTPUT_TOKEN_CEILING: TokenCount = ESCALATED_MAX_TOKENS;

/**
 * Floor applied to the window ROOM when clamping an output request: when the
 * prompt has (nearly) filled the window, still ask for at least this much
 * rather than max_tokens <= 0 — compaction/hard-rescue owns that regime. An
 * explicit user ceiling below this floor is still respected (the floor
 * bounds the room, not the ceiling), and a window too small to hold the
 * floor wins the same way: `clampOutputTokensToWindow` caps it by
 * `window − prompt`. Must stay below ~5K so that
 * `margin + MIN_CLAMPED_OUTPUT_TOKENS` fits
 * inside the headroom compaction leaves free (15% of a 100K window); see the
 * window-clamp design doc. That derivation is large-window-only — below
 * ≈26.7K the margin's own 10K floor plus this one exceed the whole window,
 * which is why the cap exists (#13252).
 *
 * 日本語
 * 出力リクエストを丸め込むとき、ウィンドウの「残り容量（ROOM）」に適用する下限。プロンプトが
 * ウィンドウを（ほぼ）埋め尽くしていても、max_tokens <= 0 ではなく最低でもこの量を要求する —
 * その状況は圧縮／緊急救済（hard-rescue）が受け持つ。この下限を下回るユーザーの明示的な上限は
 * それでも尊重される（下限が制限するのは残り容量であって上限ではない）。また、下限すら収まらない
 * 小さなウィンドウの場合も同様にウィンドウ側が優先される: `clampOutputTokensToWindow` が
 * `window − prompt` で抑える。`margin + MIN_CLAMPED_OUTPUT_TOKENS` が、圧縮によって空けられる余白
 * （100K ウィンドウの 15%）に収まるよう、約 5K 未満に保つ必要がある。ウィンドウ丸め込みの設計文書を参照。
 * この導出は大きなウィンドウだけに当てはまる — 約 26.7K 未満ではマージン自体の 10K の下限と
 * この下限の合計がウィンドウ全体を超えるため、上限による抑制が存在する（#13252）。
 */
export const MIN_CLAMPED_OUTPUT_TOKENS: TokenCount = 4_000;

/**
 * Safety headroom subtracted from the window before sizing the output
 * request: absorbs prompt-estimation error plus system/tool/schema overhead
 * not captured by the API-reported prompt count. Deliberately conservative —
 * a generous margin only trims output in the final approach to compaction,
 * while an under-sized one reintroduces the #5950 400s.
 *
 * 日本語
 * 出力リクエストの大きさを決める前に、ウィンドウから差し引く安全余白。プロンプトの見積もり誤差と、
 * API が報告するプロンプト数に含まれないシステム／ツール／スキーマのオーバーヘッドを吸収する。
 * 意図的に保守的にしている — 余白を多めに取っても圧縮直前の終盤に出力が少し削られるだけだが、
 * 少なすぎると #5950 の 400 エラーが再発する。
 *
 * 【補足】max(10,000, ウィンドウの 5%)。例: 128K → 10,000、1M → 50,000。
 */
export function outputClampMargin(contextWindowSize: number): TokenCount {
  return Math.max(10_000, Math.round(0.05 * contextWindowSize));
}

/**
 * Size an output request to the room actually left in the context window:
 * `min(ceiling, window − prompt − margin)`, floored at
 * `min(MIN_CLAMPED_OUTPUT_TOKENS, window − prompt)`. Makes
 * `prompt + max_tokens ≤ window` an invariant on every main-turn request
 * whose prompt still fits the window (issue #5950 becomes structurally
 * impossible), which is what lets compaction thresholds run against the
 * full window with no output reservation. Once the prompt alone reaches the
 * window that inequality is unsatisfiable for any provider-valid
 * `max_tokens`, so the result bottoms out at 1 and compaction/hard-rescue
 * owns the recovery — same shape as `computeCompactionOutputBudget`.
 *
 * @param outputCeiling - Upper bound on the request: the user's explicit
 *   max_tokens when set, else `min(tokenLimit(model,'output'),
 *   OUTPUT_TOKEN_CEILING)`.
 * @param contextWindowSize - The configured context window.
 * @param promptTokens - Estimated prompt size; use the API-authoritative
 *   count where available (a fresh chars/4 estimate under-counts CJK and
 *   tool-heavy prompts, which is the one way a residual 400 could return).
 *
 * 日本語
 * 出力リクエストの大きさを、コンテキストウィンドウに実際に残っている容量に合わせる:
 * `min(ceiling, window − prompt − margin)` を計算し、下限を `min(MIN_CLAMPED_OUTPUT_TOKENS, window − prompt)`
 * とする。これにより、プロンプトがまだウィンドウに収まっているすべてのメインターンのリクエストで
 * `prompt + max_tokens ≤ window` が不変条件になり（issue #5950 は構造的に起こり得なくなる）、
 * それゆえ圧縮しきい値を出力分の予約なしにウィンドウ全体に対して運用できる。プロンプトだけで
 * ウィンドウに達すると、プロバイダーが受け付けるどの `max_tokens` でもこの不等式は満たせないため、
 * 結果は 1 まで下がり、回復は圧縮／緊急救済が受け持つ — `computeCompactionOutputBudget` と同じ形。
 *
 * 【補足】具体例: window = 131,072、prompt = 100,000、ceiling = 64,000 のとき
 *   margin = 10,000 → room = 21,072 → floor = 4,000 → 結果 = min(64,000, max(4,000, 21,072)) = 21,072。
 * 主な呼び出し元: llm-chat.ts（メインターン送信）、baseLlmClient.ts、services/chatCompressionService.ts。
 *
 * @param outputCeiling - Upper bound on the request: the user's explicit
 *   max_tokens when set, else `min(tokenLimit(model,'output'),
 *   OUTPUT_TOKEN_CEILING)`.
 *   （リクエストの上限。ユーザーが max_tokens を明示していればその値、
 *   無ければ `min(tokenLimit(model,'output'), OUTPUT_TOKEN_CEILING)`。）
 * @param contextWindowSize - The configured context window. （設定されたコンテキストウィンドウの大きさ）
 * @param promptTokens - Estimated prompt size; use the API-authoritative
 *   count where available (a fresh chars/4 estimate under-counts CJK and
 *   tool-heavy prompts, which is the one way a residual 400 could return).
 *   （推定プロンプトサイズ。可能なら API が返す正確な値を使う。文字数 / 4 による新規の見積もりは、
 *   CJK（日中韓の文字）やツールが多いプロンプトを過小評価し、それが 400 エラーが再発し得る唯一の経路になる。）
 */
export function clampOutputTokensToWindow(
  outputCeiling: number,
  contextWindowSize: number,
  promptTokens: number,
): TokenCount {
  const room =
    contextWindowSize - promptTokens - outputClampMargin(contextWindowSize);
  // Cap the floor by the room the window actually has left for output, so it
  // can never push `prompt + max_tokens` past `contextWindowSize`. Uncapped,
  // the 4K floor does exactly that on a user-configured small window: at
  // window 8192 / prompt 5000 the 10K margin floor drives room to −6808 and
  // the request goes out at 4000, i.e. 9000 > 8192 (#13252). Still ≥ 1 so
  // `max_tokens` stays provider-valid when the prompt already fills the
  // window.
  // 下限を「ウィンドウに実際に残っている出力用の容量」で抑え、`prompt + max_tokens` が決して
  // `contextWindowSize` を超えないようにする。抑えないと、ユーザーが小さなウィンドウを設定した場合に
  // 4K の下限がまさにそれを引き起こす: window 8192 / prompt 5000 では 10K のマージン下限により
  // room が −6808 になり、リクエストは 4000 で送られ、9000 > 8192 となる（#13252）。それでも 1 以上を
  // 保つので、プロンプトがすでにウィンドウを埋めていても `max_tokens` はプロバイダーに受け付けられる値になる。
  const floor = Math.max(
    1,
    Math.min(MIN_CLAMPED_OUTPUT_TOKENS, contextWindowSize - promptTokens),
  );
  // Floor the ROOM, then cap by the ceiling — never the other way around: an
  // explicit ceiling below the floor (e.g.
  // QWEN_CODE_MAX_OUTPUT_TOKENS=2000 on a capacity-constrained backend) must
  // be respected, not inflated to the floor.
  // 先に残り容量に下限を適用し、その後で上限で抑える — 逆順にしてはならない: 下限より小さい明示的な上限
  // （例: 容量に制約のあるバックエンドで QWEN_CODE_MAX_OUTPUT_TOKENS=2000）は尊重されるべきで、
  // 下限まで膨らませてはならない。
  return Math.min(outputCeiling, Math.max(floor, room));
}

// 【補足】環境変数の文字列を「正の安全な整数」として解析する。10 進数字のみを許し、0 以下・
// Number.MAX_SAFE_INTEGER 超・数字以外を含む値は undefined（＝未設定扱い）。
// 呼び出し元: llm-chat.ts・baseLlmClient.ts・anthropicContentGenerator.ts など（QWEN_CODE_MAX_OUTPUT_TOKENS 等の読み取り）。
export function parsePositiveIntegerEnvValue(
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;

  return parsed;
}

/**
 * Accurate numeric limits:
 * - power-of-two approximations (128K -> 131072, 256K -> 262144, etc.)
 * - vendor-declared exact values (e.g., 200k -> 200000, 1m -> 1000000) are
 *   used as stated in docs.
 *
 * 日本語
 * 正確な数値の上限:
 * - 2 のべき乗による近似（128K -> 131072、256K -> 262144 など）
 * - ベンダーが公表している正確な値（例: 200k -> 200000、1m -> 1000000）はドキュメント記載どおりに使う。
 */
const LIMITS = {
  '32k': 32_768,
  '64k': 65_536,
  '128k': 131_072,
  '192k': 196_608, // MiniMax-M2.5 context window （MiniMax-M2.5 のコンテキストウィンドウ）
  '200k': 200_000, // vendor-declared decimal, used by OpenAI, Anthropic, etc. （ベンダー公表の 10 進値。OpenAI、Anthropic などが使用）
  '256k': 262_144,
  '272k': 272_000, // vendor-declared decimal, GPT-5.x input (400K total - 128K output) （ベンダー公表の 10 進値。GPT-5.x の入力 = 合計 400K − 出力 128K）
  '384k': 384_000, // vendor-declared decimal, DeepSeek V4 max output （ベンダー公表の 10 進値。DeepSeek V4 の最大出力）
  '400k': 400_000, // vendor-declared decimal, used by OpenAI GPT-5.x （ベンダー公表の 10 進値。OpenAI GPT-5.x が使用）
  '512k': 524_288,
  '1m': 1_000_000,
  // Output token limits (typically much smaller than input limits)
  // 出力トークンの上限（通常は入力の上限よりずっと小さい）
  '4k': 4_096,
  '8k': 8_192,
  '16k': 16_384,
} as const;

/** Robust normalizer: strips provider prefixes, pipes/colons, date/version suffixes, etc. （頑健な正規化関数: プロバイダー接頭辞、パイプ／コロン、日付やバージョンの接尾辞などを取り除く） */
// 【補足】正規化の例: 'openrouter/qwen/qwen3-coder:free' → 'qwen3-coder'、
// 'claude-opus-4.8' → 'claude-opus-4-8'、'claude-3-5-sonnet-20241022' → 'claude-3-5-sonnet'、
// 'qwen3-coder-plus-preview' → 'qwen3-coder-plus'、'deepseek-v3.1' → 'deepseek'
// （ビルド済みの実装で確認した値。なお 'gpt-4o-2024-08-06' のように末尾が 2 桁の日付は除去されずに残る）。
// 手順: 小文字化 → パス区切り・パイプ・コロンの処理 → 空白をハイフンに → Claude のドット区切り版数の書き換え →
// -preview や日付・バージョン接尾辞の除去 → 量子化接尾辞の除去。
export function normalize(model: string): string {
  let s = (model ?? '').toLowerCase().trim();

  // keep final path segment (strip provider prefixes), handle pipe/colon
  // パスの最後の要素だけを残し（プロバイダー接頭辞を除去）、パイプ／コロンを処理する
  s = s.replace(/^.*\//, '');
  s = s.split('|').pop() ?? s;

  // A colon can sit on either side of the model name. `authType:model` and
  // `family:model` put it on the left, and the split below keeps the right
  // half. But OpenRouter variant suffixes and Ollama / LM Studio tags put it
  // on the RIGHT — `qwen3-coder:free`, `gemini-2.5-pro:online`,
  // `qwen2.5-coder:32b` — and there the right half is a tag, not a model, so
  // keeping it discards the model name entirely and every such id silently
  // falls through to the default limit. Those tags are a closed enough set to
  // recognise, so they are removed first and the split below then sees a bare
  // model name. `modelId.ts` documents the same collision from the other side
  // ("Model IDs can legitimately contain colons").
  //
  // 日本語
  // コロンはモデル名のどちら側にも付き得る。`authType:model` や `family:model` では左側に付き、
  // 下の split で右半分を残せばよい。しかし OpenRouter のバリアント接尾辞や Ollama / LM Studio の
  // タグは右側に付く — `qwen3-coder:free`、`gemini-2.5-pro:online`、`qwen2.5-coder:32b` — その場合
  // 右半分はモデルではなくタグなので、それを残すとモデル名が丸ごと捨てられ、そうした ID はすべて
  // 黙って既定の上限に落ちてしまう。これらのタグは識別できる程度に限られた集合なので先に除去し、
  // 下の split には素のモデル名が渡るようにする。`modelId.ts` も同じ衝突を逆側から記述している
  // （「モデル ID は正当にコロンを含み得る」）。
  s = s.replace(
    /:(?:free|beta|extended|thinking|online|nitro|floor|exacto|latest|\d+(?:\.\d+)?(?:x\d+)?b(?:-[\w.]+)*)$/,
    '',
  );

  s = s.split(':').pop() ?? s;

  // collapse whitespace to single hyphen
  // 連続する空白を 1 つのハイフンにまとめる
  s = s.replace(/\s+/g, '-');

  // Anthropic Claude Model Group aliases from LiteLLM / Vertex / Bedrock-style
  // proxies frequently use a dotted minor version (`claude-opus-4.8`) rather
  // than the canonical hyphenated form (`claude-opus-4-8`). The trailing-
  // suffix strip below treats `-4.8` as a dashed-word version tag and eats
  // it, collapsing the id to `claude-opus` which then falls through to the
  // generic Claude fallback (200K input / 64K output) and defeats the 1M /
  // 128K carve-outs for Opus 4.6+. Rewrite the dotted minor to hyphenated
  // up front so every downstream regex sees the canonical form regardless
  // of which alias the proxy exposed.
  //
  // Runs AFTER the whitespace collapse so space-separated display names
  // (`Claude Opus 4.8`) reach it hyphenated. The family segment is matched
  // as `[a-z]+` rather than an enumerated list so it can't drift from
  // anthropicContentGenerator.ts's CLAUDE_MODEL_FAMILIES; this is safe
  // because the rewrite only has observable effect via the family-specific
  // downstream patterns. An already-hyphenated minor plus any further dotted
  // components (`claude-opus-4-8.0`, `claude-opus-4.8.0`) is folded too so
  // the version parser and the limit tables agree on every alias shape.
  //
  // 日本語
  // LiteLLM / Vertex / Bedrock 風のプロキシが使う Anthropic Claude のモデルグループ別名は、正規の
  // ハイフン区切り（`claude-opus-4-8`）ではなく、ドット区切りのマイナー版数（`claude-opus-4.8`）を使うことが多い。
  // 下の末尾接尾辞の除去は `-4.8` をハイフン付きのバージョンタグとみなして削ってしまい、ID が
  // `claude-opus` に縮んで汎用の Claude フォールバック（入力 200K / 出力 64K）に落ち、Opus 4.6 以降の
  // 1M / 128K の特例が効かなくなる。そこで、プロキシがどの別名を公開していても後段のすべての正規表現が
  // 正規形を見るよう、ドット区切りのマイナー版数を先にハイフン区切りへ書き換える。
  //
  // 空白区切りの表示名（`Claude Opus 4.8`）がハイフン区切りの状態で届くよう、空白の圧縮の「後」に実行する。
  // ファミリー部分は列挙ではなく `[a-z]+` で照合するので、anthropicContentGenerator.ts の
  // CLAUDE_MODEL_FAMILIES とずれることがない。この書き換えが目に見える効果を持つのはファミリー固有の
  // 後段パターンを通じてだけなので、これで安全である。すでにハイフン区切りのマイナー版数にさらにドット区切りの
  // 要素が続く場合（`claude-opus-4-8.0`、`claude-opus-4.8.0`）もまとめて畳み込み、バージョン解析器と
  // 上限テーブルがどの別名の形でも一致するようにする。
  s = s.replace(/^(claude-[a-z]+-\d+(?:-\d+)?)\.(\d+)(?:\.\d+)*/, '$1-$2');

  // remove trailing build / date / revision suffixes:
  // - dates (e.g., -20250219), -v1, version numbers, 'latest', 'preview' etc.
  // 末尾のビルド／日付／リビジョン接尾辞を除去する:
  // - 日付（例: -20250219）、-v1、バージョン番号、'latest'、'preview' など
  s = s.replace(/-preview/g, '');
  // Special handling for model names that include date/version as part of the model identifier
  // - Qwen models: qwen-plus-latest, qwen-flash-latest, qwen-vl-max-latest
  // - Kimi models: kimi-k2-0905, kimi-k2-0711, etc. (keep date for version distinction)
  // - DeepSeek V4: the trailing -v4 IS the generation the limit tables key
  //   on; stripping it drops the bare alias onto the generic ^deepseek row
  // 日付やバージョンがモデル識別子の一部になっているモデル名の特別扱い:
  // - Qwen モデル: qwen-plus-latest、qwen-flash-latest、qwen-vl-max-latest
  // - Kimi モデル: kimi-k2-0905、kimi-k2-0711 など（版の区別のため日付を残す）
  // - DeepSeek V4: 末尾の -v4 こそが上限テーブルのキーとなる世代であり、除去すると素の別名が
  //   汎用の ^deepseek 行に落ちてしまう
  if (
    !s.match(/^qwen-(?:plus|flash|vl-max)-latest$/) &&
    !s.match(/^kimi-k2-\d{4}$/) &&
    !s.match(/^deepseek-v4/)
  ) {
    // Regex breakdown:
    // -(?:...)$ - Non-capturing group for suffixes at the end of the string
    // The following patterns are matched within the group:
    //   \d{4,} - Match 4 or more digits (dates) like -20250219 -0528 (4+ digit dates)
    //   \d+x\d+b - Match patterns like 4x8b, -7b, -70b
    //   v\d+(?:\.\d+)* - Match version patterns starting with 'v' like -v1, -v1.2, -v2.1.3
    //   (?<=-[^-]+-)\d+(?:\.\d+)+ - Match version numbers with dots that are preceded by another dash,
    //     like -1.1, -2.0.1 but only when they are preceded by another dash, Example: model-test-1.1 → model-test;
    //     Note: this does NOT match 4.1 in gpt-4.1 because there's no dash before -4.1 in that context.
    //   latest|exp - Match the literal string "latest" or "exp"
    // 正規表現の内訳:
    // -(?:...)$ - 文字列末尾の接尾辞に対する非キャプチャグループ
    // グループ内では次のパターンに一致する:
    //   \d{4,} - 4 桁以上の数字（日付）。例: -20250219、-0528
    //   \d+x\d+b - 4x8b、-7b、-70b のようなパターン
    //   v\d+(?:\.\d+)* - 'v' で始まるバージョン。例: -v1、-v1.2、-v2.1.3
    //   (?<=-[^-]+-)\d+(?:\.\d+)+ - 手前にもう 1 つハイフンがある場合に限り、ドットを含むバージョン番号に一致
    //     （例: -1.1、-2.0.1）。例: model-test-1.1 → model-test。
    //     注: gpt-4.1 の 4.1 には一致しない。その文脈では -4.1 の手前に別のハイフンが無いため。
    //   latest|exp - 文字列 "latest" または "exp" そのもの
    // 【補足】`(?<=...)` は後読み（lookbehind）アサーションで、直前の文字列を条件にするが一致範囲には含めない。
    s = s.replace(
      /-(?:\d{4,}|\d+x\d+b|v\d+(?:\.\d+)*|(?<=-[^-]+-)\d+(?:\.\d+)+|latest|exp)$/g,
      '',
    );
  }

  // remove quantization / numeric / precision suffixes common in local/community models
  // ローカル／コミュニティ配布モデルでよく見られる量子化・数値・精度の接尾辞を除去する
  s = s.replace(/-(?:\d?bit|int[48]|bf16|fp16|q[45]|quantized)$/g, '');

  return s;
}

/**
 * Opus tiers that get the extended 1M input / 128K output window (Opus
 * 4.6-4.8 and every 5.x). One pattern feeds the input table, the output
 * table, and defaultOutputCeiling's ceiling exemption so a future tier bump
 * can't update one site and silently leave another clamping the same model.
 * No `g`/`y` flag, so sharing the instance across `.test()` sites is safe.
 *
 * 日本語
 * 拡張された入力 1M / 出力 128K のウィンドウを持つ Opus の世代（Opus 4.6〜4.8 と 5.x のすべて）。
 * 1 つのパターンを入力テーブル・出力テーブル・defaultOutputCeiling の上限免除の 3 箇所に供給するので、
 * 将来の世代更新で一箇所だけ直して他の箇所が同じモデルを黙って制限し続ける、ということが起きない。
 * `g` / `y` フラグが無いので、このインスタンスを複数の `.test()` 呼び出しで共有しても安全である。
 * 【補足】`g` / `y` フラグ付きの正規表現は lastIndex という状態を持ち、test() の結果が呼び出しごとに変わり得る。
 */
const CLAUDE_OPUS_EXTENDED = /^claude-opus-(?:4-(?:6|7|8)|5)/;

/**
 * qwen4-max: `max_tokens` caps thinking + answer together (262,144 in thinking
 * mode), so the flat 64K auto ceiling would be consumed by thinking alone.
 * Exempt it from OUTPUT_TOKEN_CEILING like CLAUDE_OPUS_EXTENDED;
 * clampOutputTokensToWindow still bounds every request by window room. Scoped
 * to qwen4-max (not the whole qwen4 prefix): the combined cap is a qwen4-max
 * contract, and other qwen4* routes keep their shipped output limit.
 *
 * 日本語
 * qwen4-max: `max_tokens` は思考（thinking）と回答の合計を制限する（思考モードでは 262,144）ため、
 * 一律 64K の自動上限では思考だけで使い切ってしまう。CLAUDE_OPUS_EXTENDED と同様に OUTPUT_TOKEN_CEILING から
 * 免除する。それでも clampOutputTokensToWindow がすべてのリクエストをウィンドウの残り容量で制限する。
 * 対象は qwen4-max に限る（qwen4 接頭辞全体ではない）: 合算上限は qwen4-max の仕様であり、
 * 他の qwen4* の経路は出荷済みの出力上限を維持する。
 */
const QWEN4_OUTPUT_EXTENDED = /^qwen4-max/;

/**
 * qwen4-max non-thinking output cap: with thinking disabled the gateway rejects
 * max_tokens above 131,072 (400 range error), while thinking mode allows the
 * full 262,144. The pipeline clamps the final disable shape to this value.
 *
 * 日本語
 * qwen4-max の非思考時の出力上限: 思考を無効にするとゲートウェイは 131,072 を超える max_tokens を
 * 拒否する（400 の範囲エラー）が、思考モードでは 262,144 まで許される。パイプライン
 * （openaiContentGenerator/pipeline.ts）は、思考無効の最終形をこの値に丸め込む。
 */
export const QWEN4_NON_THINKING_OUTPUT_CAP: TokenCount = 131_072;

/** Ordered regex patterns: most specific -> most general (first match wins). （順序付きの正規表現パターン: 具体的なもの → 一般的なものの順。最初に一致したものが採用される） */
// 【補足】入力コンテキストウィンドウのテーブル。`Array<[RegExp, TokenCount]>` はタプル（固定長・型付きの配列）の
// 配列で、[パターン, 上限] の組を表す。モデルカタログ（models.dev）に十分な値が無い場合のフォールバックに使う。
const PATTERNS: Array<[RegExp, TokenCount]> = [
  // -------------------
  // Google Gemini
  // Google の Gemini 系モデル
  // -------------------
  [/^gemini-3/, LIMITS['1m']], // Gemini 3.x (Pro, Flash, 3.1, etc.): 1M （Gemini 3.x（Pro、Flash、3.1 など）: 1M）
  [/^gemini-/, LIMITS['1m']], // Gemini fallback (1.5, 2.x): 1M （Gemini のフォールバック（1.5、2.x）: 1M）

  // -------------------
  // OpenAI
  // OpenAI のモデル
  // -------------------
  [/^gpt-5/, LIMITS['272k']], // GPT-5.x: 272K input (400K total - 128K output) （GPT-5.x: 入力は 272K（合計 400K から出力 128K を引いた値））
  [/^gpt-/, LIMITS['128k']], // GPT fallback (4o, 4.1, etc.): 128K （GPT のフォールバック（4o、4.1 など）: 128K）
  [/^o\d/, LIMITS['200k']], // o-series (o3, o4-mini, etc.): 200K （o シリーズ（o3、o4-mini など）: 200K）

  // -------------------
  // Anthropic Claude
  // Anthropic の Claude 系モデル
  // -------------------
  [CLAUDE_OPUS_EXTENDED, LIMITS['1m']], // Opus 4.6-4.8, Opus 5.x: 1M （Opus 4.6〜4.8 と Opus 5.x は 1M）
  [/^claude-/, LIMITS['200k']], // All Claude models: 200K （その他すべての Claude モデル: 200K）

  // -------------------
  // Alibaba / Qwen
  // Alibaba の Qwen 系モデル
  // -------------------
  // Commercial API models (1,000,000 context)
  // 商用 API モデル（コンテキスト 1,000,000）
  [/^qwen3-coder-plus/, LIMITS['1m']],
  [/^qwen3-coder-flash/, LIMITS['1m']],
  [/^qwen3\.\d/, LIMITS['1m']],
  // 1M is the forward default for the qwen4 generation, so qwen4.x releases
  // need no further code change. The catalog still wins once models.dev
  // publishes a qwen4 entry with a different window.
  // qwen4 世代では 1M を今後の既定値とするので、qwen4.x のリリースでコード変更は不要。
  // models.dev が異なるウィンドウの qwen4 エントリを公開すれば、そちら（カタログ）が優先される。
  [/^qwen4/, LIMITS['1m']],
  [/^qwen-plus-latest$/, LIMITS['1m']],
  [/^qwen-flash-latest$/, LIMITS['1m']],
  // Invite-only series aliases (`qwen-latest-series-invite-202610-m4`) name no
  // model generation the rows above key on and are absent from models.dev, so
  // they fell through to the 256K family row. The whole series is 1M; the
  // trailing hyphen keeps the prefix off ids that merely share its letters.
  // 招待制シリーズの別名（`qwen-latest-series-invite-202610-m4`）は、上の行がキーにしている
  // モデル世代を含まず models.dev にも無いため、256K のファミリー行に落ちていた。このシリーズは
  // すべて 1M である。末尾のハイフンにより、単に同じ文字で始まるだけの ID には一致しない。
  [/^qwen-latest-series-/, LIMITS['1m']],
  [/^coder-model$/, LIMITS['1m']],
  // Commercial API models (256K context)
  // 商用 API モデル（コンテキスト 256K）
  [/^qwen3-max/, LIMITS['256k']],
  // Open-source Qwen3 variants: 256K native
  // オープンソースの Qwen3 系: ネイティブで 256K
  [/^qwen3-coder-/, LIMITS['256k']],
  // Qwen fallback (VL, turbo, plus, 2.5, etc.): 256K
  // Qwen のフォールバック（VL、turbo、plus、2.5 など）: 256K
  [/^qwen/, LIMITS['256k']],

  // -------------------
  // DeepSeek
  // DeepSeek のモデル
  // -------------------
  // The official DeepSeek API serves V4 flash as `deepseek-flash` (the
  // `deepseek-v4.1-flash` spelling is DashScope's); both V4 names carry the
  // 1M window, so flash must not fall through to the 128K family rule.
  // DeepSeek 公式 API は V4 flash を `deepseek-flash` という名前で提供している
  // （`deepseek-v4.1-flash` という綴りは DashScope のもの）。どちらの V4 名も 1M ウィンドウを持つので、
  // flash が 128K のファミリー規則に落ちてはならない。
  [/^deepseek-(?:v4|flash)/, LIMITS['1m']], // DeepSeek V4 (flash, pro): 1M （DeepSeek V4（flash と pro）は 1M）
  [/^deepseek/, LIMITS['128k']],

  // -------------------
  // Zhipu GLM
  // Zhipu（智譜）の GLM 系モデル
  // -------------------
  // 1M context is the forward default for new GLM releases (GLM-5.2+, GLM-6.x,
  // and beyond) so they need no future code change. Confirmed 200K families
  // (GLM-5 / 5.0 / 5.1, GLM-4.x and older) are pinned explicitly first.
  // 新しい GLM のリリース（GLM-5.2 以降、GLM-6.x 以降）では 1M コンテキストを今後の既定値とし、
  // 将来のコード変更を不要にする。200K と確認済みのファミリー（GLM-5 / 5.0 / 5.1、GLM-4.x 以前）は
  // 先に明示的に固定する。
  [/^glm-5(\.[01])?(-|$)/, 202_752 as TokenCount], // GLM-5 / 5.0 / 5.1: 200K （GLM-5 / 5.0 / 5.1 は 200K）
  [/^glm-(?:[5-9]|\d{2,})/, LIMITS['1m']], // GLM-5.2+, 6.x..9.x, 10.x+: 1M （GLM-5.2 以降、6.x〜9.x、10.x 以降は 1M）
  [/^glm-/, 202_752 as TokenCount], // GLM <=4.x / non-numeric fallback: 200K （GLM 4.x 以前／数字以外のフォールバック: 200K）

  // -------------------
  // MiniMax
  // MiniMax のモデル
  // -------------------
  [/^minimax-m3/i, LIMITS['1m']], // MiniMax-M3: 1,000,000 （MiniMax-M3 は 1,000,000）
  [/^minimax-m2\.5/i, LIMITS['192k']], // MiniMax-M2.5: 196,608 （MiniMax-M2.5 は 196,608）
  [/^minimax-/i, LIMITS['200k']], // MiniMax fallback: 200K （MiniMax のフォールバック: 200K）

  // -------------------
  // Moonshot / Kimi
  // Moonshot の Kimi 系モデル
  // -------------------
  // Kimi K3's 256K variant shares the generation prefix but not its window,
  // so it is named before the 1M row (Kimi Code reports 262,144 for it).
  // Kimi K3 の 256K 版は世代の接頭辞は同じだがウィンドウは異なるので、1M の行より前に置く
  // （Kimi Code はこれを 262,144 と報告する）。
  [/^(?:kimi-)?k3-256k$/, LIMITS['256k']],
  // Kimi K3 generation: 1M, including Kimi Code's bare `k3.1-pro` aliases.
  // Kimi K3 世代: 1M。Kimi Code の素の `k3.1-pro` のような別名も含む。
  [KIMI_K3_GENERATION, LIMITS['1m']],
  [/^kimi-/, LIMITS['256k']], // Kimi fallback: 256K （Kimi のフォールバック: 256K）

  // -------------------
  // ByteDance Seed-OSS (512K)
  // ByteDance の Seed-OSS（512K）
  // -------------------
  [/^seed-oss/, LIMITS['512k']],
];

/**
 * Output token limit patterns for specific model families.
 * These patterns define the maximum number of tokens that can be generated
 * in a single response for specific models.
 *
 * 日本語
 * 特定のモデルファミリー向けの出力トークン上限パターン。
 * 各パターンは、そのモデルが 1 回の応答で生成できる最大トークン数を定める。
 */
const OUTPUT_PATTERNS: Array<[RegExp, TokenCount]> = [
  // Google Gemini
  // Google の Gemini 系モデル
  [/^gemini-4/, LIMITS['64k']], // Gemini 4.x: 64K （Gemini 4.x は 64K）
  [/^gemini-3/, LIMITS['64k']], // Gemini 3.x: 64K （Gemini 3.x は 64K）
  [/^gemini-/, LIMITS['8k']], // Gemini fallback: 8K （Gemini のフォールバック: 8K）

  // OpenAI
  // OpenAI のモデル
  [/^gpt-5/, LIMITS['128k']], // GPT-5.x: 128K （GPT-5.x は 128K）
  [/^gpt-/, LIMITS['16k']], // GPT fallback: 16K （GPT のフォールバック: 16K）
  [/^o\d/, LIMITS['128k']], // o-series: 128K （o シリーズ: 128K）

  // Anthropic Claude
  // Anthropic の Claude 系モデル
  [CLAUDE_OPUS_EXTENDED, 128_000 as TokenCount], // Opus 4.6-4.8, Opus 5.x: 128K （Opus 4.6〜4.8 と Opus 5.x は 128K）
  [/^claude-sonnet-4-6/, LIMITS['64k']], // Sonnet 4.6: 64K （Sonnet 4.6 は 64K）
  [/^claude-/, LIMITS['64k']], // Claude fallback: 64K （Claude のフォールバック: 64K）

  // Alibaba / Qwen
  // Alibaba の Qwen 系モデル
  [QWEN4_OUTPUT_EXTENDED, LIMITS['256k']], // qwen4-max: max_tokens caps CoT + answer (262,144 thinking) （qwen4-max: max_tokens は思考過程（CoT）＋回答の合計を制限する（思考時 262,144））
  [/^qwen3\.\d/, LIMITS['64k']],
  [/^coder-model$/, LIMITS['64k']],
  [/^qwen/, LIMITS['32k']], // Qwen fallback (VL, turbo, plus, etc.): 32K （Qwen のフォールバック（VL、turbo、plus など）: 32K）

  // DeepSeek
  // DeepSeek のモデル
  [/^deepseek-(?:v4|flash)/, LIMITS['384k']], // DeepSeek V4 (flash, pro): 384K （DeepSeek V4（flash と pro）は 384K）
  [/^deepseek-reasoner/, LIMITS['64k']],
  [/^deepseek-r1/, LIMITS['64k']],
  [/^deepseek-chat/, LIMITS['8k']],

  // Zhipu GLM
  // Zhipu（智譜）の GLM 系モデル
  [/^glm-5(?:\.\d+)?(?:-|$)/, LIMITS['128k']],
  [/^glm-4\.7/, LIMITS['16k']],

  // MiniMax
  // MiniMax のモデル
  [/^minimax-m2\.5/i, LIMITS['64k']],

  // Kimi
  // Kimi 系モデル
  [/^kimi-k3/, LIMITS['128k']], // Kimi K3: 128K default max output (up to 1M configurable) （Kimi K3: 既定の最大出力 128K（設定で最大 1M まで可））
  [/^kimi-k2\.5/, LIMITS['32k']],
];

/**
 * The curated output limit for a normalized id, from its own spelling or from
 * the other spelling of the same version. OUTPUT_PATTERNS is written against
 * one spelling while the catalog commits both, so a spelling no row names
 * would fall through to models.dev's unadjusted `output` and outrank the pin
 * on its own twin (`glm-4-7` sized requests at 131,072 while `/^glm-4\.7/`
 * caps `glm-4.7` at 16,384). The id's own row wins, so the twin only reaches
 * ids the alias pass added. `hasExplicitOutputLimit` reads the same rule, so a
 * curated limit is never served without also clamping an explicit request.
 *
 * 日本語
 * 正規化済み ID に対する、厳選した（curated）出力上限。ID 自身の綴りか、同じバージョンの別の綴りから求める。
 * OUTPUT_PATTERNS は一方の綴りに対して書かれているが、カタログは両方の綴りを登録しているため、
 * どの行にも書かれていない綴りは models.dev の未調整の `output` 値に落ち、自分の双子（twin）に対する
 * 固定値よりも優先されてしまう（`glm-4-7` は 131,072 でリクエストされる一方、`/^glm-4\.7/` は
 * `glm-4.7` を 16,384 に制限する）。ID 自身の行が優先されるので、双子の綴りが効くのは別名処理で
 * 追加された ID だけである。`hasExplicitOutputLimit` も同じ規則を読むので、厳選した上限が
 * 明示的なリクエストの丸め込みを伴わずに提供されることはない。
 *
 * 【補足】versionSpellingAlias()（models/model-catalog.ts）は 'glm-4.7' ⇔ 'glm-4-7' のように、
 * ドット区切りとハイフン区切りの版数表記を相互変換した別綴りを返す。
 */
function curatedOutputLimit(norm: string): TokenCount | undefined {
  const twin = versionSpellingAlias(norm);
  for (const spelling of twin === undefined ? [norm] : [norm, twin]) {
    for (const [regex, limit] of OUTPUT_PATTERNS) {
      if (regex.test(spelling)) {
        return limit;
      }
    }
  }
  return undefined;
}

// 【補足】上限探索の本体。手順:
//   1. モデル名を正規化し、モデルカタログ（models.dev 由来）を引く。見つからなければ元の綴りの別名でも引く
//   2. 入力（input）でカタログの context が MIN_AUTO_DETECTED_CONTEXT_WINDOW 以上ならそれを採用
//   3. 出力（output）なら厳選テーブル（OUTPUT_PATTERNS）を優先し、無ければカタログの output
//   4. 入力でカタログが使えなければ PATTERNS テーブルを上から照合
//   5. どれにも該当しなければ undefined（呼び出し側が既定値を使う）
function findTokenLimit(
  model: Model,
  type: TokenLimitType = 'input',
): TokenCount | undefined {
  const norm = normalize(model);
  let catalog = lookupModelCatalog(norm);
  if (!catalog) {
    // A terminal dotted version may be stripped as a suffix (deepseek-v3.1 ->
    // deepseek). Retry its original spelling's alias before normalizing so the
    // catalog's dashed entry remains reachable without changing normalization.
    // 末尾のドット区切り版数は接尾辞として除去されることがある（deepseek-v3.1 -> deepseek）。
    // 正規化の前に元の綴りの別名で再試行し、正規化処理を変えずにカタログのハイフン区切りの
    // エントリに到達できるようにする。
    const alias = versionSpellingAlias(model);
    const rawNorm = model.toLowerCase().replace(/^.*\//, '');
    if (alias && norm !== rawNorm) {
      catalog = lookupModelCatalog(normalize(alias));
    }
  }
  const fromCatalog = type === 'output' ? catalog?.output : catalog?.context;
  const usableCatalogContext =
    type === 'input' &&
    fromCatalog !== undefined &&
    fromCatalog >= MIN_AUTO_DETECTED_CONTEXT_WINDOW;
  if (usableCatalogContext) {
    return fromCatalog;
  }

  if (type === 'output') {
    return curatedOutputLimit(norm) ?? fromCatalog;
  }

  for (const [regex, limit] of PATTERNS) {
    if (regex.test(norm)) {
      return limit;
    }
  }

  return undefined;
}

/**
 * Whether a curated output limit caps explicit requests. Catalog-only limits
 * supply defaults, but must not clamp a user's endpoint-specific override.
 *
 * 日本語
 * 厳選した出力上限が明示的なリクエストを制限するかどうか。カタログ由来だけの上限は既定値の供給には使うが、
 * ユーザーがエンドポイント固有に設定した上書き値を制限してはならない。
 *
 * 【補足】呼び出し元: anthropicContentGenerator.ts、baseLlmClient.ts、
 * openaiContentGenerator/provider/default.ts、packages/cli/src/services/mod-model.ts。
 */
export function hasExplicitOutputLimit(model: Model): boolean {
  return curatedOutputLimit(normalize(model)) !== undefined;
}

// 【補足】既知の上限だけを返す（不明なら既定値で埋めずに undefined）。tokenLimit() との違いはそこだけ。
// 呼び出し元: packages/core/src/models/modelConfigResolver.ts など（「不明」と「既定値」を区別したい場面）。
export function knownTokenLimit(
  model: Model,
  type: TokenLimitType = 'input',
): TokenCount | undefined {
  return findTokenLimit(model, type);
}

/**
 * Return the token limit for a model string based on the specified type.
 *
 * This function determines the maximum number of tokens for either input context
 * or output generation based on the model and token type. It uses the same
 * normalization logic for consistency across both input and output limits.
 *
 * This function is primarily used during config initialization to auto-detect
 * token limits. After initialization, code should use contentGeneratorConfig.contextWindowSize
 * or contentGeneratorConfig.maxOutputTokens directly.
 *
 *
 * 日本語
 * 指定された種類に応じて、モデル名に対するトークン上限を返す。
 *
 * この関数は、モデルとトークンの種類から、入力コンテキストまたは出力生成の最大トークン数を決める。
 * 入力・出力のどちらの上限にも同じ正規化処理を使い、一貫性を保つ。
 *
 * 主に設定の初期化時にトークン上限を自動検出するために使われる。初期化後のコードは
 * contentGeneratorConfig.contextWindowSize や contentGeneratorConfig.maxOutputTokens を直接使うべきである。
 *
 * @param model - The model name to get the token limit for （トークン上限を求めるモデル名）
 * @param type - The type of token limit ('input' for context window, 'output' for generation) （上限の種類。'input' はコンテキストウィンドウ、'output' は生成）
 * @returns The maximum number of tokens allowed for this model and type （このモデルと種類で許される最大トークン数。不明なら既定値の 200K / 32K）
 */
export function tokenLimit(
  model: Model,
  type: TokenLimitType = 'input',
): TokenCount {
  return (
    knownTokenLimit(model, type) ??
    (type === 'output' ? DEFAULT_OUTPUT_TOKEN_LIMIT : DEFAULT_TOKEN_LIMIT)
  );
}

/**
 * The default (non-user-configured) output request for a model: its
 * advertised output limit, clipped to OUTPUT_TOKEN_CEILING. This is the one
 * place that policy lives — the send path and both provider layers call it
 * so a model advertising >64K output is clamped consistently everywhere.
 *
 * 日本語
 * モデルに対する既定（ユーザー未設定）の出力リクエスト量: 公表されている出力上限を
 * OUTPUT_TOKEN_CEILING で切り詰めた値。この方針を持つ唯一の場所であり、送信経路と両プロバイダー層が
 * これを呼ぶので、64K 超の出力を公表するモデルもどこでも一貫して丸め込まれる。
 *
 * 【補足】例外として Opus 4.6 以降（CLAUDE_OPUS_EXTENDED）と qwen4-max（QWEN4_OUTPUT_EXTENDED）は切り詰めない。
 * 呼び出し元: llm-chat.ts、baseLlmClient.ts、anthropicContentGenerator.ts、managed-runtime/managed-side-query.ts。
 */
export function defaultOutputCeiling(model: Model): TokenCount {
  const outputLimit = tokenLimit(model, 'output');
  const normalized = normalize(model);
  if (
    CLAUDE_OPUS_EXTENDED.test(normalized) ||
    QWEN4_OUTPUT_EXTENDED.test(normalized)
  ) {
    return outputLimit;
  }
  return Math.min(outputLimit, OUTPUT_TOKEN_CEILING);
}

/**
 * Reconcile a user-configured `max_tokens` (from samplingParams) with the
 * send path's window-clamped request value: the smaller wins, so a user's
 * explicit ceiling is honored while never overriding the window clamp
 * upward. Returns undefined when the two can't be reconciled (either side
 * absent), leaving each provider to apply its own fallback — the shared
 * invariant ("user max_tokens is a ceiling, not an escape hatch") stays in
 * one place so a new provider can't silently reopen it.
 *
 * 日本語
 * ユーザーが設定した `max_tokens`（samplingParams 由来）と、送信経路でウィンドウに合わせて丸め込んだ
 * リクエスト値とを調停する: 小さい方を採用するので、ユーザーの明示的な上限は尊重されつつ、
 * ウィンドウによる丸め込みを上方向に上書きすることは決してない。どちらか一方が無く調停できない場合は
 * undefined を返し、各プロバイダーにそれぞれのフォールバックを任せる — 共通の不変条件
 * （「ユーザーの max_tokens は上限であって抜け道ではない」）を一箇所に保ち、新しいプロバイダーが
 * 黙ってそれを破れないようにしている。
 *
 * 【補足】呼び出し元: anthropicContentGenerator.ts、openaiContentGenerator/pipeline.ts、
 * openaiResponsesContentGenerator/responses-pipeline.ts。
 */
export function reconcileMaxTokens(
  configMaxTokens: number | null | undefined,
  requestMaxTokens: number | null | undefined,
): number | undefined {
  if (
    typeof configMaxTokens === 'number' &&
    typeof requestMaxTokens === 'number'
  ) {
    return Math.min(configMaxTokens, requestMaxTokens);
  }
  return undefined;
}
