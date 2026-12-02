/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定 `general.displayLanguage`（'zh-CN' | 'en'）が指定されたとき、
// アシスタントの応答（AssistantMessage）や思考（Thinking）の表示行を、小型モデル（'haiku' 指定）で
// 指定言語に翻訳して「表示だけ」差し替える組み込み Mod 機能。会話履歴（LLM に送る内容）は変えない。
// - 呼び出し元: services/mod-session.ts の行描画処理が translateDisplayText() を呼ぶ。
//   modsWanted() は llm.tsx / ui/opentui/start-opentui-ui.tsx / services/interactive-mod-session.ts /
//   acp-integration/session/Session.ts などが Mod セッションを起動するかの判定に使う。
// - 安全策: 翻訳でコードブロック・インラインコード・URL・リンク先が 1 文字でも変わったら翻訳を破棄し、
//   原文のまま表示する（表示中のコードをコピーされるため、改変されたコードを見せないことが重要）。
// - 失敗時はすべて undefined を返し、呼び出し側は原文を表示し続ける。
import { isDeepStrictEqual } from 'node:util';
import type {
  ModModelCompleteInput,
  ModModelCompleteResult,
} from '@qwen-code/qwen-code-core/mods/types.js';
import type {
  ModRenderSite,
  ModRenderSurface,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../config/settings.js';

export type DisplayTranslationTarget = 'zh-CN' | 'en';

// 【補足】SITES: 翻訳対象の描画箇所。LANGUAGES: プロンプトに入れる言語名。
// END: 応答の末尾に必ず付けさせる終端マーカー（これが無ければ途中で切れた応答とみなして破棄する）。
// TRUNCATED: Mod 用に入力が切り詰められたことを示す文字列（応答に含まれていたら不完全とみなす）。
// simplifiedChineseConverter: 繁体字→簡体字変換器（opencc-js）の遅延ロード結果をキャッシュする。
const logger = createDebugLogger('MODS');
const SITES: readonly ModRenderSite[] = ['AssistantMessage', 'Thinking'];
const LANGUAGES = { 'zh-CN': 'Simplified Chinese', en: 'English' };
const END = '\n[QWEN_DISPLAY_END]';
const TRUNCATED = '\n[... truncated for Mods ...]\n';
let simplifiedChineseConverter: Promise<(text: string) => string> | undefined;

/** The language `general.displayLanguage` shows replies in, if any. （`general.displayLanguage` で応答を表示する言語。未設定・未対応なら undefined） */
export function displayTranslationTarget(
  settings: LoadedSettings,
): DisplayTranslationTarget | undefined {
  const value = settings.merged.general?.displayLanguage;
  return value === 'zh-CN' || value === 'en' ? value : undefined;
}

/** Whether a host drawing `sites` draws a row the translation rewrites. （`sites` を描画するホストが、翻訳で書き換える行を描画するかどうか） */
export function drawsTranslatedRows(sites: readonly ModRenderSite[]): boolean {
  return sites.some((site) => SITES.includes(site));
}

// 【補足】Markdown を構文解析（CommonMark/GFM の AST）し、翻訳前後で比較するための情報を抽出する。
// 戻り値:
// - prose: 通常テキストを連結したもの（翻訳が必要かの判定用）
// - code: コードフェンスと、インラインコード・数式・HTML・リンク URL などの「変わってはいけない要素」（ソート済み）
// - referenceTargets: 参照リンク [text][id] の id → URL の対応
// - punctuationOffsets: 裸の URL 直後の CJK 句読点が URL に取り込まれてしまった位置（後で空白を挿入して分離する）
// 依存モジュールは動的 import（`await import(...)`）で必要時にだけ読み込み、起動コストを抑えている。
async function inspectMarkdown(text: string) {
  const [{ parseMarkdown, walkMarkdown }, { BARE_URL_BREAK_CHARACTERS }] =
    await Promise.all([
      import('../ui/utils/export/markdown-document-policy.js'),
      import('../ui/utils/osc8.js'),
    ]);
  const root = parseMarkdown(text);
  if (!root) return undefined;
  const cjkPunctuation = new RegExp(
    String.raw`(?=[${BARE_URL_BREAK_CHARACTERS}])\p{P}`,
    'u',
  );
  const words: string[] = [];
  const fences: Array<{
    value?: string;
    lang?: string | null;
    meta?: string | null;
  }> = [];
  // Translation may reorder spans and links, but must keep each one.
  // 翻訳でスパンやリンクの順序が変わるのは構わないが、それぞれを保持していなければならない。
  // 【補足】順序の変化を許すため、比較前に spans をソートしている（return 文の spans.sort()）。
  const spans: string[] = [];
  const definitions = new Map<string, string>();
  const references: Array<{ kind: 'link' | 'image'; identifier: string }> = [];
  const punctuationOffsets: number[] = [];
  walkMarkdown(root, (node) => {
    const { type, value, lang, meta, url, identifier, children, position } =
      node;
    if (type === 'text' && value) words.push(value);
    else if (type === 'code') fences.push({ value, lang, meta });
    else if (type === 'inlineCode') spans.push(`code:${value}`);
    else if (type === 'math' || type === 'inlineMath' || type === 'html')
      spans.push(`${type}:${value}`);
    else if (type === 'linkReference' || type === 'imageReference') {
      if (identifier) {
        references.push({
          kind: type === 'linkReference' ? 'link' : 'image',
          identifier,
        });
      }
    } else if (url !== undefined) {
      if (type === 'definition' && identifier && !definitions.has(identifier)) {
        // CommonMark uses the first definition for an identifier.
        // CommonMark では、同じ識別子に対しては最初の定義が使われる。
        definitions.set(identifier, url);
      }
      // CJK punctuation after a bare URL parses as part of it.
      // 裸の URL の直後にある CJK の句読点は、URL の一部として解析されてしまう。
      // 【補足】例: 「https://example.com。」の「。」が URL に含まれる。中国語に翻訳すると句読点が増えるため、
      // URL 比較では末尾の句読点を除いた値を使い、その位置を punctuationOffsets に記録する。
      let kept = url;
      const start = position?.start.offset;
      const end = position?.end.offset;
      if (
        type === 'link' &&
        start !== undefined &&
        end !== undefined &&
        children?.length === 1 &&
        children[0].type === 'text'
      ) {
        const raw = text.slice(start, end);
        if (
          raw === children[0].value &&
          [raw, `mailto:${raw}`, `http://${raw}`].includes(url)
        ) {
          let urlEnd = url.length;
          while (cjkPunctuation.test(url.charAt(urlEnd - 1))) urlEnd--;
          if (urlEnd < url.length) {
            kept = url.slice(0, urlEnd);
            punctuationOffsets.push(end - (url.length - urlEnd));
          }
        }
      }
      spans.push(`${type}:${kept}`);
    }
  });
  const referenceTargets = new Map<string, string>();
  for (const { kind, identifier } of references) {
    const url = definitions.get(identifier);
    if (url !== undefined) {
      referenceTargets.set(identifier, url);
      spans.push(`${kind}:${url}`);
    }
  }
  return {
    prose: words.join(' '),
    code: { fences, spans: spans.sort() },
    referenceTargets,
    punctuationOffsets,
  };
}

// 【補足】inspectMarkdown の戻り値型を関数から逆算する（ReturnType で戻り値型 → Awaited で Promise を剥がす
// → NonNullable で undefined を除く）。Java と違い、明示的な型宣言なしに推論結果を型として再利用できる。
type MarkdownInspection = NonNullable<
  Awaited<ReturnType<typeof inspectMarkdown>>
>;

// 【補足】翻訳結果（candidate）が原文（original）のコード要素を完全に保っているかを判定する。
// 戻り値の `candidate is MarkdownInspection` は型ガードで、true のとき呼び出し側で candidate が非 undefined と確定する。
function preservesMarkdown(
  original: MarkdownInspection,
  candidate: MarkdownInspection | undefined,
): candidate is MarkdownInspection {
  if (!candidate || !isDeepStrictEqual(original.code, candidate.code))
    return false;
  // Reordering links is fine, but a retained identifier must still point to
  // the same destination even when both URLs still appear in the reply.
  // リンクの並べ替えは構わないが、残っている識別子は、応答中に両方の URL がまだ現れている場合でも、
  // 同じリンク先を指していなければならない（識別子と URL の対応の入れ替わりを検出する）。
  for (const [identifier, url] of candidate.referenceTargets) {
    if ((original.referenceTargets.get(identifier) ?? url) !== url)
      return false;
  }
  return true;
}

// 【補足】ターミナル（Ink による描画）向けの追加比較関数を作る。CommonMark の解析とは別に、Ink の独自
// Markdown 描画が認識するコードフェンス・リンク URL・OSC 8 ハイパーリンク先を抽出する関数を返す。
// 翻訳前後でこれらが一致しなければ翻訳を破棄する（CommonMark では段落扱いでも Ink はコードとして描く場合があるため）。
// linkTargets は visual=false/true の 2 通りで抽出し、どちらの描画モードでもリンク先が変わらないことを確認する。
async function terminalMarkdown() {
  const [
    { getFencedCodeBlocks },
    { mergeInlineMathMatches },
    { parseInkMarkdownBlocks },
    {
      INK_INLINE_MARKDOWN_PATTERN,
      MD_LINK_PATTERN,
      MD_LINK_CAPTURE,
      isSafeOscScheme,
      sanitizeForOsc,
      shouldWrapMarkdownLink,
      trimTrailingUrlPunctuation,
    },
  ] = await Promise.all([
    import('../ui/utils/markdown-utilities.js'),
    import('../ui/utils/inline-math.js'),
    import('../ui/utils/ink-markdown-blocks.js'),
    import('../ui/utils/osc8.js'),
  ]);
  const link = new RegExp(MD_LINK_PATTERN, 'g');
  const markup = new RegExp(INK_INLINE_MARKDOWN_PATTERN, 'g');
  const inkLinkTargets = (text: string, visual: boolean) => {
    const targets: string[] = [];
    for (const block of parseInkMarkdownBlocks(text.split(/\r?\n/), visual)) {
      const fragments =
        block.kind === 'table'
          ? [...block.headers, ...block.rows.flat()]
          : 'text' in block
            ? [block.text]
            : [];
      for (const fragment of fragments) {
        for (const token of mergeInlineMathMatches(fragment, markup, visual)) {
          if (token.kind !== 'markup') continue;
          const [value] = token.match;
          const linkUrl = MD_LINK_CAPTURE.exec(value)?.[2];
          if (linkUrl && shouldWrapMarkdownLink(linkUrl, true)) {
            targets.push(sanitizeForOsc(linkUrl));
          } else if (
            value.startsWith('https://') ||
            value.startsWith('http://')
          ) {
            const end = (token.match.index ?? 0) + value.length;
            const url = trimTrailingUrlPunctuation(value, fragment[end]);
            if (isSafeOscScheme(url)) targets.push(sanitizeForOsc(url));
          }
        }
      }
    }
    return targets.sort();
  };
  return (text: string) => ({
    fences: getFencedCodeBlocks(text),
    urls: Array.from(
      text.matchAll(link),
      ([token]) => token.match(MD_LINK_CAPTURE)?.[2],
    ).sort(),
    linkTargets: [inkLinkTargets(text, false), inkLinkTargets(text, true)],
  });
}

// 【補足】翻訳が必要か（＝現在の文章がターゲット言語でないか）を文字種から判定する。手順:
// 1. 文字（Letter）が 1 つも無ければ不要。
// 2. 漢字・ラテン文字以外の文字（例: かな、ハングル、キリル文字）を含めば必要。
// 3. 漢字の数 ≥ ラテン単語の数なら「中国語」とみなす。target=en なら中国語のとき必要。
// 4. target=zh-CN で中国語でなければ必要。中国語なら、繁体字→簡体字変換で文字が変わる（＝繁体字を含む）ときだけ必要。
// `\p{Script=Han}` などは Unicode プロパティエスケープ（u フラグが必要）。
async function needsTranslation(
  prose: string,
  target: DisplayTranslationTarget,
): Promise<boolean> {
  if (!/\p{Letter}/u.test(prose)) return false;
  if (/[^\p{Script=Han}\p{Script=Latin}\P{Letter}]/u.test(prose)) return true;
  const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latinWords = prose.match(/\p{Script=Latin}+/gu)?.length ?? 0;
  const chinese = han >= latinWords;
  if (target === 'en') return chinese;
  if (!chinese) return true;
  // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子。変換器のロードを初回の 1 回に限定する。
  simplifiedChineseConverter ??= import('opencc-js/t2cn').then(
    ({ Converter }) => Converter({ from: 't', to: 'cn' }),
  );
  const toSimplifiedChinese = await simplifiedChineseConverter;
  return toSimplifiedChinese(prose) !== prose;
}

/** Translates a display row, leaving the original in place on failure. （表示行を翻訳する。失敗時は原文をそのまま残す） */
// 【補足】処理の流れ:
// 1. 原文を解析し、翻訳不要（既にターゲット言語）なら undefined。
// 2. complete()（Mod 用のモデル呼び出し。mod-session.ts が mod-model.ts の completeModModel を包んで渡す）で翻訳を依頼する。
//    システムプロンプトで Markdown 構造・コード・パス・URL を変えないよう指示し、末尾に END マーカーを付けさせる。
// 3. END が無い・TRUNCATED を含む・空の応答は不完全として破棄。
// 4. 翻訳文を再解析し、コード要素が原文と一致しなければ破棄（ターミナル向けは Ink 描画基準でも比較）。
// 5. デスクトップ等（非ターミナル）では、URL 直後の CJK 句読点の前に空白を入れて URL から切り離し、
//    それで別の不整合が生じないことを再確認してから返す。
// 各 await の後で signal.aborted を確認し、中断（行が不要になった等）されたら即座に undefined を返す。
// 戻り値 undefined は「翻訳しない（原文表示）」の意味。
export async function translateDisplayText(
  original: string,
  target: DisplayTranslationTarget,
  complete: (
    input: ModModelCompleteInput,
    signal: AbortSignal,
  ) => Promise<ModModelCompleteResult>,
  signal: AbortSignal,
  surface: ModRenderSurface = 'desktop',
): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  try {
    const source = await inspectMarkdown(original);
    if (!source || !(await needsTranslation(source.prose, target))) {
      return undefined;
    }
    if (signal.aborted) return undefined;

    const result = await complete(
      {
        model: 'haiku',
        system:
          `Translate the Markdown the user sends into ${LANGUAGES[target]}. ` +
          'Keep its Markdown structure, code blocks, inline code, file paths, URLs, ' +
          'commands and identifiers unchanged. Reply with only the full translation, ' +
          `followed by this exact line:${END}`,
        prompt: original,
        maxTokens: 8192,
        timeoutMs: 25_000,
      },
      signal,
    );
    if (signal.aborted) return undefined;
    const answer = result.isAnswered
      ? result.text.replace(/\r/g, '').trimEnd()
      : '';
    const whole = answer.endsWith(END) && !answer.includes(TRUNCATED);
    const text = whole ? answer.slice(0, -END.length) : '';
    if (!text.trim()) {
      logger.debug(
        `Left untranslated: ${!result.isAnswered ? result.reason : whole ? 'empty answer' : 'incomplete answer'}`,
      );
      return undefined;
    }
    // The Web Shell copies the displayed code. Ink also draws fences that
    // CommonMark treats as part of a paragraph, and links that CommonMark
    // treats as escaped text or raw HTML.
    //
    // 日本語
    // Web Shell は表示されているコードをコピーする。また Ink は、CommonMark では段落の一部として扱われる
    // フェンスや、CommonMark ではエスケープされたテキストや生の HTML として扱われるリンクも描画する。
    // （そのため CommonMark 基準の比較に加え、ターミナルでは Ink 基準の比較も行う。）
    const translated = await inspectMarkdown(text);
    const terminal =
      surface === 'terminal' ? await terminalMarkdown() : undefined;
    if (
      !preservesMarkdown(source, translated) ||
      (terminal && !isDeepStrictEqual(terminal(original), terminal(text)))
    ) {
      logger.debug('Left untranslated: code changed');
      return undefined;
    }
    if (signal.aborted) return undefined;
    if (surface === 'terminal' || !translated.punctuationOffsets.length)
      return text;

    const parts: string[] = [];
    let start = 0;
    for (const offset of translated.punctuationOffsets) {
      parts.push(text.slice(start, offset));
      start = offset;
    }
    parts.push(text.slice(start));
    const separated = parts.join(' ');
    // Adding a delimiter can make GFM drop adjacent ASCII URL characters too.
    // 区切り（空白）を追加すると、GFM が隣接する ASCII の URL 文字まで落としてしまうことがある。
    // 【補足】そのため空白挿入後の文章をもう一度解析し、コード要素が保たれ、取り込まれた句読点が残っていない
    // 場合だけ採用する。
    const displayed = await inspectMarkdown(separated);
    return !signal.aborted &&
      preservesMarkdown(translated, displayed) &&
      !displayed.punctuationOffsets.length
      ? separated
      : undefined;
  } catch (error) {
    logger.debug(`Left untranslated: ${String(error)}`);
    return undefined;
  }
}

/**
 * Whether a session that draws rows starts its Mods: the installed ones, the
 * built-in translation, or both.
 *
 * 日本語
 * 行を描画するセッションが Mod を起動するかどうか: インストール済みの Mod、組み込みの翻訳、またはその両方。
 * 【補足】experimental.mods が true か、displayLanguage が有効な値なら true。
 */
export function modsWanted(settings: LoadedSettings): boolean {
  return (
    settings.merged.experimental?.mods === true ||
    displayTranslationTarget(settings) !== undefined
  );
}
