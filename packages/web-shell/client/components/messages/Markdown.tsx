// 【補足】このファイルの役割: Web Shell 全体で使う Markdown 描画コンポーネント `Markdown` と、その部品
// （コードブロックの構文ハイライト、Mermaid 図、表、脚注、リンク/画像の安全性チェック）を提供する。
// - 描画は react-markdown（Markdown → React 要素）+ remark/rehype プラグイン（GFM 表・数式 KaTeX・
//   日中韓テキスト対応・脚注カード）で行う。チャートは ./MarkdownChartRenderer.tsx に委ねる。
// - ストリーミング中は高コストな処理（Shiki ハイライト・Mermaid 描画）を遅延し、長大なストリームは
//   素のテキスト表示にして再パースのコストを抑える。
// - LLM 出力は信頼できない入力なので、リンク/画像 URL のスキームを isSafeHref / isSafeImageSrc で制限する
//   （XSS 対策）。これらは AtMentionPanel.tsx・ChatEditor.tsx・channels/*.tsx などからも使われる。
// - 呼び出し元: AssistantMessage.tsx、ModAssistantMessage.tsx、ThinkingBody.tsx、workflows/WorkflowRunsPage.tsx など多数。
import {
  createContext,
  createElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ComponentProps,
} from 'react';
import { useTheme } from '../../themeContext';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import type { Components, Options, ExtraProps } from 'react-markdown';
import { isMarkdownFenceClosed } from '@datafe-open/markdown-chart';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import {
  getCachedHtml,
  getCodeHighlighter,
  highlightToHtmlSync,
  isTooLargeToHighlight,
} from './codeHighlighter';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import {
  useWebShellCustomization,
  type MarkdownTableMode,
  type MarkdownContentSource,
} from '../../customization';
import { ErrorBoundary } from '../ErrorBoundary';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import { FootnoteSection, FootnoteSup } from './FootnoteCard';
import { rehypeFootnoteCards } from './rehype-footnote-cards';
import { openSessionLink } from './session-link';
import {
  DEFAULT_WEB_SHELL_MARKDOWN_CHART,
  WebShellMarkdownChartProvider,
  createWebShellMarkdownChartPre,
} from './MarkdownChartRenderer';
import styles from './Markdown.module.css';

// 【補足】content: 描画する Markdown 文字列。source: 内容の出所（assistant / thinking 等。カスタマイズや
// チャート描画の可否判定に使う）。tableMode: 表の描画方式（拡張表 or 素の表）。
interface MarkdownProps {
  content: string;
  source?: MarkdownContentSource;
  /**
   * True while the message is still streaming in. Used to defer expensive,
   * per-chunk rendering (Mermaid diagrams and Shiki syntax highlighting) until
   * the content settles, avoiding flicker and wasted re-tokenization.
   *
   * 日本語
   * メッセージがまだストリーミング中なら true。高コストなチャンクごとの描画（Mermaid 図と Shiki の
   * 構文ハイライト）を内容が落ち着くまで遅らせ、ちらつきや無駄な再トークン化を避けるために使う。
   */
  isStreaming?: boolean;
  tableMode?: MarkdownTableMode;
}

// Keep the cost of repeatedly parsing a growing stream bounded. Short streams
// retain live Markdown; large ones settle into full Markdown once at the end.
// 伸び続けるストリームを繰り返しパースするコストを一定に抑える。短いストリームはリアルタイムの
// Markdown 表示を保ち、大きいものは最後に一度だけ完全な Markdown として確定させる。
const STREAMING_MARKDOWN_PARSE_LIMIT = 32_000;

// 【補足】構文ハイライト（Shiki）を行う言語 ID の一覧。ここに無い言語は 'text'（ハイライト無し）になる。
const SUPPORTED_LANGUAGES = new Set([
  'javascript',
  'typescript',
  'python',
  'rust',
  'go',
  'java',
  'c',
  'cpp',
  'csharp',
  'fsharp',
  'ruby',
  'php',
  'swift',
  'kotlin',
  'scala',
  // `shell` and `zsh` are intentionally absent: LANGUAGE_ALIASES maps them to
  // `bash`, which resolveFenceLanguage applies before this membership check.
  // `shell` と `zsh` は意図的に含めていない。LANGUAGE_ALIASES がそれらを `bash` に対応付け、
  // resolveFenceLanguage はこの所属チェックの前にその変換を適用するため。
  'bash',
  'fish',
  'powershell',
  'sql',
  'html',
  'css',
  'scss',
  'json',
  'yaml',
  'toml',
  'xml',
  'markdown',
  'dockerfile',
  'graphql',
  'lua',
  'r',
  'matlab',
  'perl',
  'haskell',
  'elixir',
  'erlang',
  'clojure',
  'dart',
  'vue',
  'svelte',
  'astro',
  'tsx',
  'jsx',
  'diff',
]);

// Common fence aliases → Shiki's canonical language id. This keeps shorthand
// tags like ```ts and punctuation tags like ```c++ highlighted under the
// language ids Shiki actually supports.
// よく使われるコードフェンスの別名 → Shiki の正式な言語 ID。これにより ```ts のような省略形や ```c++ の
// ような記号入りの指定でも、Shiki が実際にサポートする言語 ID でハイライトされる。
const LANGUAGE_ALIASES: Record<string, string> = {
  'c++': 'cpp',
  'c#': 'csharp',
  'f#': 'fsharp',
  ts: 'typescript',
  js: 'javascript',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  kt: 'kotlin',
  cs: 'csharp',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  yml: 'yaml',
  md: 'markdown',
  golang: 'go',
  ps1: 'powershell',
  docker: 'dockerfile',
};

export interface ResolvedFenceLanguage {
  /** What the user typed, in its original case, shown in the code-block header. （ユーザーが書いたままの大文字小文字の言語名。コードブロックのヘッダーに表示する） */
  label: string;
  /** Canonical language id (aliases resolved); also used to detect mermaid. （別名を解決した正式な言語 ID。mermaid の判定にも使う） */
  lang: string;
  /** A supported Shiki language id, or 'text' when unsupported (no highlight). （Shiki がサポートする言語 ID。未サポートなら 'text'（ハイライト無し）） */
  resolvedLang: string;
}

// 【補足】コードフェンスの言語指定（```の後ろの文字列）を、表示ラベル・正式 ID・ハイライト用 ID に分解する。
export function resolveFenceLanguage(
  rawLang: string | undefined,
): ResolvedFenceLanguage {
  const normalized = (rawLang || '').toLowerCase();
  // `Object.hasOwn` guard: a bracket read like `LANGUAGE_ALIASES['__proto__']`
  // would otherwise return an inherited prototype value (an object/function),
  // violating the `lang: string` contract.
  // `Object.hasOwn` によるガード: `LANGUAGE_ALIASES['__proto__']` のようなブラケット読み取りは、
  // そうしないと継承されたプロトタイプの値（オブジェクトや関数）を返してしまい、`lang: string` の
  // 契約に違反するため。
  const lang = Object.hasOwn(LANGUAGE_ALIASES, normalized)
    ? LANGUAGE_ALIASES[normalized]
    : normalized;
  const resolvedLang = SUPPORTED_LANGUAGES.has(lang) ? lang : 'text';
  // Header label preserves the original case (` ```TypeScript ` shows
  // "TypeScript", not "typescript"); alias resolution uses the lowercased form.
  // ヘッダーのラベルは元の大文字小文字を保つ（` ```TypeScript ` は "typescript" ではなく "TypeScript" と
  // 表示）。別名の解決には小文字化した形を使う。
  return { label: (rawLang || '').trim() || 'text', lang, resolvedLang };
}

// 【補足】安全とみなす URL の正規表現。リンクは http/https/mailto のみ。画像の data URI は限られた
// ラスター形式の base64 のみ（SVG は内部にスクリプトを含められるため除外）。ドキュメント書き出し用は
// さらに厳格で、base64 文字列全体が正しい形式であることまで確認する。
const SAFE_HREF_SCHEMES = /^(https?:|mailto:)/i;
const SAFE_IMAGE_DATA_URI = /^data:image\/(png|jpeg|gif|webp|bmp);base64,/i;
const SAFE_DOCUMENT_IMAGE_DATA_URI =
  /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]*={0,2}$/i;

// 【補足】リンク URL が安全か。ページ内アンカー（#）、同一オリジンの絶対パス（/ 始まり。ただし
// プロトコル相対 // は除外）、http/https/mailto を許可。javascript: などは拒否される。
export function isSafeHref(url: string | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return SAFE_HREF_SCHEMES.test(trimmed);
}

// 【補足】画像 URL が安全か。documentMode（HTML 書き出し）では埋め込み data URI だけを許可する
// （外部 URL を読み込ませないため【推測】）。通常は isSafeHref の条件に加えて画像の data URI を許可。
export function isSafeImageSrc(
  url: string | undefined,
  documentMode = false,
): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (documentMode) return SAFE_DOCUMENT_IMAGE_DATA_URI.test(trimmed);
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  if (SAFE_IMAGE_DATA_URI.test(trimmed)) return true;
  return SAFE_HREF_SCHEMES.test(trimmed);
}

// Track last initialized theme to avoid redundant mermaid.initialize() calls.
// mermaid.initialize() is idempotent but runs per-block; with N diagrams in a
// transcript this saves N-1 redundant calls per render cycle.
// 最後に初期化したテーマを記録し、冗長な mermaid.initialize() 呼び出しを避ける。
// mermaid.initialize() は冪等だがブロックごとに実行されるため、トランスクリプトに N 個の図があると、
// 描画サイクルごとに N-1 回の冗長な呼び出しを節約できる。
// 【補足】mermaidRenderQueue: Mermaid の描画を 1 件ずつ直列化するための Promise チェーン（Mermaid は
// グローバル設定を共有するため並行描画に弱い【推測】）。MAX_MERMAID_* は信頼できない図による負荷を
// 抑える上限（文字数・辺の数・描画時間）。
let lastMermaidConfigKey: string | undefined;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidRenderId = 0;
const MAX_MERMAID_TEXT_CHARS = 50_000;
const MAX_MERMAID_EDGES = 500;
const MERMAID_RENDER_TIMEOUT_MS = 10_000;
// Must match `.mermaidZoomWrapper`'s padding in Markdown.module.css: the canvas
// height is set from the diagram's own height plus this both sides.
// Markdown.module.css の `.mermaidZoomWrapper` の padding と一致させること。キャンバスの高さは、
// 図自身の高さにこの値を上下両方に足して設定される。
const MERMAID_CANVAS_PADDING_PX = 16;

// 【補足】Mermaid 図（```mermaid）を SVG に描画して表示するコンポーネント。図/コードの表示切替、
// コピー、ズーム（0.5〜3 倍）、ドラッグでのパン（スクロール位置の移動）を提供する。
function MermaidBlock({ code }: { code: string }) {
  const { t } = useI18n();
  const appTheme = useTheme();
  // Document mode no longer reaches this component: since #11091 CodeBlock
  // renders a mermaid fence as a plain <pre> there, so the export bundle can
  // drop mermaid entirely. The render limits below were never about the export
  // format though — they are about rendering a transcript the viewer did not
  // author and cannot interrupt, which is equally true of readonly replay.
  // ドキュメントモードはもうこのコンポーネントに到達しない: #11091 以降、CodeBlock はそこでは mermaid の
  // フェンスを素の <pre> として描画するので、書き出しバンドルから mermaid を丸ごと除ける。ただし下の
  // 描画上限は、もともと書き出し形式のためのものではない — 閲覧者が書いておらず中断もできない
  // トランスクリプトを描画するためのものであり、それは読み取り専用の再生でも同様に当てはまる。
  const untrustedMode = useTranscriptRenderMode() !== 'interactive';
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'diagram' | 'code'>('diagram');
  const [copied, flashCopied] = useCopiedFlash();
  const [zoom, setZoom] = useState(1);
  const [isDragging, setIsDragging] = useState(false);
  // The canvas is the viewport: panning moves its scroll position, so a drag
  // and the scrollbar are one mechanism, and the reachable range is the one the
  // browser already reports for the scaled diagram.
  // キャンバスがビューポートである: パンはそのスクロール位置を動かすので、ドラッグとスクロールバーは
  // 同じ仕組みになり、到達可能な範囲はブラウザが拡大縮小後の図について既に報告している範囲になる。
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [isPanned, setIsPanned] = useState(false);
  // Whether the diagram reaches past the canvas, i.e. whether dragging it has
  // anywhere to go.
  // 図がキャンバスをはみ出しているか、つまりドラッグで動かせる余地があるか。
  const [canPan, setCanPan] = useState(false);
  // The box the zoom scales, and the height the canvas is held at so that
  // zooming never reflows the transcript. Both are read off the rendered svg.
  // ズームが拡大縮小する箱と、ズームでトランスクリプトが再レイアウトされないようキャンバスを固定する
  // 高さ。どちらも描画済みの svg から読み取る。
  const [diagramBox, setDiagramBox] = useState<{
    stageWidth: number;
    canvasHeight: number;
  } | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    startLeft: number;
    startTop: number;
  } | null>(null);
  const mermaidTheme = appTheme === 'light' ? 'default' : 'dark';

  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.25;

  const handleZoomIn = () => {
    setZoom((z) => Math.min(ZOOM_MAX, Math.round((z + ZOOM_STEP) * 100) / 100));
  };
  const handleZoomOut = () => {
    setZoom((z) => Math.max(ZOOM_MIN, Math.round((z - ZOOM_STEP) * 100) / 100));
  };
  const resetZoomAndPan = useCallback(() => {
    dragRef.current = null;
    setIsDragging(false);
    setZoom(1);
    const viewport = viewportRef.current;
    if (viewport) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
    setIsPanned(false);
  }, []);

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    e.preventDefault();
    setIsDragging(true);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      startLeft: viewport.scrollLeft,
      startTop: viewport.scrollTop,
    };
  }, []);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const { scrollLeft, scrollTop } = e.currentTarget;
    setIsPanned(scrollLeft !== 0 || scrollTop !== 0);
  }, []);

  const syncViewport = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    setCanPan(
      viewport.scrollWidth > viewport.clientWidth ||
        viewport.scrollHeight > viewport.clientHeight,
    );
    setIsPanned(viewport.scrollLeft !== 0 || viewport.scrollTop !== 0);
  }, []);

  // Mermaid sizes every diagram it renders in a `viewBox`, and that is the size
  // it designed: the box the zoom scales, and the height the canvas keeps.
  // Outside `flowchart` — where this component asks for `useMaxWidth: false` —
  // mermaid also marks the svg `width="100%"`, so those diagrams shrink to the
  // canvas instead of sitting at their design size. Measuring them here is what
  // keeps both cases working: a `fit-content` box cannot resolve that percentage
  // and falls back to the 300x150 default object size.
  // Mermaid は描画するすべての図に `viewBox` でサイズを付け、それが設計上のサイズになる: ズームが拡大
  // 縮小する箱であり、キャンバスが保つ高さでもある。`flowchart` 以外では — このコンポーネントは
  // flowchart に `useMaxWidth: false` を要求している — mermaid は svg に `width="100%"` も付けるので、
  // それらの図は設計サイズではなくキャンバスに合わせて縮む。ここで計測することで両方のケースが動く:
  // `fit-content` の箱はその割合を解決できず、既定のオブジェクトサイズ 300x150 にフォールバックしてしまう。
  const measureDiagram = useCallback(() => {
    const viewport = viewportRef.current;
    const svgEl = stageRef.current?.querySelector('svg');
    if (!viewport || !svgEl) return;
    const [, , boxWidth, boxHeight] = (svgEl.getAttribute('viewBox') ?? '')
      .split(/[\s,]+/)
      .map(Number);
    const declaredWidth = (svgEl.getAttribute('width') ?? '').trim();
    const declaredHeight = Number.parseFloat(
      svgEl.getAttribute('height') ?? '',
    );
    const hasViewBox = boxWidth > 0 && boxHeight > 0;
    const width = hasViewBox ? boxWidth : Number.parseFloat(declaredWidth);
    const height = hasViewBox ? boxHeight : declaredHeight;
    if (!(width > 0) || !(height > 0)) {
      setDiagramBox(null);
      return;
    }
    const available = viewport.clientWidth - MERMAID_CANVAS_PADDING_PX * 2;
    const stageWidth =
      declaredWidth.endsWith('%') && available > 0
        ? Math.min(width, available)
        : width;
    // A classic (space-taking) scrollbar would otherwise be taken out of the
    // height the canvas is held at, and hide the bottom of a diagram that
    // exactly fills it. Overlay scrollbars measure zero.
    // そうしないと、従来型の（場所を取る）スクロールバーがキャンバスの固定高さから差し引かれ、ちょうど
    // いっぱいに収まる図の下端を隠してしまう。オーバーレイ型スクロールバーは 0 と計測される。
    const scrollbar = Math.max(
      0,
      viewport.offsetHeight - viewport.clientHeight,
    );
    setDiagramBox({
      stageWidth,
      canvasHeight:
        (stageWidth * height) / width +
        MERMAID_CANVAS_PADDING_PX * 2 +
        scrollbar,
    });
  }, []);

  // 【補足】ドラッグ中だけ window に mousemove/mouseup/blur を登録する（要素外にポインタが出ても追従するため）。
  useEffect(() => {
    if (!isDragging) return;

    const onMouseMove = (e: MouseEvent) => {
      const viewport = viewportRef.current;
      const drag = dragRef.current;
      if (!viewport || !drag) return;
      // Grab semantics: the diagram follows the pointer, so the scroll position
      // moves against it. The browser clamps at both ends, which is what keeps
      // the leading edge of an over-wide diagram reachable.
      // 「つかんで動かす」挙動: 図がポインタに追従するので、スクロール位置はその逆向きに動く。ブラウザが
      // 両端でクランプしてくれるので、幅が広すぎる図の先頭側の端にも到達できる。
      viewport.scrollLeft = drag.startLeft - (e.clientX - drag.startX);
      viewport.scrollTop = drag.startTop - (e.clientY - drag.startY);
      // Scroll events arrive asynchronously, so report the position the browser
      // just settled on (assignments are clamped) instead of waiting for one.
      // scroll イベントは非同期に届くので、それを待たずに、ブラウザが今確定した位置（代入値は
      // クランプされる）を報告する。
      setIsPanned(viewport.scrollLeft !== 0 || viewport.scrollTop !== 0);
    };

    const onMouseUp = () => {
      dragRef.current = null;
      setIsDragging(false);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onMouseUp);
    };
  }, [isDragging]);

  // 【補足】図のコードが変わったらズームとパンを初期状態に戻す。
  useEffect(() => {
    resetZoomAndPan();
  }, [code, resetZoomAndPan]);

  // Both the box and the drag affordance follow the rendered diagram, so they are
  // re-read when it arrives, when the zoom changes (a diagram can reach past the
  // canvas at one zoom and not another), and when the view is remounted.
  // 箱とドラッグ可否の表示はどちらも描画済みの図に従うので、図が届いたとき、ズームが変わったとき
  // （ある倍率ではキャンバスをはみ出し、別の倍率でははみ出さないことがある）、ビューが再マウント
  // されたときに読み直す。
  useLayoutEffect(() => {
    measureDiagram();
    syncViewport();
  }, [svg, zoom, viewMode, measureDiagram, syncViewport]);

  // A narrower column changes both a `width="100%"` diagram's size and whether
  // there is anything to pan, without either of those React values changing.
  // 列幅が狭くなると、`width="100%"` の図のサイズとパンできるものがあるかの両方が変わるが、React の
  // 値はどちらも変わらない（そのため ResizeObserver で監視する）。
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new ResizeObserver(() => {
      measureDiagram();
      syncViewport();
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [svg, viewMode, measureDiagram, syncViewport]);

  // 【補足】Mermaid の描画処理:
  // 1. 150ms 待ってから（短時間の連続変更をまとめるデバウンス）mermaid を動的 import（遅延読み込み）。
  // 2. グローバルキュー mermaidRenderQueue の後ろに繋いで直列に描画する。テーマ/モードが変わったときだけ
  //    initialize() し直す。securityLevel: 'strict' で図中のスクリプトやクリックイベントを無効化。
  // 3. 信頼できないモード（閲覧専用など）では、サイズ上限を設定し、10 秒のタイムアウトと競争させる。
  // 4. キューは成功/失敗どちらでも次に進むよう、結果を握りつぶしたチェーンに置き換える。
  // cancelled フラグで、アンマウントやコード変更後の古い結果を反映しない。
  useEffect(() => {
    let cancelled = false;
    setSvg(null);
    setError(null);
    const timer = setTimeout(() => {
      import('mermaid')
        .then(async (mod) => {
          if (cancelled) return;
          const mermaid = mod.default;
          const configKey = `${mermaidTheme}:${untrustedMode ? 'hardened' : 'runtime'}`;
          const render = mermaidRenderQueue.then(async () => {
            if (cancelled) throw new Error('Mermaid render skipped');
            if (lastMermaidConfigKey !== configKey) {
              mermaid.initialize({
                startOnLoad: false,
                theme: mermaidTheme,
                securityLevel: 'strict',
                suppressErrorRendering: true,
                ...(untrustedMode
                  ? {
                      maxTextSize: MAX_MERMAID_TEXT_CHARS,
                      maxEdges: MAX_MERMAID_EDGES,
                    }
                  : {}),
                flowchart: {
                  wrappingWidth: 300,
                  useMaxWidth: false,
                },
              });
              lastMermaidConfigKey = configKey;
            }
            const id = `mermaid-${++mermaidRenderId}`;
            if (!untrustedMode) return mermaid.render(id, code.trim());
            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                mermaid.render(id, code.trim()),
                new Promise<never>((_resolve, reject) => {
                  timeoutId = setTimeout(
                    () => reject(new Error('Mermaid render timed out')),
                    MERMAID_RENDER_TIMEOUT_MS,
                  );
                }),
              ]);
            } finally {
              if (timeoutId !== undefined) clearTimeout(timeoutId);
            }
          });
          mermaidRenderQueue = render.then(
            () => undefined,
            () => undefined,
          );
          const { svg } = await render;
          // No additional sanitization needed: securityLevel:'strict' uses
          // DOMPurify internally to sanitize SVG output.
          // 追加のサニタイズは不要: securityLevel:'strict' は内部で DOMPurify を使って SVG 出力を
          // サニタイズする。
          if (!cancelled) setSvg(svg);
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setError(
              error instanceof Error ? error.message : 'Mermaid render failed',
            );
          }
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [code, untrustedMode, mermaidTheme]);

  const handleCopy = () => {
    void writeClipboardText(code)
      .then(() => {
        flashCopied();
      })
      .catch(warnClipboardWriteFailure);
  };

  // 【補足】描画に失敗したら、エラーラベル付きでコードをそのまま表示する。
  if (error) {
    return (
      <div className={styles.codeBlock} data-selection-code-language="mermaid">
        <div className={styles.codeBlockHeader} data-selection-copy-ignore>
          <span className={styles.codeBlockLang}>
            {t('mermaid.errorLabel')}
          </span>
        </div>
        <pre
          className={`${styles.codeBlockContent} ${styles.codeBlockPlain}`}
          dir="auto"
        >
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className={styles.codeBlock} data-selection-code-language="mermaid">
      <div className={styles.codeBlockHeader} data-selection-copy-ignore>
        <span className={styles.codeBlockLang}>{t('mermaid.label')}</span>
        <span className={styles.mermaidActions}>
          {viewMode === 'diagram' && (
            <>
              <button
                className={styles.codeBlockCopy}
                onClick={handleZoomOut}
                title={t('mermaid.zoomOut')}
                disabled={zoom <= ZOOM_MIN}
              >
                {t('mermaid.zoomOut')}
              </button>
              <button
                className={styles.codeBlockCopy}
                onClick={resetZoomAndPan}
                title={t('mermaid.zoomReset')}
                disabled={zoom === 1 && !isPanned}
              >
                {t('mermaid.zoomReset')}
              </button>
              <button
                className={styles.codeBlockCopy}
                onClick={handleZoomIn}
                title={t('mermaid.zoomIn')}
                disabled={zoom >= ZOOM_MAX}
              >
                {t('mermaid.zoomIn')}
              </button>
            </>
          )}
          <button
            className={styles.codeBlockCopy}
            onClick={() =>
              setViewMode(viewMode === 'diagram' ? 'code' : 'diagram')
            }
          >
            {viewMode === 'diagram'
              ? t('mermaid.viewCode')
              : t('mermaid.viewDiagram')}
          </button>
          <button className={styles.codeBlockCopy} onClick={handleCopy}>
            {copied ? t('code.copied') : t('code.copy')}
          </button>
        </span>
      </div>
      {viewMode === 'code' ? (
        <pre
          className={`${styles.codeBlockContent} ${styles.codeBlockPlain}`}
          dir="auto"
        >
          <code>{code}</code>
        </pre>
      ) : !svg ? (
        <div
          className={`${styles.mermaidBlock} ${styles.mermaidLoading} ${styles.mermaidInline}`}
          data-selection-copy-ignore
          data-selection-copy-gesture
        >
          <span>{t('mermaid.rendering')}</span>
        </div>
      ) : (
        <div
          className={`${styles.mermaidZoomWrapper} ${canPan ? styles.mermaidPannable : ''} ${
            canPan && isDragging ? styles.mermaidDragging : ''
          }`}
          ref={viewportRef}
          data-selection-copy-ignore
          data-selection-copy-gesture
          style={diagramBox ? { height: diagramBox.canvasHeight } : undefined}
          onMouseDown={handleMouseDown}
          onDoubleClick={resetZoomAndPan}
          onScroll={handleScroll}
        >
          <div
            className={`${styles.mermaidBlock} ${styles.mermaidStage}`}
            ref={stageRef}
            style={{
              ...(diagramBox ? { width: diagramBox.stageWidth } : {}),
              // `zoom` rather than a transform: it resizes the layout, so the
              // scroll range follows the scaled diagram. Scaling by transform
              // leaves Chrome computing that range from the full-size box, which
              // lets a zoomed-out diagram be scrolled off its own canvas.
              // transform ではなく `zoom` を使う: zoom はレイアウト自体を変えるので、スクロール範囲が
              // 拡大縮小後の図に追従する。transform で拡大縮小すると Chrome はその範囲を原寸の箱から
              // 計算するため、縮小した図を自分のキャンバスの外までスクロールできてしまう。
              ...(zoom === 1 ? {} : { zoom }),
            }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      )}
    </div>
  );
}

// 【補足】フェンス付きコードブロックの描画。ヘッダー（言語名・コピーボタン）と本文を表示し、条件が
// 揃えば Shiki で構文ハイライトした HTML を差し込む。mermaid は MermaidBlock に任せる。
// ハイライトの条件: ドキュメント書き出しでない・ストリーミング中でない・mermaid でない・対応言語。
// さらにトランスクリプト内では、画面付近（上下 200px）に入るまでハイライトを遅らせる（遅延処理）。
function CodeBlock({
  className,
  children,
  isStreaming,
}: {
  className?: string;
  children: string;
  isStreaming?: boolean;
}) {
  const { t } = useI18n();
  const appTheme = useTheme();
  const documentMode = useTranscriptRenderMode() === 'document';
  const [html, setHtml] = useState<string | null>(null);
  const [copied, flashCopied] = useCopiedFlash();
  // 【補足】highlightTarget: ハイライト対象の DOM 要素（ref コールバックで設定）。readyTarget: 画面付近に
  // 入ってハイライトしてよいと判定された要素。両者が一致したときにハイライトを実行する。
  const [highlightTarget, setHighlightTarget] = useState<HTMLDivElement | null>(
    null,
  );
  const [readyTarget, setReadyTarget] = useState<HTMLDivElement | null>(null);

  const { label, lang, resolvedLang } = resolveFenceLanguage(
    extractRawFenceLanguage(className),
  );
  const code = String(children).replace(/\n$/, '');
  const shikiTheme =
    appTheme === 'light' ? 'github-light-default' : 'github-dark-default';

  const canHighlight =
    !documentMode &&
    !isStreaming &&
    lang !== 'mermaid' &&
    resolvedLang !== 'text';

  useEffect(() => {
    if (!canHighlight || !highlightTarget || readyTarget === highlightTarget) {
      return;
    }
    const root = highlightTarget.closest('[data-web-shell-message-list]');
    // Outside the scrollable transcript (e.g. a standalone Markdown surface),
    // keep eager highlighting. An explicit root expands the chat viewport,
    // rather than expanding the page viewport around a clipped chat.
    // スクロール可能なトランスクリプトの外（例: 単独の Markdown 表示面）では、即時ハイライトを維持する。
    // root を明示することで、切り取られたチャットの周りのページ全体のビューポートではなく、チャットの
    // ビューポートを（rootMargin で）拡張する。
    if (!root || typeof IntersectionObserver !== 'function') {
      setReadyTarget(highlightTarget);
      return;
    }
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          setReadyTarget(highlightTarget);
        }
      },
      { root, rootMargin: '200px 0px' },
    );
    observer.observe(highlightTarget);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [canHighlight, highlightTarget, readyTarget]);

  useEffect(() => {
    if (
      !canHighlight ||
      !highlightTarget ||
      readyTarget !== highlightTarget ||
      isTooLargeToHighlight(code)
    ) {
      setHtml(null);
      return;
    }

    // Already-highlighted exact code/lang/theme (settled re-render, or a block
    // that re-mounted): return it synchronously without needing the highlighter.
    // 同じコード/言語/テーマで既にハイライト済み（確定後の再描画や、再マウントされたブロック）なら、
    // ハイライターを必要とせず同期的に返す。
    // 【補足】次の warmHtml は、文法（grammar）が読み込み済みなら同期的にハイライトする経路。
    const cached = getCachedHtml(code, resolvedLang, shikiTheme);
    if (cached !== null) {
      setHtml(cached);
      return;
    }

    const warmHtml = highlightToHtmlSync(code, resolvedLang, shikiTheme, true);
    if (warmHtml !== null) {
      setHtml(warmHtml);
      return;
    }

    // Cold path: the grammar isn't loaded yet. Drop any HTML still held from a
    // previous `code` (e.g. this reused CodeBlock instance just switched to a
    // not-yet-loaded language on regeneration) so we render the current code as
    // plain text — not the prior block's stale highlight — until the load
    // resolves. Then re-check cancellation *before* the synchronous tokenization
    // so a superseded settled block does not run codeToHtml.
    // コールドパス: 文法がまだ読み込まれていない。前の `code` から保持している HTML を破棄し（例: 再生成で、
    // 使い回されたこの CodeBlock インスタンスが未読み込みの言語に切り替わった場合）、読み込みが終わるまで
    // 前のブロックの古いハイライトではなく現在のコードを素のテキストとして描画する。その後、同期的な
    // トークン化の *前に* キャンセルを再確認し、置き換えられた確定ブロックが codeToHtml を実行しないようにする。
    setHtml(null);
    let cancelled = false;
    getCodeHighlighter(resolvedLang)
      .then(() => {
        if (cancelled) return;
        const cold = highlightToHtmlSync(code, resolvedLang, shikiTheme, true);
        if (cold !== null) setHtml(cold);
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn(
          '[web-shell] highlight failed for lang=%s',
          resolvedLang,
          err,
        );
        setHtml(null);
      });

    return () => {
      cancelled = true;
    };
  }, [
    canHighlight,
    code,
    highlightTarget,
    readyTarget,
    resolvedLang,
    shikiTheme,
  ]);

  const handleCopy = () => {
    void writeClipboardText(code)
      .then(() => {
        flashCopied();
      })
      .catch(warnClipboardWriteFailure);
  };

  // In document mode a mermaid fence falls through to the plain <pre> below,
  // holding its own source: the same degradation this component already applies
  // to syntax highlighting there, and what lets the export bundle drop mermaid
  // and its graph dependencies (#11091).
  // ドキュメントモードでは mermaid のフェンスは下の素の <pre> にフォールスルーし、自身のソースを
  // そのまま保持する: これはこのコンポーネントがそこで構文ハイライトに既に適用しているのと同じ縮退であり、
  // これにより書き出しバンドルから mermaid とそのグラフ依存を除外できる（#11091）。
  if (lang === 'mermaid' && !isStreaming && !documentMode) {
    return <MermaidBlock code={code} />;
  }

  return (
    <div
      className={styles.codeBlock}
      data-selection-code-language={lang}
      ref={canHighlight ? setHighlightTarget : undefined}
    >
      <div className={styles.codeBlockHeader} data-selection-copy-ignore>
        <span className={styles.codeBlockLang}>{label}</span>
        <button className={styles.codeBlockCopy} onClick={handleCopy}>
          {copied ? t('code.copied') : t('code.copy')}
        </button>
      </div>
      {!documentMode && !isStreaming && html !== null ? (
        <div
          className={styles.codeBlockContent}
          dir="auto"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre
          className={`${styles.codeBlockContent} ${styles.codeBlockPlain}`}
          dir="auto"
        >
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

// 【補足】react-markdown が付ける className（`language-xxx`）から言語名を取り出す。`ts{1,3}` や `ts:file.ts`
// のような属性付き指定も言語部分だけを取り出し、それ以外の不正な文字が続く場合は '' を返す。
function extractRawFenceLanguage(className: string | undefined): string {
  const token = className?.match(/(?:^|\s)language-([^\s]+)/)?.[1] ?? '';
  const match = token.match(/^([\w+.#-]+)/);
  if (!match) return '';
  const language = match[1] ?? '';
  const nextChar = token[language.length];
  return !nextChar || nextChar === '{' || nextChar === ':' ? language : '';
}

function InlineCode({ children }: { children: ReactNode }) {
  return (
    <code className={styles.inlineCode} dir="auto">
      {children}
    </code>
  );
}

function PlainMarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className={styles.tableWrapper}>
      <table className={styles.table}>{children}</table>
    </div>
  );
}

// Carries the streaming flag to CodeBlock via context instead of a closure, so
// the `code` renderer below can be a single stable reference. Toggling
// isStreaming then no longer changes the `code` element type, so React reuses
// the same CodeBlock instance across the streaming→settled transition
// (preserving its highlighted `html` state) instead of remounting it.
// ストリーミング中フラグをクロージャではなく Context で CodeBlock に運ぶことで、下の `code` レンダラーを
// 単一の安定した参照にできる。そうすれば isStreaming の切り替えで `code` の要素型が変わらなくなり、
// React はストリーミング→確定の移行をまたいで同じ CodeBlock インスタンスを（再マウントせずに）再利用し、
// ハイライト済みの `html` 状態を保てる。
// 【補足】MarkdownSourceContext は内容の出所、MarkdownDocumentContext は Markdown 全文（未完了の末尾フェンス
// 判定に使う）を子孫のコンポーネントへ配る。
const IsStreamingContext = createContext(false);
const MarkdownSourceContext = createContext<MarkdownContentSource | undefined>(
  undefined,
);
const MarkdownDocumentContext = createContext<string | undefined>(undefined);

interface PositionedCodeNode {
  readonly position?: {
    readonly start: { readonly offset?: number };
    readonly end: { readonly offset?: number };
  };
}

// 【補足】ストリーミング中、このコードブロックが「まだ閉じられていない末尾のフェンス」かを判定する。
// ノードの位置（ソース上のオフセット）で全文を切り出し、閉じフェンスが無く、その後ろが空白だけなら true。
function isIncompleteTailFence(
  document: string | undefined,
  node: PositionedCodeNode | undefined,
  isStreaming: boolean,
): boolean {
  if (!isStreaming || document === undefined) return false;
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  return (
    !isMarkdownFenceClosed(document.slice(start, end)) &&
    document.slice(end).trim().length === 0
  );
}

// 【補足】react-markdown の `code` 要素の描画。`language-` クラス付き、または改行を含むならブロック、
// それ以外はインラインコードとして扱う。
function MarkdownCode({
  className,
  children,
  node,
}: {
  className?: string;
  children?: ReactNode;
  node?: PositionedCodeNode;
}) {
  const isStreaming = useContext(IsStreamingContext);
  const document = useContext(MarkdownDocumentContext);
  const isBlock =
    className?.startsWith('language-') ||
    (typeof children === 'string' && children.includes('\n'));

  if (isBlock) {
    return (
      <MarkdownFencedCode
        className={className}
        isStreaming={isStreaming}
        isIncomplete={isIncompleteTailFence(document, node, isStreaming)}
      >
        {children}
      </MarkdownFencedCode>
    );
  }
  return <InlineCode>{children}</InlineCode>;
}

// 【補足】フェンス付きコードの描画。埋め込み側のカスタマイズ（markdown.renderCodeBlock）があれば先に
// 試し、何かを返したらそれを ErrorBoundary で包んで表示する（描画中の例外で画面全体が壊れないように）。
// 呼び出し自体が例外を投げた場合や、null/undefined/boolean を返した場合は標準の CodeBlock にフォールバックする。
function MarkdownFencedCode({
  className,
  children,
  isStreaming,
  isIncomplete,
}: {
  className?: string;
  children?: ReactNode;
  isStreaming?: boolean;
  isIncomplete?: boolean;
}) {
  const source = useContext(MarkdownSourceContext);
  const appTheme = useTheme();
  const { markdown } = useWebShellCustomization();
  const rawCode = String(children);
  const code = rawCode.replace(/\n$/, '');
  const fallback = (
    <CodeBlock className={className} isStreaming={isStreaming}>
      {rawCode}
    </CodeBlock>
  );
  const language = extractRawFenceLanguage(className);
  const { resolvedLang: resolvedLanguage } = resolveFenceLanguage(language);
  const canUseCustomRenderer = !!source && !!className && !!language;

  if (canUseCustomRenderer) {
    try {
      const custom = markdown?.renderCodeBlock?.({
        language,
        resolvedLanguage,
        className,
        code,
        isStreaming: !!isStreaming,
        isIncomplete: !!isIncomplete,
        source,
        theme: appTheme,
      });
      if (custom != null && typeof custom !== 'boolean') {
        return (
          <ErrorBoundary
            fallback={fallback}
            label={`custom code block component render (lang=${language})`}
            resetKeys={[
              language,
              source,
              appTheme,
              isStreaming ? 'streaming' : 'settled',
              isIncomplete ? 'incomplete' : 'complete',
              code,
            ]}
          >
            {custom}
          </ErrorBoundary>
        );
      }
    } catch (error) {
      console.error(
        '[web-shell] custom code block renderer call failed (lang=%s):',
        language,
        error,
      );
    }
  }

  return fallback;
}

// 【補足】`pre` は子（CodeBlock が自前の <pre> を描く）をそのまま返し、<pre> の二重化を防ぐ。
function MarkdownPre({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

/** `qwen-session://<id>` links are intercepted and dispatched as a DOM event
 * (`qwen:open-session`) so the app shell can navigate to the session without
 * the markdown renderer needing to know about session management.
 *
 * 日本語
 * `qwen-session://<id>` 形式のリンクは横取りされ、DOM イベント（`qwen:open-session`）として
 * 送出される。これにより Markdown レンダラーがセッション管理を知らなくても、アプリ側がそのセッションへ
 * 移動できる。 */
const QWEN_SESSION_SCHEME = /^qwen-session:\/\//i;

/**
 * react-markdown sanitizes every href through `defaultUrlTransform`, which
 * allows only `http(s)`, `irc(s)`, `mailto` and `xmpp` and rewrites everything
 * else to `''`. Without this, `qwen-session://<id>` never reaches
 * {@link MarkdownLink} with its scheme intact, the interception below is dead
 * code, and the link renders as an inert anchor.
 *
 * Letting the scheme through is safe: `MarkdownLink` never puts it in the DOM.
 * It renders `href="#"` and dispatches the id as an event, so nothing navigates
 * to a `qwen-session:` URL — and an unknown scheme is inert in a browser anyway.
 * Every other href keeps the default sanitizer.
 *
 * 日本語
 * react-markdown はすべての href を `defaultUrlTransform` でサニタイズし、`http(s)`、`irc(s)`、
 * `mailto`、`xmpp` だけを許可してそれ以外を `''` に書き換える。これが無いと `qwen-session://<id>` は
 * スキームを保ったまま {@link MarkdownLink} に届かず、下の横取り処理は死んだコードになり、リンクは
 * 何も起きないアンカーとして描画されてしまう。
 *
 * このスキームを通すのは安全: `MarkdownLink` はそれを DOM に入れない。`href="#"` を描画して ID を
 * イベントとして送出するので、`qwen-session:` の URL へ遷移することはない — そもそも未知のスキームは
 * ブラウザでは何も起こさない。その他の href はすべて既定のサニタイザーを通る。
 * 【補足】documentMode（HTML 書き出し）では、厳格な検査を通った画像の data URI もそのまま通す。
 */
export function markdownUrlTransform(
  url: string,
  documentMode = false,
): string {
  if (documentMode && SAFE_DOCUMENT_IMAGE_DATA_URI.test(url.trim())) {
    return url;
  }
  return QWEN_SESSION_SCHEME.test(url.trim()) ? url : defaultUrlTransform(url);
}

// 【補足】リンクの描画。3 種類を区別する:
// 1. 脚注の参照/戻りリンク（# 始まり）→ ページ内の対象要素へスクロールしてフォーカス（Shadow DOM 内でも
//    動くよう getRootNode() から要素を探す）。
// 2. qwen-session:// → 対話モードならクリックで openSessionLink()（session-link.ts）を呼ぶボタン風リンク、
//    閲覧専用・書き出しではただのテキスト。
// 3. その他 → isSafeHref を通ったものだけ href に設定し、新しいタブ（noopener noreferrer）で開く。
//    useExternalLinkOpener は埋め込み環境（デスクトップアプリ等）向けに外部リンクの開き方を差し替えるフック【推測】。
function MarkdownLink({
  href,
  children,
  node,
  id,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: ComponentProps<'a'> & ExtraProps) {
  const renderMode = useTranscriptRenderMode();
  const openExternalLink = useExternalLinkOpener();
  const footnote =
    node?.properties.dataFootnoteRef !== undefined ||
    node?.properties.dataFootnoteBackref !== undefined;
  if (footnote && href?.startsWith('#')) {
    return (
      <a
        id={id}
        href={href}
        className={styles.link}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        data-footnote-ref={
          node?.properties.dataFootnoteRef !== undefined ? '' : undefined
        }
        data-footnote-backref={
          node?.properties.dataFootnoteBackref !== undefined ? '' : undefined
        }
        onClick={(event) => {
          const root = event.currentTarget.getRootNode() as
            | Document
            | ShadowRoot;
          const target = root.getElementById(href.slice(1));
          if (!target) return;
          event.preventDefault();
          target.scrollIntoView({ block: 'nearest' });
          if (!target.hasAttribute('tabindex') && target.tagName !== 'BUTTON')
            target.tabIndex = -1;
          target.focus({ preventScroll: true });
        }}
      >
        {children}
      </a>
    );
  }
  if (href && QWEN_SESSION_SCHEME.test(href.trim())) {
    if (renderMode !== 'interactive') {
      return <span className={styles.link}>{children}</span>;
    }
    const target = href.trim().replace(QWEN_SESSION_SCHEME, '');
    return (
      <a
        href="#"
        role="button"
        className={styles.link}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openSessionLink(target);
        }}
      >
        {children}
      </a>
    );
  }
  const safeHref = isSafeHref(href) ? href : undefined;
  return (
    <a
      href={safeHref}
      target="_blank"
      rel="noopener noreferrer"
      className={styles.link}
      onClick={(event) => openExternalLink(event, safeHref)}
    >
      {children}
    </a>
  );
}

// Display-layer heuristic only: isSafeImageSrc is a shared security gate
// whose same-origin consumers (e.g. /images/logo.png) must keep passing, so
// local-path detection lives here and onError covers whatever it misses.
// 表示層だけのヒューリスティック: isSafeImageSrc は共有のセキュリティ関門であり、同一オリジンの利用
// （例: /images/logo.png）は引き続き通す必要がある。そのためローカルパスの検出はここに置き、取りこぼしは
// onError が拾う。
// 【補足】Windows のドライブパス、UNC パス（\\）、~/、macOS/Linux の典型的なディレクトリで始まるパスを
// 「ローカルファイルパス」とみなす（ブラウザからは読めないので画像として表示しない）。
const LOCAL_FILE_PATH =
  /^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|tmp|var|opt|private|Volumes|mnt|media|srv)\/)/;

export function isLocalFilePath(src: string | undefined): boolean {
  return !!src && LOCAL_FILE_PATH.test(src.trim());
}

// micromark percent-encodes markdown destinations, so spaces and non-ASCII
// arrive encoded; the chip must show a path the reader can actually use.
// micromark は Markdown のリンク先をパーセントエンコードするので、空白や非 ASCII 文字はエンコード済みで
// 届く。チップには読み手が実際に使えるパスを表示する必要がある。
function safeDecodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// 【補足】画像の描画。ローカルパス・安全でない URL・読み込み失敗の場合は <img> の代わりに
// テキストのチップ（代替表示）を出す。安全な URL だけ <img> にする。
function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const renderMode = useTranscriptRenderMode();
  const { t } = useI18n();
  const [failedSrc, setFailedSrc] = useState<string>();
  const documentMode = renderMode === 'document';
  const localPath = isLocalFilePath(src);
  const safeSrc =
    !localPath && isSafeImageSrc(src, documentMode) ? src : undefined;
  if (localPath || !safeSrc || failedSrc === src) {
    // The export builder rewrites remote images upstream, but urlTransform
    // passes https through and hidden copy sources render raw markdown in
    // document mode, so the chip itself must never echo src there. data:
    // URIs would dump a base64 blob into the chat in any mode. Only local
    // paths are decoded: percent-escapes in a URL are part of the resource
    // identity, so decoding them would display a different resource.
    // 書き出しビルダーはリモート画像を上流で書き換えるが、urlTransform は https を通し、隠しのコピー元は
    // ドキュメントモードで生の Markdown を描画するので、そこではチップ自体が src を決して表示しては
    // ならない。data: URI はどのモードでもチャットに base64 の塊を吐き出してしまう。デコードするのは
    // ローカルパスだけ: URL 中のパーセントエスケープはリソースの識別の一部なので、デコードすると別の
    // リソースを表示することになるため。
    const displaySrc =
      !documentMode && src && !/^data:/i.test(src)
        ? localPath
          ? safeDecodePath(src)
          : src
        : '';
    const text =
      (localPath ? displaySrc || alt : alt || displaySrc) ||
      t('common.failedToLoad');
    // plainText reads the alt attribute the way it reads img.alt, so reply
    // copy extraction keeps its pre-fallback semantics (empty alt stays empty
    // and the raw-markdown fallback still fires); the turndown rule reads the
    // src attribute to rebuild the image reference for selection markdown
    // copy. The src attribute is document-mode-gated like displaySrc. The
    // accessible name keeps the alt description the replaced img exposed.
    // plainText は img.alt を読むのと同じように alt 属性を読むので、返信のコピー抽出はフォールバック前の
    // 意味を保つ（空の alt は空のまま、生 Markdown へのフォールバックも引き続き発動する）。turndown の
    // ルールは src 属性を読んで、選択範囲の Markdown コピー用に画像参照を再構築する。src 属性は displaySrc
    // と同様にドキュメントモードで抑止される。アクセシブルネームは、置き換えた img が公開していた alt の
    // 説明を保つ。
    return (
      <span
        className={styles.imageFallback}
        role="img"
        aria-label={alt || text}
        data-markdown-image-alt={alt || ''}
        data-markdown-image-src={documentMode ? undefined : src}
      >
        {text}
      </span>
    );
  }
  // Document mode keeps the img even when the payload is undecodable: the
  // transcript-document browser gate pins src preservation for approved
  // data URIs, so the onError degradation only applies to live chat.
  // ドキュメントモードではペイロードがデコードできなくても img を残す: トランスクリプト書き出しの
  // ブラウザ側検証が、承認済み data URI の src 保持を前提にしているため、onError による縮退は
  // ライブのチャットにだけ適用する。
  return (
    <img
      src={safeSrc}
      alt={alt || ''}
      className={styles.image}
      onError={documentMode ? undefined : () => setFailedSrc(src)}
    />
  );
}

/**
 * Throttles a rapidly changing value (like a streaming string) to prevent
 * O(n²) re-parsing of the entire Markdown AST on every token.
 *
 * 日本語
 * 急速に変化する値（ストリーミング中の文字列など）を間引き（スロットル）し、トークンごとに Markdown の
 * AST 全体を再パースする O(n²) のコストを防ぐ。
 * 【補足】ストリーミング中は最大 intervalMs（既定 80ms）に 1 回だけ値を更新し、ストリーミングが
 * 終わったら即座に最新値を反映する。値が「前の値の続き」でない（再生成などで先頭が変わった）場合は
 * 間引かずにそのまま返す。
 */
function useThrottledValue(
  value: string,
  isStreaming: boolean | undefined,
  intervalMs: number = 80,
): string {
  const [throttled, setThrottled] = useState(value);
  const throttledRef = useRef(throttled);
  throttledRef.current = throttled;
  const lastRunRef = useRef(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!isStreaming) {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      // Flush immediately when streaming stops
      // ストリーミングが止まったら即座に反映する
      if (throttledRef.current !== value) {
        setThrottled(value);
      }
      return;
    }

    const now = Date.now();
    const elapsed = now - lastRunRef.current;

    if (elapsed >= intervalMs) {
      lastRunRef.current = now;
      setThrottled(valueRef.current);
    } else if (!timeoutRef.current) {
      timeoutRef.current = setTimeout(() => {
        lastRunRef.current = Date.now();
        timeoutRef.current = null;
        setThrottled(valueRef.current);
      }, intervalMs - elapsed);
    }
  }, [value, isStreaming, intervalMs]);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    };
  }, []);

  if (!isStreaming) return value;

  // Bypass throttle for non-monotonic changes
  // 単調に伸びる変化でなければ間引きを迂回する
  if (
    typeof value === 'string' &&
    typeof throttled === 'string' &&
    !value.startsWith(throttled)
  ) {
    return value;
  }

  return throttled;
}

// `code`/`pre`/`a`/`img` are stable references; only `table` is created per
// call (it closes over tableMode/tableResetKey). Recreating the components
// object for a table reset therefore never changes the `code` element type, so
// code blocks are not remounted.
// `code`/`pre`/`a`/`img` は安定した参照で、呼び出しごとに作られるのは `table` だけ（tableMode/tableResetKey
// をクロージャで捕捉するため）。したがって表のリセットのために components オブジェクトを作り直しても
// `code` の要素型は変わらず、コードブロックは再マウントされない。
// 【補足】react-markdown の components は「HTML 要素名 → それを描く React コンポーネント」の対応表。
function createComponents(
  tableMode: MarkdownTableMode = 'basic',
  tableResetKey = '',
): Components {
  return {
    code: MarkdownCode,
    pre: MarkdownPre,
    a: MarkdownLink,
    img: MarkdownImage,
    sup: FootnoteSup,
    section: FootnoteSection,
    table({ children }: { children?: ReactNode }) {
      if (tableMode === 'advanced') {
        const fallback = <PlainMarkdownTable>{children}</PlainMarkdownTable>;
        return (
          <ErrorBoundary
            fallback={fallback}
            label="enhanced markdown table"
            resetKeys={[tableResetKey]}
          >
            <EnhancedMarkdownTable fallback={fallback}>
              {children}
            </EnhancedMarkdownTable>
          </ErrorBoundary>
        );
      }
      return <PlainMarkdownTable>{children}</PlainMarkdownTable>;
    },
  };
}

const COMPONENTS_DEFAULT = createComponents();

/**
 * Isolated memoized renderer. This ensures react-markdown ONLY re-parses
 * when the throttled content or plugin references actually change.
 *
 * 日本語
 * 分離されたメモ化レンダラー。react-markdown が再パースするのは、間引き後の内容かプラグインの参照が
 * 実際に変わったときだけになるようにする。
 * 【補足】memo() は props が浅い比較で変わらなければ再描画をスキップする（Java には無い React 特有の最適化）。
 */
const MemoizedMarkdownRenderer = memo(function MemoizedMarkdownRenderer({
  content,
  components,
  remarkPlugins,
  rehypePlugins,
  urlTransform,
}: {
  content: string;
  components: Options['components'];
  remarkPlugins: Options['remarkPlugins'];
  rehypePlugins: Options['rehypePlugins'];
  urlTransform: Options['urlTransform'];
}) {
  return (
    <ReactMarkdown
      components={components}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
    >
      {content}
    </ReactMarkdown>
  );
});

// 【補足】公開コンポーネント本体。処理の流れ:
// 1. content をスロットルし、長大なストリーミングは <pre> の素のテキストで表示（パース省略）。
// 2. 埋め込み側の transformMarkdown があれば Markdown 文字列を前処理する。
// 3. components（要素ごとの描画器）を組み立てる: 表モード、埋め込み側の差し替え（リンク・脚注）、
//    チャート描画用の pre。
// 4. remark（Markdown 構文木）/ rehype（HTML 構文木）プラグインを組み立て、MemoizedMarkdownRenderer で描画。
// 5. Context（ストリーミング中か・出所・全文）で包み、チャートがあれば WebShellMarkdownChartProvider でも包む。
// 埋め込み側のカスタマイズ（sourceMarkdown）は source が指定されたときだけ適用する。
export const Markdown = memo(function Markdown({
  content,
  source,
  isStreaming,
  tableMode,
}: MarkdownProps) {
  const { markdown, markdownTableMode } = useWebShellCustomization();
  const theme = useTheme();
  const documentMode = useTranscriptRenderMode() === 'document';
  // 【補足】useId() はコンポーネントごとに一意な ID を返す。複数の Markdown が同じページにあっても
  // 脚注のアンカー ID が衝突しないよう接頭辞に使う。
  const footnotePrefix = `footnote-${useId()}-`;
  const sourceMarkdown = source ? markdown : undefined;

  const throttledContent = useThrottledValue(content ?? '', isStreaming);
  const renderStreamingPlainText =
    isStreaming === true &&
    throttledContent.length > STREAMING_MARKDOWN_PARSE_LIMIT;
  const renderedContent = useMemo(
    () =>
      throttledContent && source && sourceMarkdown?.transformMarkdown
        ? sourceMarkdown.transformMarkdown(throttledContent, {
            source,
            isStreaming: isStreaming === true,
          })
        : throttledContent,
    [source, sourceMarkdown, throttledContent, isStreaming],
  );

  // 【補足】ストリーミング中は常に素の表（拡張表は内容確定後のみ）。
  const effectiveTableMode = isStreaming
    ? 'basic'
    : (tableMode ?? markdownTableMode ?? 'basic');

  // Memoize components so references stay stable during throttle window
  // スロットルの間隔中も参照が安定するよう、components をメモ化する
  const components = useMemo(() => {
    if (effectiveTableMode === 'advanced') {
      return createComponents('advanced', renderedContent);
    }
    return COMPONENTS_DEFAULT;
  }, [effectiveTableMode, renderedContent]);

  const sourceComponents = sourceMarkdown?.components;
  const inlineFootnoteIcon = sourceMarkdown?.getInlineFootnoteIcon;
  const mountFootnotePreview = sourceMarkdown?.mountFootnotePreview;
  // 【補足】埋め込み側が要素の描画器を差し替えている場合の合成。脚注リンクは常に MarkdownLink で描き、
  // それ以外のリンクは埋め込み側のコンポーネントへ（文字列タグ名なら node プロパティを除いて）渡す。
  // 埋め込み側が sup を差し替えていなければ、脚注のアイコン/プレビュー機能付きの FootnoteSup を使う。
  const renderedComponents = useMemo(() => {
    if (!sourceComponents && !inlineFootnoteIcon && !mountFootnotePreview)
      return components;
    const rendered = {
      ...components,
      ...sourceComponents,
      ...(effectiveTableMode === 'advanced' ? { table: components.table } : {}),
    };
    const SourceLink = sourceComponents?.a;
    if (sourceComponents) {
      rendered.a = (props) => {
        const footnote =
          props.node?.properties.dataFootnoteRef !== undefined ||
          props.node?.properties.dataFootnoteBackref !== undefined;
        if (footnote || !SourceLink) return <MarkdownLink {...props} />;
        if (typeof SourceLink !== 'string')
          return createElement(SourceLink, props);
        const { node: _node, ...elementProps } = props;
        return createElement(SourceLink, elementProps);
      };
    }
    if (!sourceComponents?.sup) {
      rendered.sup = (props) => (
        <FootnoteSup
          {...props}
          linkComponent={SourceLink}
          iconResolver={inlineFootnoteIcon}
          mountPreview={mountFootnotePreview}
        />
      );
      rendered.section = (props) => (
        <FootnoteSection
          {...props}
          sectionComponent={sourceComponents?.section}
        />
      );
    }
    return rendered;
  }, [
    components,
    effectiveTableMode,
    sourceComponents,
    inlineFootnoteIcon,
    mountFootnotePreview,
  ]);
  // 【補足】チャート描画を有効にする条件: 書き出しでない・アシスタント発言・埋め込み側が code/pre を
  // 差し替えていない。設定は埋め込み側の chart、無ければ（独自 renderCodeBlock が無い場合に限り）既定設定。
  const chart =
    !documentMode &&
    source === 'assistant' &&
    !sourceComponents?.code &&
    !sourceComponents?.pre
      ? (sourceMarkdown?.chart ??
        (sourceMarkdown?.renderCodeBlock
          ? undefined
          : DEFAULT_WEB_SHELL_MARKDOWN_CHART))
      : undefined;
  const chartPre = useMemo(
    () =>
      chart
        ? createWebShellMarkdownChartPre(chart.registry, {
            chartClassName: chart.chartClassName,
            chartStyle: { minHeight: 360, ...chart.chartStyle },
          })
        : undefined,
    [chart],
  );
  const componentsWithCharts = useMemo(
    () =>
      chartPre
        ? {
            ...renderedComponents,
            pre: chartPre,
          }
        : renderedComponents,
    [chartPre, renderedComponents],
  );

  // Memoize plugins so their array references remain stable.
  // プラグインの配列の参照が安定するようメモ化する。
  const remarkPlugins = useMemo(() => {
    return sourceMarkdown?.remarkPlugins
      ? [
          remarkGfm,
          remarkMath,
          remarkCjkFriendly,
          ...sourceMarkdown.remarkPlugins,
        ]
      : [remarkGfm, remarkMath, remarkCjkFriendly];
  }, [sourceMarkdown?.remarkPlugins]);

  // 【補足】`[plugin, options]` の形でオプション付きプラグインを指定する。`satisfies` は「この型に適合するか」
  // だけを検査し、推論された型自体は変えない TypeScript 4.9 以降の演算子（as によるキャストと違い安全）。
  const rehypePlugins = useMemo(() => {
    return [
      rehypeKatex,
      ...(sourceMarkdown?.rehypePlugins ?? []),
      [
        rehypeFootnoteCards,
        {
          prefix: footnotePrefix,
          group: !documentMode && !sourceComponents?.sup,
          safeHref: isSafeHref,
          safeImage: isSafeImageSrc,
          transformUrl: markdownUrlTransform,
        },
      ],
    ] satisfies NonNullable<Options['rehypePlugins']>;
  }, [
    sourceMarkdown?.rehypePlugins,
    footnotePrefix,
    documentMode,
    sourceComponents?.sup,
  ]);
  const urlTransform = useMemo(
    () => (url: string) => markdownUrlTransform(url, documentMode),
    [documentMode],
  );

  if (!content) return null;

  if (renderStreamingPlainText) {
    return (
      <div
        className={source !== 'thinking' ? styles.content : undefined}
        data-markdown-source={source}
        dir="auto"
        data-markdown-streaming-plain-text="true"
      >
        <pre className={styles.streamingPlainText}>{renderedContent}</pre>
      </div>
    );
  }

  const renderedMarkdown = (
    <MemoizedMarkdownRenderer
      content={renderedContent}
      components={componentsWithCharts}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
    />
  );
  const chartAwareMarkdown = chart ? (
    <WebShellMarkdownChartProvider
      customization={chart}
      source={renderedContent}
      streaming={!!isStreaming}
      theme={theme}
    >
      {renderedMarkdown}
    </WebShellMarkdownChartProvider>
  ) : (
    renderedMarkdown
  );

  return (
    <div
      className={source !== 'thinking' ? styles.content : undefined}
      data-markdown-source={source}
      dir="auto"
    >
      <IsStreamingContext.Provider value={!!isStreaming}>
        <MarkdownSourceContext.Provider value={source}>
          <MarkdownDocumentContext.Provider value={renderedContent}>
            {chartAwareMarkdown}
          </MarkdownDocumentContext.Provider>
        </MarkdownSourceContext.Provider>
      </IsStreamingContext.Provider>
    </div>
  );
});
