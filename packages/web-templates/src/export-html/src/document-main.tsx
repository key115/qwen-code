// 【補足】このファイルの役割: `/export html` で書き出した HTML ファイルをブラウザで開いたときに動く
// レンダラー（描画プログラム）のエントリポイント。export-html/build.mjs が esbuild でこれを
// export-transcript-document.js（IIFE 1 ファイル）にバンドルし、HTML からは unpkg 経由で SRI 付きで読み込まれる。
// 処理の流れ:
// 1. HTML 内の <script id="transcript-document">（JSON の会話データ。CLI の
//    packages/cli/src/ui/utils/export/formatters/html.ts が埋め込む）を読み、parseDocument() で厳格に検証する。
// 2. 検証に通れば DocumentApp を描画。会話本体は web-shell の WebShellTranscript を renderMode="document"
//    （読み取り専用・軽量モード）で再利用し、右側にセッション情報を表示する。
// 3. 失敗したら DocumentError（「開けません」表示）に切り替える。
// body の data-render-complete 属性（'true' / 'error'）で描画完了を外部（テスト等）に知らせる。
import './document-styles.css';
import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
// Transcript-only subpath: the package root also pulls in the interactive
// shell (App, daemon providers, editor chrome), which a read-only export
// never uses. Keep this import narrow so the inlined runtime stays small
// (see https://github.com/QwenLM/qwen-code/issues/11031).
//
// 日本語
// トランスクリプト専用のサブパスを使う。パッケージのルートは対話シェル（App、デーモン用 Provider、エディタ周りの UI）
// も引き込むが、読み取り専用のエクスポートではそれらを一切使わない。インライン化されるランタイムを小さく保つため、
// この import は狭くしておくこと（https://github.com/QwenLM/qwen-code/issues/11031 参照）。
import { WebShellTranscript } from '@qwen-code/web-shell/transcript';

// 【補足】`declare const` は「この変数は実行時に存在する」と TypeScript に伝えるだけの宣言。
// 実際の値はビルド時に esbuild の define で文字列/数値リテラルに置換される（build.mjs 参照）。
declare const __EXPORT_TRANSCRIPT_RENDERER_VERSION__: string;
declare const __EXPORT_TRANSCRIPT_MAX_BLOCKS__: number;
declare const __EXPORT_TRANSCRIPT_MAX_ENVELOPE_BYTES__: number;

// 【補足】HTML に埋め込まれる会話データ（エンベロープ）の型。blocks が会話の各要素（ユーザー発言、
// アシスタント応答、ツール呼び出しなど）、metadata が右側パネルに出すセッション情報。
// `1 | 2` はリテラル型のユニオンで、「1 か 2 のどちらかの数値だけ」を許す（Java の enum に近い使い方）。
interface ExportTranscriptDocument {
  schemaVersion: 1 | 2;
  rendererVersion: string;
  blocks: DaemonTranscriptBlock[];
  metadata: {
    title?: string;
    startedAt?: string;
    exportedAt: string;
    complete: boolean;
    truncated: boolean;
    projectName?: string;
    repository?: string;
    gitBranch?: string;
    model?: string;
    channel?: string;
    promptCount?: number;
    contextUsagePercent?: number;
    contextWindowSize?: number;
    totalTokens?: number;
    filesWritten?: number;
    linesAdded?: number;
    linesRemoved?: number;
  };
}

type DocumentTheme = 'light' | 'dark';

const DOCUMENT_THEME_STORAGE_KEY = 'qwen-export-theme';

// 【補足】戻り値の `value is ...` は「型ガード」。true を返した後の呼び出し側では、TypeScript が
// value をその型として扱える（Java の instanceof 後のキャストを自動でやってくれるイメージ）。
function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalNonNegativeNumber(
  value: unknown,
): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0)
  );
}

// 【補足】ブロックに このレンダラーが理解できない meta（付加情報）が付いていないかを判定する。
// - meta が無ければ問題なし。
// - schemaVersion 1 では meta 自体が未対応なので、あれば不可。
// - schemaVersion 2 で許されるのは「ユーザー発言ブロックの meta が { source: 'cron' } だけ」の場合のみ
//   （スケジュール実行由来の発言を示す印）。それ以外のキーや値があれば不可。
// 未知の情報を黙って無視せず拒否することで、表示内容が誤解を招くのを防ぐ。
function hasUnsupportedMetadata(block: unknown, schemaVersion: 1 | 2): boolean {
  if (block === null || typeof block !== 'object' || !('meta' in block)) {
    return false;
  }
  if (schemaVersion === 1) return true;
  if (!('kind' in block) || block['kind'] !== 'user') return true;
  const metadata = block['meta'];
  if (
    metadata === null ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata)
  ) {
    return true;
  }
  const keys = Object.keys(metadata);
  return (
    keys.length !== 1 ||
    keys[0] !== 'source' ||
    (metadata as Record<string, unknown>)['source'] !== 'cron'
  );
}

// 【補足】埋め込みの会話データを読み、信用せずに検証してから返す。検証内容:
// 1. 文字列長とUTF-8 バイト数がエンベロープ上限（32 MiB）以内か。先に安価な length で弾き、次に正確なバイト数で判定。
// 2. schemaVersion が 1/2、rendererVersion がこのレンダラー自身のバージョンと一致（HTML とレンダラーの組み合わせ違いを検出）、
//    blocks が配列で上限件数以内、metadata の各項目が期待する型か。
// 3. 各ブロックに未対応の meta が無いか。
// どれかに違反したら例外を投げ、呼び出し元で DocumentError 表示に切り替わる。
function parseDocument(): ExportTranscriptDocument {
  const envelope = document.getElementById('transcript-document');
  if (!(envelope instanceof HTMLScriptElement)) {
    throw new Error('Transcript document envelope is missing.');
  }
  const serialized = envelope.textContent ?? '';
  if (serialized.length > __EXPORT_TRANSCRIPT_MAX_ENVELOPE_BYTES__) {
    throw new Error('Transcript document exceeds the envelope budget.');
  }
  if (
    new TextEncoder().encode(serialized).byteLength >
    __EXPORT_TRANSCRIPT_MAX_ENVELOPE_BYTES__
  ) {
    throw new Error('Transcript document exceeds the envelope budget.');
  }
  const value = JSON.parse(serialized) as Partial<ExportTranscriptDocument>;
  if (
    (value.schemaVersion !== 1 && value.schemaVersion !== 2) ||
    value.rendererVersion !== __EXPORT_TRANSCRIPT_RENDERER_VERSION__ ||
    !Array.isArray(value.blocks) ||
    value.blocks.length > __EXPORT_TRANSCRIPT_MAX_BLOCKS__ ||
    !value.metadata ||
    typeof value.metadata !== 'object' ||
    Array.isArray(value.metadata) ||
    !isOptionalString(value.metadata.title) ||
    !isOptionalString(value.metadata.startedAt) ||
    !isOptionalString(value.metadata.projectName) ||
    !isOptionalString(value.metadata.repository) ||
    !isOptionalString(value.metadata.gitBranch) ||
    !isOptionalString(value.metadata.model) ||
    !isOptionalString(value.metadata.channel) ||
    !isOptionalNonNegativeNumber(value.metadata.promptCount) ||
    !isOptionalNonNegativeNumber(value.metadata.contextUsagePercent) ||
    !isOptionalNonNegativeNumber(value.metadata.contextWindowSize) ||
    !isOptionalNonNegativeNumber(value.metadata.totalTokens) ||
    !isOptionalNonNegativeNumber(value.metadata.filesWritten) ||
    !isOptionalNonNegativeNumber(value.metadata.linesAdded) ||
    !isOptionalNonNegativeNumber(value.metadata.linesRemoved) ||
    typeof value.metadata.exportedAt !== 'string' ||
    typeof value.metadata.complete !== 'boolean' ||
    typeof value.metadata.truncated !== 'boolean'
  ) {
    throw new Error('Transcript document is incompatible with this renderer.');
  }
  const schemaVersion = value.schemaVersion;
  if (
    value.blocks.some((block) => hasUnsupportedMetadata(block, schemaVersion))
  ) {
    throw new Error('Transcript document has unsupported user metadata.');
  }
  return value as ExportTranscriptDocument;
}

function readInitialTheme(): DocumentTheme {
  try {
    const stored = localStorage.getItem(DOCUMENT_THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    // Local storage may be unavailable for a standalone file.
    // 単独のファイル（file:// で開いた場合など）では localStorage が使えないことがある。
  }
  return 'dark';
}

function formatDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

// 【補足】トークン数を短く表示する（例: 1000000 → '1m'、128000 → '128k'）。
function formatTokenLimit(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value >= 1_000_000) return `${value / 1_000_000}m`;
  if (value >= 1_000) return `${value / 1_000}k`;
  return String(value);
}

function MetadataItem({
  label,
  value,
}: {
  label: string;
  value: string | number | undefined;
}) {
  if (value === undefined || value === '') return null;
  return (
    <div className="document-metadata-item">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

// 【補足】右側のセッション情報パネル。値が無い項目は MetadataItem が null を返して非表示になる。
// `ExportTranscriptDocument['metadata']` はインデックスアクセス型で、interface の metadata プロパティの型を取り出す。
function DocumentMetadata({
  metadata,
}: {
  metadata: ExportTranscriptDocument['metadata'];
}) {
  // 【補足】コンテキスト使用率の表示文字列（例: '42% of 128k'）。100% 超は '>100%' と表示する。
  const contextUsage =
    metadata.contextUsagePercent === undefined
      ? undefined
      : `${metadata.contextUsagePercent > 100 ? '>100' : metadata.contextUsagePercent}%${
          metadata.contextWindowSize === undefined
            ? ''
            : ` of ${formatTokenLimit(metadata.contextWindowSize)}`
        }`;
  return (
    <aside className="document-metadata" data-document-metadata>
      <section>
        <h2>Session Info</h2>
        <dl>
          <MetadataItem
            label="Session"
            value={metadata.title ?? 'Qwen Code Chat Export'}
          />
          <MetadataItem
            label="Started"
            value={formatDate(metadata.startedAt)}
          />
          <MetadataItem
            label="Exported"
            value={formatDate(metadata.exportedAt)}
          />
          <MetadataItem label="Project" value={metadata.projectName} />
          <MetadataItem label="Repository" value={metadata.repository} />
          <MetadataItem label="Branch" value={metadata.gitBranch} />
          <MetadataItem label="Model" value={metadata.model} />
          <MetadataItem label="Channel" value={metadata.channel} />
        </dl>
      </section>
      <section>
        <h2>Statistics</h2>
        <dl>
          <MetadataItem label="Prompts" value={metadata.promptCount} />
          <MetadataItem label="Context Usage" value={contextUsage} />
          <MetadataItem
            label="Tokens"
            value={metadata.totalTokens?.toLocaleString()}
          />
        </dl>
      </section>
      <section>
        <h2>File Operations</h2>
        <dl>
          <MetadataItem label="Files modified" value={metadata.filesWritten} />
          <MetadataItem label="Lines added" value={metadata.linesAdded} />
          <MetadataItem label="Lines removed" value={metadata.linesRemoved} />
        </dl>
      </section>
    </aside>
  );
}

// 【補足】ドキュメント全体の画面。状態は 2 つ:
// - theme: ライト/ダーク。<html> のクラスに反映し、localStorage に保存（可能な場合）。
// - expanded: 折りたたみ可能なブロック（思考過程やツール出力など）を全部開くか閉じるか。
// 印刷時は beforeprint で一時的に全展開し、afterprint で元に戻す（印刷物に中身が出るように）。
// イベントハンドラは初回登録のまま使い回すので、最新の expanded は ref（expandedRef）経由で読む。
// flushSync は state 更新を即座に DOM へ反映させる React の API で、印刷ダイアログが開く前に展開を確定させるため。
function DocumentApp({ value }: { value: ExportTranscriptDocument }) {
  const [theme, setTheme] = useState<DocumentTheme>(readInitialTheme);
  const [expanded, setExpanded] = useState(true);
  const expandedRef = useRef(expanded);
  // 【補足】印刷前の展開状態の退避先。null は「印刷中ではない」を表す。
  const restoreAfterPrintRef = useRef<boolean | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.classList.toggle('light', theme === 'light');
    try {
      localStorage.setItem(DOCUMENT_THEME_STORAGE_KEY, theme);
    } catch {
      // Persistence is best-effort for standalone files.
      // 単独ファイルでは保存はベストエフォート（失敗しても無視する）。
    }
  }, [theme]);

  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);

  useEffect(() => {
    const expandForPrint = () => {
      restoreAfterPrintRef.current = expandedRef.current;
      flushSync(() => setExpanded(true));
    };
    const restoreAfterPrint = () => {
      const previous = restoreAfterPrintRef.current;
      restoreAfterPrintRef.current = null;
      if (previous !== null) flushSync(() => setExpanded(previous));
    };
    addEventListener('beforeprint', expandForPrint);
    addEventListener('afterprint', restoreAfterPrint);
    return () => {
      removeEventListener('beforeprint', expandForPrint);
      removeEventListener('afterprint', restoreAfterPrint);
    };
  }, []);

  // 【補足】タイトル設定後、次の描画フレームで body に data-render-complete="true" を付ける。
  // 自動テストやヘッドレスブラウザでの PDF 化などが「描画完了」を検知するための目印【推測】。
  useEffect(() => {
    document.title = value.metadata.title || 'Qwen Code Chat Export';
    requestAnimationFrame(() => {
      document.body.dataset.renderComplete = 'true';
    });
  }, [value.metadata.title]);

  return (
    <main className="document-shell">
      <header className="document-header">
        <div>
          <h1>{value.metadata.title || 'Qwen Code Chat Export'}</h1>
          <p>
            {value.metadata.startedAt
              ? `Started ${value.metadata.startedAt}`
              : `Exported ${value.metadata.exportedAt}`}
          </p>
        </div>
        {(!value.metadata.complete || value.metadata.truncated) && (
          <span className="document-warning">Partial export</span>
        )}
        <div className="document-actions" aria-label="Document controls">
          <button
            type="button"
            data-document-expand-all
            disabled={expanded}
            onClick={() => setExpanded(true)}
          >
            Expand all
          </button>
          <button
            type="button"
            data-document-collapse-all
            disabled={!expanded}
            onClick={() => setExpanded(false)}
          >
            Collapse all
          </button>
          <button
            type="button"
            data-document-theme-toggle
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            onClick={() =>
              setTheme((current) => (current === 'dark' ? 'light' : 'dark'))
            }
          >
            {theme === 'dark' ? 'Light theme' : 'Dark theme'}
          </button>
        </div>
      </header>
      <div className="document-content">
        <div className="document-transcript">
          <WebShellTranscript
            blocks={value.blocks}
            renderMode="document"
            compactThinking
            documentExpanded={expanded}
            theme={theme}
          />
        </div>
        <DocumentMetadata metadata={value.metadata} />
      </div>
    </main>
  );
}

function DocumentError() {
  useEffect(() => {
    document.body.dataset.renderComplete = 'error';
  }, []);
  return (
    <main className="document-error" role="alert">
      <h1>Unable to open this chat export</h1>
      <p>The file is incomplete or uses an incompatible renderer version.</p>
    </main>
  );
}

// 【補足】React のエラーバウンダリ（Error Boundary）。子コンポーネントの描画中に例外が起きると
// getDerivedStateFromError が呼ばれ、failed を true にして DocumentError を表示する。
// 関数コンポーネントでは書けない機能なので、ここだけクラスコンポーネントになっている。
class DocumentErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <DocumentError /> : this.props.children;
  }
}

const rootNode = document.getElementById('app');
if (!rootNode) throw new Error('Transcript document root is missing.');
// The inline showLoadError script marks the body 'error' when the stylesheet
// or renderer asset fails to load. Leave its alert in place rather than
// replacing it with an unstyled transcript.
// HTML 内のインラインスクリプト showLoadError は、スタイルシートやレンダラー資産の読み込みに失敗すると
// body に 'error' の印を付ける。その場合はスタイルの無いトランスクリプトで置き換えず、そのエラー表示を残す。
// 【補足】parseDocument() の例外は描画前に起きるのでエラーバウンダリでは捕まらない。そのため try/catch でも囲んでいる。
if (document.body.dataset.renderComplete !== 'error') {
  const root = createRoot(rootNode);
  try {
    root.render(
      <DocumentErrorBoundary>
        <DocumentApp value={parseDocument()} />
      </DocumentErrorBoundary>,
    );
  } catch {
    root.render(<DocumentError />);
  }
}
