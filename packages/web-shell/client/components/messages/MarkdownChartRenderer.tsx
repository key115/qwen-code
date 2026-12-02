// 【補足】このファイルの役割: Markdown 内のチャート用コードフェンス（```markdown-chart / ```echarts-fulldata 等）
// を ECharts のグラフとして描画するための橋渡し。外部ライブラリ @datafe-open/markdown-chart(-echarts/-react)
// を Web Shell の i18n・テーマ・データ参照の制約に合わせて組み立てる。
// - Markdown.tsx が DEFAULT_WEB_SHELL_MARKDOWN_CHART / createWebShellMarkdownChartPre /
//   WebShellMarkdownChartProvider を使う。
// - createMarkdownChartRegistry / createEchartsFullDataRenderer / EchartsFullDataBlock 等は
//   client/index.tsx から埋め込み利用者向けの公開 API として再エクスポートされる（後者 2 つは旧 API で非推奨）。
// - セキュリティ: チャートが外部データを参照する data ref は `artifact://` と `session-file://` のみ許可し、
//   パストラバーサル（`..`）やドライブレター等を拒否する（normalizeSupportedDataRef）。
import {
  Fragment,
  createElement,
  isValidElement,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  ChartRendererRegistry,
  type JsonPrimitive,
  type JsonValue,
  type MarkdownChartLabelOverrides,
} from '@datafe-open/markdown-chart';
import {
  createEChartsRenderer,
  type CreateEChartsRendererOptions,
  type LoadedEChartsRuntime,
  type ResolveDataRef,
} from '@datafe-open/markdown-chart-echarts';
import {
  MarkdownChartBlock,
  MarkdownChartProvider,
  createMarkdownChartComponents,
  isRegisteredChartLanguage,
} from '@datafe-open/markdown-chart-react';
import type { Components } from 'react-markdown';
import type {
  CodeBlockRenderer,
  WebShellCodeBlockRenderInfo,
  WebShellMarkdownChartCustomization,
} from '../../customization';
import { useI18n } from '../../i18n';
import type { WebShellTheme } from '../../themeContext';

// 【補足】旧形式のチャートのコードフェンス言語名。
export const ECHARTS_FULLDATA_LANGUAGE = 'echarts-fulldata';

// 【補足】DATA_REF_TIMEOUT_MS: データ参照の解決・ECharts ランタイム読み込みのタイムアウト（30 秒）。
// WINDOWS_DRIVE_SEGMENT_PATTERN: パスの区切りに `C:` のようなドライブ指定が紛れ込むのを検出する正規表現。
const DATA_REF_TIMEOUT_MS = 30_000;
const SUPPORTED_DATA_REF_PREFIXES = ['artifact://', 'session-file://'];
const WINDOWS_DRIVE_SEGMENT_PATTERN = /^[a-z]:/i;

// 【補足】以下の Echarts* 型は旧 API（createEchartsFullDataRenderer / EchartsFullDataBlock）との互換用の
// 公開型。ECharts 本体に依存せずに済むよう、必要最小限のメソッドだけを宣言している。
export type DatasetCell = JsonPrimitive;

export interface EchartsFullDataOption {
  readonly [key: string]: JsonValue | undefined;
}

export interface EchartsInstance {
  setOption(
    option: EchartsFullDataOption,
    opts?: { readonly notMerge?: boolean },
  ): void;
  resize(): void;
  dispose(): void;
}

export interface EchartsRuntime {
  init(element: HTMLElement, theme?: string): EchartsInstance;
}

export type EchartsRuntimeLoader = () =>
  | EchartsRuntime
  | Promise<EchartsRuntime>;

export interface EchartsFullDataResolvedDataset {
  readonly dimensions: string[];
  readonly source: DatasetCell[][];
}

export interface EchartsFullDataRefMeta {
  readonly dimensions: string[];
  readonly format: 'csv' | 'json';
}

export type EchartsFullDataRefResolver = (
  ref: string,
  meta: EchartsFullDataRefMeta,
) => EchartsFullDataResolvedDataset | Promise<EchartsFullDataResolvedDataset>;

export interface EchartsFullDataBlockProps {
  readonly option?: EchartsFullDataOption;
  readonly parseError?: string;
  readonly isStreaming?: boolean;
  readonly theme: WebShellTheme;
  readonly loadEcharts?: EchartsRuntimeLoader;
}

export interface EchartsFullDataRendererOptions {
  readonly loadEcharts?: EchartsRuntimeLoader;
  readonly resolveDataRef?: EchartsFullDataRefResolver;
}

// 【補足】チャート描画器のレジストリ（言語名 → 描画器の対応表）を作る。ECharts 描画器を 1 つ登録する。
// resolveDataRef（外部データ参照の解決関数）が渡された場合は、
//   1. 既定の検証を使うときは参照文字列を正規化（不正なら例外）し、
//   2. withTimeout() で 30 秒のタイムアウトを付けて呼ぶ
// ようにラップする。`validateDataRef = isSupportedLegacyDataRef` は分割代入のデフォルト値。
export function createMarkdownChartRegistry(
  options: CreateEChartsRendererOptions = {},
): ChartRendererRegistry {
  const {
    resolveDataRef,
    validateDataRef = isSupportedLegacyDataRef,
    ...rendererOptions
  } = options;
  const usesDefaultDataRefValidation = options.validateDataRef === undefined;
  const boundedResolveDataRef: ResolveDataRef | undefined = resolveDataRef
    ? async (ref, context) => {
        const resolvedRef = usesDefaultDataRefValidation
          ? normalizeSupportedDataRef(ref)
          : ref;
        if (!resolvedRef) {
          throw new Error('Chart data reference is not supported.');
        }
        return withTimeout(
          Promise.resolve(resolveDataRef(resolvedRef, context)),
          'Chart data reference resolution',
        );
      }
    : undefined;
  return new ChartRendererRegistry().register(
    createEChartsRenderer({
      ...rendererOptions,
      resolveDataRef: boundedResolveDataRef,
      validateDataRef,
    }),
  );
}

// 【補足】埋め込み側がチャート設定を渡さなかった場合に Markdown.tsx が使う既定設定（データ参照の解決なし）。
export const DEFAULT_WEB_SHELL_MARKDOWN_CHART: WebShellMarkdownChartCustomization =
  {
    registry: createMarkdownChartRegistry(),
  };

interface ChartPreChildProps {
  readonly className?: string;
  readonly children?: ReactNode;
}

// 【補足】react-markdown の `pre` 要素用コンポーネントを作る。子の <code> の className から
// `language-xxx` を取り出し、レジストリに登録されたチャート言語ならライブラリの pre（チャート描画）に任せ、
// それ以外は Fragment で子をそのまま返す（通常のコードブロック描画は Markdown.tsx 側の code 要素が担う）。
export function createWebShellMarkdownChartPre(
  registry: ChartRendererRegistry,
  options: {
    readonly chartClassName?: string;
    readonly chartStyle?: CSSProperties;
  } = {},
): NonNullable<Components['pre']> {
  const sharedPre = createMarkdownChartComponents(options).pre;
  if (!sharedPre) {
    throw new Error(
      'markdown-chart React adapter did not provide a pre renderer',
    );
  }
  return function WebShellMarkdownChartPre({ children, ...props }) {
    if (isValidElement<ChartPreChildProps>(children)) {
      const code = children;
      const match = /(?:^|\s)language-([^\s]+)/.exec(
        code.props.className ?? '',
      );
      const language = match?.[1]?.toLowerCase();
      if (language && isRegisteredChartLanguage(language, registry)) {
        return createElement(sharedPre, props, children);
      }
    }
    return createElement(Fragment, null, children);
  };
}

// 【補足】チャート描画に必要な共通設定（レジストリ・テーマ・ストリーミング中か・ラベル・エラー報告）を
// Context で子孫に配る Provider。Markdown.tsx が Markdown 全体を包むのに使う。
export function WebShellMarkdownChartProvider({
  customization,
  source,
  streaming,
  theme,
  children,
}: {
  readonly customization: WebShellMarkdownChartCustomization;
  readonly source: string;
  readonly streaming: boolean;
  readonly theme: WebShellTheme;
  readonly children: ReactNode;
}): ReactElement {
  const labels = useWebShellMarkdownChartLabels(customization.labels);
  const { t } = useI18n();
  return (
    <MarkdownChartProvider
      registry={customization.registry}
      source={source}
      streaming={streaming}
      theme={theme}
      loadingLabel={customization.loadingLabel ?? t('echartsChart.rendering')}
      labels={labels}
      onError={customization.onError ?? reportMarkdownChartError}
    >
      {children}
    </MarkdownChartProvider>
  );
}

// 【補足】チャート UI の文言を Web Shell の i18n（t）で翻訳したものを返す。overrides で個別上書き可。
function useWebShellMarkdownChartLabels(
  overrides?: MarkdownChartLabelOverrides,
): MarkdownChartLabelOverrides {
  const { t } = useI18n();
  return useMemo<MarkdownChartLabelOverrides>(
    () => ({
      chartUnavailable: t('echartsChart.renderFailed'),
      viewMode: t('echartsChart.viewMode'),
      chart: t('echartsChart.chart'),
      data: t('echartsChart.data'),
      showChart: t('echartsChart.showChart'),
      showData: t('echartsChart.showData'),
      noData: t('echartsChart.noData'),
      nodes: t('echartsChart.nodes'),
      links: t('echartsChart.links'),
      name: t('echartsChart.name'),
      category: t('echartsChart.category'),
      id: t('echartsChart.id'),
      source: t('echartsChart.source'),
      target: t('echartsChart.target'),
      value: t('echartsChart.value'),
      depth: t('echartsChart.depth'),
      path: t('echartsChart.path'),
      idPath: t('echartsChart.idPath'),
      subtreeTotal: t('echartsChart.subtreeTotal'),
      tableNotice: ({ visibleRows, totalRows, visibleColumns, totalColumns }) =>
        t('echartsChart.tableNotice', {
          visibleRows,
          totalRows,
          visibleColumns,
          totalColumns,
          omittedRows: totalRows - visibleRows,
          omittedColumns: totalColumns - visibleColumns,
        }),
      ...overrides,
    }),
    [overrides, t],
  );
}

// 【補足】空白文字、または制御文字（コードポイント 0〜31 と 127）を含むか。
function hasWhitespaceOrControl(value: string): boolean {
  return (
    /\s/.test(value) ||
    Array.from(value).some((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && (codePoint <= 31 || codePoint === 127);
    })
  );
}

// 【補足】データ参照文字列を検証・正規化する。不正なら undefined。
// 1. 前後の空白・空白/制御文字を含むものは拒否。
// 2. 接頭辞は `artifact://` か `session-file://`（大文字小文字無視）のみ許可。
// 3. パス部分に `?` `#` `\` を含むもの、URL デコード失敗・デコード後に `%` `?` `#` `\` や空白を含むものは拒否
//    （二重エンコードによるすり抜け対策）。
// 4. `/` で区切った各要素が空・`.`・`..`・`C:` のようなドライブ指定なら拒否（パストラバーサル対策）。
// 5. 正規化済みの「接頭辞 + デコード後のパス」を返す。
function normalizeSupportedDataRef(ref: string): string | undefined {
  if (ref.trim() !== ref || !ref || hasWhitespaceOrControl(ref)) {
    return undefined;
  }
  const lower = ref.toLowerCase();
  const prefix = SUPPORTED_DATA_REF_PREFIXES.find((candidate) =>
    lower.startsWith(candidate),
  );
  if (!prefix) {
    return undefined;
  }
  const rawPath = ref.slice(prefix.length);
  if (!rawPath || /[?#\\]/.test(rawPath)) {
    return undefined;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  if (/[%?#\\]/.test(decodedPath) || hasWhitespaceOrControl(decodedPath)) {
    return undefined;
  }
  const segments = decodedPath.split('/');
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === '.' ||
        segment === '..' ||
        WINDOWS_DRIVE_SEGMENT_PATTERN.test(segment),
    )
  ) {
    return undefined;
  }
  return `${prefix}${segments.join('/')}`;
}

function isSupportedLegacyDataRef(ref: string): boolean {
  return normalizeSupportedDataRef(ref) !== undefined;
}

// 【補足】Promise に DATA_REF_TIMEOUT_MS のタイムアウトを付ける汎用関数（<T> はジェネリクス）。
// 元の Promise が先に決着すれば結果をそのまま返し、どちらの場合もタイマーは finally で解除する。
function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = globalThis.setTimeout(
      () => reject(new Error(`${label} timed out.`)),
      DATA_REF_TIMEOUT_MS,
    );
    promise
      .then(resolve, reject)
      .finally(() => globalThis.clearTimeout(timeout));
  });
}

// 【補足】旧 API の ECharts ローダー（EchartsRuntimeLoader）を、新ライブラリが期待する loadECharts 形式に
// 変換するアダプター。ローダーが無ければ常に失敗する関数を返す。テーマは文字列のみ受け渡す。
// `Promise.resolve().then(loadEcharts)` は、同期ローダーが投げた例外も Promise の reject に変えるための書き方。
function adaptLegacyRuntimeLoader(
  loadEcharts: EchartsRuntimeLoader | undefined,
): CreateEChartsRendererOptions['loadECharts'] {
  if (!loadEcharts) {
    return async () => {
      throw new Error('Chart runtime is unavailable.');
    };
  }
  return async () => {
    const runtime = await withTimeout(
      Promise.resolve().then(loadEcharts),
      'Chart runtime load',
    );
    return {
      init(container: HTMLElement, theme?: string | object | null) {
        return runtime.init(
          container,
          typeof theme === 'string' ? theme : undefined,
        );
      },
    } as LoadedEChartsRuntime;
  };
}

// 【補足】旧 API のデータ参照解決関数を新形式に変換するアダプター。メタデータ（dimensions/format）が
// 揃っていなければ例外。直前と同じ（参照・形式・次元）の組み合わせなら 1 件だけ持つキャッシュから返す
// （ストリーミング中の再描画などで同じ参照を何度も解決しないため【推測】）。
function adaptLegacyDataResolver(
  resolveDataRef: EchartsFullDataRefResolver | undefined,
): ResolveDataRef | undefined {
  if (!resolveDataRef) {
    return undefined;
  }
  let cached:
    | {
        readonly key: string;
        readonly dataset: EchartsFullDataResolvedDataset;
      }
    | undefined;
  return async (ref, context) => {
    if (!context.dimensions || !context.format) {
      throw new Error('Chart data reference metadata is incomplete.');
    }
    const normalizedRef = normalizeSupportedDataRef(ref);
    if (!normalizedRef) {
      throw new Error('Chart data reference is not supported.');
    }
    const key = JSON.stringify([
      normalizedRef,
      context.format,
      context.dimensions,
    ]);
    if (cached?.key === key) {
      return cached.dataset;
    }
    const resolved = await resolveDataRef(normalizedRef, {
      dimensions: [...context.dimensions],
      format: context.format,
    });
    const dataset = {
      dimensions: resolved.dimensions,
      source: resolved.source,
    };
    cached = { key, dataset };
    return dataset;
  };
}

// 【補足】旧 API のオプションから、新しいレジストリを組み立てる。
function createLegacyRegistry(
  options: EchartsFullDataRendererOptions,
): ChartRendererRegistry {
  return createMarkdownChartRegistry({
    loadECharts: adaptLegacyRuntimeLoader(options.loadEcharts),
    resolveDataRef: adaptLegacyDataResolver(options.resolveDataRef),
    validateDataRef: isSupportedLegacyDataRef,
  });
}

// 【補足】旧形式 ```echarts-fulldata の中身（ECharts の option そのものの JSON）を、新形式
// ```markdown-chart の `{ version: 1, renderer: 'echarts', spec }` に包み直す。既に新形式
// （version/data/option を持つ）や JSON でないものは、そのまま echarts-fulldata として渡す。
function normalizeLegacyEchartsSource(source: string): {
  readonly language: string;
  readonly source: string;
} {
  try {
    const parsed = JSON.parse(source) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      !('version' in parsed && 'data' in parsed && 'option' in parsed)
    ) {
      return {
        language: 'markdown-chart',
        source: JSON.stringify({
          version: 1,
          renderer: 'echarts',
          spec: parsed,
        }),
      };
    }
  } catch {
    // Let the shared strict parser produce the user-facing error.
    // ユーザー向けのエラーは、共通の厳格なパーサーに出させる（ここでは握りつぶして元のまま渡す）。
  }
  return { language: ECHARTS_FULLDATA_LANGUAGE, source };
}

function reportMarkdownChartError(error: unknown): void {
  console.error('[web-shell] markdown-chart render failed:', error);
}

// 【補足】コードブロック 1 つ分のチャートを、自前の Provider で包んで描画する（旧 API 用。最小高さ 360px）。
function MarkdownChartCodeBlock({
  registry,
  language,
  source,
  streaming,
  theme,
}: {
  readonly registry: ChartRendererRegistry;
  readonly language: string;
  readonly source: string;
  readonly streaming: boolean;
  readonly theme: WebShellTheme;
}): ReactElement {
  const { t } = useI18n();
  const labels = useWebShellMarkdownChartLabels();
  return (
    <MarkdownChartProvider
      registry={registry}
      theme={theme}
      streaming={streaming}
      loadingLabel={t('echartsChart.rendering')}
      labels={labels}
      onError={reportMarkdownChartError}
    >
      <MarkdownChartBlock
        language={language}
        source={source}
        streaming={streaming}
        style={{ minHeight: 360 }}
      />
    </MarkdownChartProvider>
  );
}

// 【補足】options が変わったときだけレジストリを作り直す（useMemo）旧 API 用のラッパー。
function LegacyMarkdownChartCodeBlock({
  options,
  language,
  source,
  streaming,
  theme,
}: {
  readonly options: EchartsFullDataRendererOptions;
  readonly language: string;
  readonly source: string;
  readonly streaming: boolean;
  readonly theme: WebShellTheme;
}): ReactElement {
  const registry = useMemo(() => createLegacyRegistry(options), [options]);
  return (
    <MarkdownChartCodeBlock
      registry={registry}
      language={language}
      source={source}
      streaming={streaming}
      theme={theme}
    />
  );
}

// 【補足】旧 API: カスタムのコードブロック描画器（CodeBlockRenderer）として、アシスタント発言内の
// ```echarts-fulldata ブロックだけを描画し、それ以外は undefined（他の描画器に任せる）を返す。
// 未完了（ストリーミング中）のブロックは変換せずに渡す。
/**
 * @deprecated Configure `markdown.chart.registry` with
 * `createMarkdownChartRegistry` instead.
 *
 * 日本語
 * 非推奨。代わりに `createMarkdownChartRegistry` で `markdown.chart.registry` を設定すること。
 */
export function createEchartsFullDataRenderer(
  options: EchartsFullDataRendererOptions = {},
): CodeBlockRenderer {
  return function renderEchartsFullDataBlock(
    info: WebShellCodeBlockRenderInfo,
  ) {
    if (
      info.source !== 'assistant' ||
      info.language.toLowerCase() !== ECHARTS_FULLDATA_LANGUAGE
    ) {
      return undefined;
    }
    const normalized = info.isIncomplete
      ? { language: ECHARTS_FULLDATA_LANGUAGE, source: info.code }
      : normalizeLegacyEchartsSource(info.code);
    return (
      <LegacyMarkdownChartCodeBlock
        options={options}
        language={normalized.language}
        source={normalized.source}
        streaming={info.isIncomplete}
        theme={info.theme}
      />
    );
  };
}

// 【補足】旧 API: ECharts の option を直接受け取ってチャートを描く React コンポーネント。
// loadEcharts を ref 経由で呼ぶ安定した関数に包むのは、呼び出し側が毎回新しい関数を渡しても
// レジストリを作り直さない（チャートを再初期化しない）ため。
/**
 * @deprecated Configure `markdown.chart.registry` and emit a Markdown chart
 * fence instead.
 *
 * 日本語
 * 非推奨。代わりに `markdown.chart.registry` を設定し、Markdown のチャート用コードフェンスを出力すること。
 */
export function EchartsFullDataBlock({
  option,
  parseError,
  isStreaming = false,
  theme,
  loadEcharts,
}: EchartsFullDataBlockProps): ReactElement {
  const loadEchartsRef = useRef(loadEcharts);
  loadEchartsRef.current = loadEcharts;
  const hasLoadEcharts = loadEcharts !== undefined;
  const stableLoadEcharts = useMemo<EchartsRuntimeLoader | undefined>(
    () =>
      hasLoadEcharts
        ? () => {
            const current = loadEchartsRef.current;
            if (!current) {
              throw new Error('Chart runtime is unavailable.');
            }
            return current();
          }
        : undefined,
    [hasLoadEcharts],
  );
  const registry = useMemo(
    () => createLegacyRegistry({ loadEcharts: stableLoadEcharts }),
    [stableLoadEcharts],
  );
  if (parseError && !isStreaming) {
    return <div role="alert">{parseError}</div>;
  }
  return (
    <MarkdownChartCodeBlock
      registry={registry}
      language="markdown-chart"
      source={JSON.stringify({
        version: 1,
        renderer: 'echarts',
        spec: option ?? {},
      })}
      streaming={isStreaming}
      theme={theme}
    />
  );
}
