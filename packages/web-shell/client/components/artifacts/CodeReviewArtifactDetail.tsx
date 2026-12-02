import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { isSafeHref, Markdown } from '../messages/Markdown';
import {
  getImageMimeTypeFromPath,
  readWorkspaceFileAsBlob,
} from './artifactUtils';
import styles from './CodeReviewArtifactDetail.module.css';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';

// 【補足】このファイルの役割: CLI の `/review`（コードレビュー）が保存する JSON 成果物
// （schemaVersion 1 の code review document）を検証付きでパースし、判定（verdict）・件数・
// 指摘（findings）一覧・証拠画像を表示する右パネル用ビュー。
// 「Markdown レポートを開く」ボタンで .qwen/reviews/ 配下の .md レポートも表示できる。
// 主な呼び出し元: ./ArtifactPanel.tsx の ArtifactDetail()（isCodeReviewArtifact() が真のとき）。
// parseCodeReviewDocument() は ./codeReviewContract.test.ts で CLI 側との契約（フィクスチャ）検証にも使われる。
// 設計方針は「fail closed（不明な値が来たら表示せずエラーにする）」。

// Hand-duplicated from the CLI's canonical lists in
// packages/cli/src/commands/review/findings.ts. The parser below fails closed
// on any value missing here, so when the CLI adds one, update this copy and
// the contract fixture (__fixtures__/code-review-artifact-v1.json) with it.
// The CLI-side vocabulary snapshot (packages/cli/src/commands/review/findings.test.ts)
// turns red on that change and names this file.
//
// 日本語
// CLI 側の正規リスト packages/cli/src/commands/review/findings.ts から手作業で複製したもの。
// 下のパーサーはここに無い値を受け取ると fail closed（エラー扱い）になるため、CLI が値を追加したら
// このコピーと契約フィクスチャ（__fixtures__/code-review-artifact-v1.json）も一緒に更新すること。
// CLI 側の語彙スナップショット（packages/cli/src/commands/review/findings.test.ts）はその変更で
// 失敗し、このファイル名を示す。
// 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、下の
// `(typeof SEVERITIES)[number]` で要素の文字列リテラルのユニオン型（'Critical' | 'Suggestion' | ...）
// を導出している。Java の enum に相当する値と型を 1 か所で定義するための TypeScript の定石。
const SEVERITIES = ['Critical', 'Suggestion', 'Nice to have'] as const;
const CONFIDENCES = ['high', 'low'] as const;
const SOURCES = ['review', 'build', 'test', 'probe', 'lint'] as const;
const OUTCOMES = ['fixed', 'skipped', 'no_change_needed'] as const;

type Severity = (typeof SEVERITIES)[number];
type Confidence = (typeof CONFIDENCES)[number];
type Source = (typeof SOURCES)[number];
type Outcome = (typeof OUTCOMES)[number];

// 【補足】指摘の位置。file は必須、line（1 始まりの行番号）と anchor（シンボル名などの目印）は任意。
interface FindingLocation {
  file: string;
  line?: number;
  anchor?: string;
}

// 【補足】1 件のレビュー指摘。severity（重大度）・confidence（確信度）・source（指摘の出所:
// レビュー/ビルド/テスト等）・要約・失敗シナリオなどを持つ。outcome は --fix 等で適用した結果。
interface ReviewFinding {
  id: string;
  severity: Severity;
  confidence: Confidence;
  source: Source;
  summary: string;
  shortSummary: string;
  failureScenario: string;
  /** The executed evidence that settled the verdict, or its `not run` line. （判定を確定させた実行済みの証拠。実行していなければ `not run` の行） */
  witness?: string;
  suggestedFix?: string;
  /**
   * The acceptance criterion the suggested fix owes: the test that must go
   * red if the fix is removed.
   *
   * 日本語
   * 提案された修正が満たすべき受け入れ条件。修正を取り除いたら失敗（red）になるべきテスト。
   */
  fixWitness?: string;
  category?: string;
  locations: FindingLocation[];
  /** Local evidence paths; rendered as workspace images where possible. （ローカルの証拠ファイルのパス。可能ならワークスペースの画像として表示する） */
  assetFiles?: string[];
  assets?: string[];
  outcome?: Outcome;
  outcomeNote?: string;
  heldByMeasurement?: { file: string };
}

// 【補足】件数の集計。Record<Severity, number> は「キーが Severity の各値、値が number」の
// オブジェクト型（Java の EnumMap<Severity, Integer> に近い）。
interface ReviewCounts {
  total: number;
  bySeverity: Record<Severity, number>;
  byConfidence: Record<Confidence, number>;
  held: number;
}

// Only fields the renderer displays are validated: every required field here
// can fail the whole document, so the fail-closed surface stays no larger
// than the visible one. Fields the CLI persists but this view ignores
// (verdict.downgraded, verdict.body, remediation, outcomesRecorded,
// counts.byOutcome, ...) are deliberately absent and pass through unchecked.
//
// 日本語
// 検証するのはこのレンダラーが表示するフィールドだけ。ここで必須にしたフィールドは 1 つでも不正なら
// 文書全体を失敗させうるため、fail closed の対象範囲を表示範囲より広げないようにしている。
// CLI が保存するがこのビューで使わないフィールド（verdict.downgraded, verdict.body, remediation,
// outcomesRecorded, counts.byOutcome など）は意図的に定義しておらず、検査せずに素通しする。
interface CodeReviewDocument {
  schemaVersion: 1;
  target: string;
  effort: string;
  verdict: {
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
    verdictLine: string;
    baseEvent: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
    cappedBy: string[];
  };
  findings: ReviewFinding[];
  counts: ReviewCounts;
  markdownReportPath: string;
}

// 【補足】以下は `unknown`（型不明の値）を検証しながら目的の型へ絞り込む小さなバリデータ群。
// 不正なら label（JSON 上の位置、例 `findings[0].id`）を含むメッセージで Error を投げる。
// JSON.parse の結果は信用できない外部入力として扱う、という方針の実装。
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return string(value, label);
}

function integer(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

// 【補足】行番号は 1 始まりなので 0 を拒否する（integer() で負数は既に拒否済み）。
function lineNumber(value: unknown, label: string): number {
  const line = integer(value, label);
  if (line === 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return line;
}

// The one field that becomes a file read. The daemon enforces workspace
// containment, but the document's own contract is checked here like every
// other field: relative, no traversal, the durable report's extension, and
// the directory the writer guarantees — save-artifact confines its report to
// .qwen/reviews/, so the renderer never follows a report the CLI would not
// have written.
//
// 日本語
// ファイル読み込みにつながる唯一のフィールド。ワークスペース外へのアクセスはデーモン側でも防いでいるが、
// 他のフィールドと同様に文書自体の契約もここで検査する: 相対パスであること、`..` による
// ディレクトリ遡り（path traversal）が無いこと、永続レポートの拡張子（.md）であること、
// そして書き手が保証するディレクトリであること。save-artifact はレポートを .qwen/reviews/ に
// 限定して保存するので、CLI が書くはずのないレポートをレンダラーが辿ることはない。
function markdownReportPath(value: unknown): string {
  const path = string(value, 'markdownReportPath');
  if (
    path.startsWith('/') ||
    path.split('/').includes('..') ||
    !path.endsWith('.md')
  ) {
    throw new Error(
      'markdownReportPath must be a relative .md path without ".." segments.',
    );
  }
  if (!path.startsWith('.qwen/reviews/')) {
    throw new Error('markdownReportPath must be a file under .qwen/reviews/.');
  }
  return path;
}

// 【補足】ジェネリクス `<T extends string>` で、許可リスト allowed の要素型（文字列リテラルのユニオン）を
// そのまま戻り値の型にする。許可リスト外の値なら Error。
function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${label} has an unsupported value.`);
  }
  return value as T;
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value.map((entry, index) => string(entry, `${label}[${index}]`));
}

// 【補足】keys に列挙したキーそれぞれについて非負整数を検証し、Record<T, number> を組み立てる。
// 余分なキーは無視され、足りないキーは integer() が undefined を拒否してエラーになる。
function countRecord<T extends string>(
  value: unknown,
  keys: readonly T[],
  label: string,
): Record<T, number> {
  const source = object(value, label);
  return Object.fromEntries(
    keys.map((key) => [key, integer(source[key], `${label}.${key}`)]),
  ) as Record<T, number>;
}

// 【補足】findings[index] の 1 件を検証して ReviewFinding に変換する。
// locations は 1 件以上必須。任意フィールドは `...(条件 ? { key: 値 } : {})` というスプレッド構文で
// 「値があるときだけプロパティを付ける」形にしている（undefined のキーを作らないため）。
function parseFinding(value: unknown, index: number): ReviewFinding {
  const label = `findings[${index}]`;
  const source = object(value, label);
  if (!Array.isArray(source['locations']) || source['locations'].length === 0) {
    throw new Error(`${label}.locations must be a non-empty array.`);
  }
  const locations = source['locations'].map((entry, locationIndex) => {
    const location = object(entry, `${label}.locations[${locationIndex}]`);
    return {
      file: string(
        location['file'],
        `${label}.locations[${locationIndex}].file`,
      ),
      ...(location['line'] === undefined
        ? {}
        : {
            line: lineNumber(
              location['line'],
              `${label}.locations[${locationIndex}].line`,
            ),
          }),
      ...(optionalString(
        location['anchor'],
        `${label}.locations[${locationIndex}].anchor`,
      )
        ? { anchor: location['anchor'] as string }
        : {}),
    };
  });
  const outcome =
    source['outcome'] === undefined
      ? undefined
      : enumValue(source['outcome'], OUTCOMES, `${label}.outcome`);
  return {
    id: string(source['id'], `${label}.id`),
    severity: enumValue(source['severity'], SEVERITIES, `${label}.severity`),
    confidence: enumValue(
      source['confidence'],
      CONFIDENCES,
      `${label}.confidence`,
    ),
    source: enumValue(source['source'], SOURCES, `${label}.source`),
    summary: string(source['summary'], `${label}.summary`),
    shortSummary: string(source['shortSummary'], `${label}.shortSummary`),
    failureScenario: string(
      source['failureScenario'],
      `${label}.failureScenario`,
    ),
    ...(optionalString(source['witness'], `${label}.witness`)
      ? { witness: source['witness'] as string }
      : {}),
    ...(optionalString(source['suggestedFix'], `${label}.suggestedFix`)
      ? { suggestedFix: source['suggestedFix'] as string }
      : {}),
    ...(optionalString(source['fixWitness'], `${label}.fixWitness`)
      ? { fixWitness: source['fixWitness'] as string }
      : {}),
    ...(optionalString(source['category'], `${label}.category`)
      ? { category: source['category'] as string }
      : {}),
    locations,
    ...(source['assetFiles'] === undefined
      ? {}
      : {
          assetFiles: stringArray(source['assetFiles'], `${label}.assetFiles`),
        }),
    ...(source['assets'] === undefined
      ? {}
      : { assets: stringArray(source['assets'], `${label}.assets`) }),
    ...(outcome ? { outcome } : {}),
    ...(optionalString(source['outcomeNote'], `${label}.outcomeNote`)
      ? { outcomeNote: source['outcomeNote'] as string }
      : {}),
    ...(source['heldByMeasurement'] === undefined
      ? {}
      : {
          heldByMeasurement: {
            file: string(
              object(source['heldByMeasurement'], `${label}.heldByMeasurement`)[
                'file'
              ],
              `${label}.heldByMeasurement.file`,
            ),
          },
        }),
  };
}

// 【補足】成果物ファイルの文字列（JSON）をパースし、CodeReviewDocument に検証・変換する公開関数。
// 手順: (1) JSON.parse（失敗時は "Malformed code review JSON" エラー）→ (2) schemaVersion が 1 か確認
// → (3) verdict / findings / counts / markdownReportPath を各バリデータで検証。
// どこか 1 か所でも不正なら例外を投げ、呼び出し側（下のコンポーネントの useMemo）がエラー表示に切り替える。
export function parseCodeReviewDocument(content: string): CodeReviewDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(
      `Malformed code review JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const root = object(parsed, 'Code review document');
  if (root['schemaVersion'] !== 1) {
    throw new Error(
      `Unsupported code review schemaVersion: ${JSON.stringify(root['schemaVersion'])}. Expected 1.`,
    );
  }
  if (!Array.isArray(root['findings'])) {
    throw new Error('findings must be an array.');
  }
  const verdict = object(root['verdict'], 'verdict');
  const counts = object(root['counts'], 'counts');
  return {
    schemaVersion: 1,
    target: string(root['target'], 'target'),
    effort: string(root['effort'], 'effort'),
    verdict: {
      event: enumValue(
        verdict['event'],
        ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'],
        'verdict.event',
      ),
      verdictLine: string(verdict['verdictLine'], 'verdict.verdictLine'),
      baseEvent: enumValue(
        verdict['baseEvent'],
        ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'],
        'verdict.baseEvent',
      ),
      cappedBy: stringArray(verdict['cappedBy'], 'verdict.cappedBy'),
    },
    findings: root['findings'].map(parseFinding),
    counts: {
      total: integer(counts['total'], 'counts.total'),
      bySeverity: countRecord(
        counts['bySeverity'],
        SEVERITIES,
        'counts.bySeverity',
      ),
      byConfidence: countRecord(
        counts['byConfidence'],
        CONFIDENCES,
        'counts.byConfidence',
      ),
      held: integer(counts['held'], 'counts.held'),
    },
    markdownReportPath: markdownReportPath(root['markdownReportPath']),
  };
}

// 【補足】コードレビュー成果物の詳細ビュー本体。
// workspacePath: 成果物 JSON のワークスペース相対パス。artifactVersion: 成果物の版（変わると再読込）。
// workspaceActions: ワークスペースのファイル読み込み等を行う操作群（./useArtifactWorkspaceTarget.ts）。
// 状態は大きく 3 系統: 成果物本体（content/loadError/artifactTruncated）、絞り込みフィルター
// （severity/confidence）、Markdown レポート表示（report*）。
// reportRequest は「最新のレポート読み込み要求の番号」で、古い非同期応答を捨てるための世代カウンター。
export function CodeReviewArtifactDetail({
  workspacePath,
  artifactVersion,
  workspaceActions,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
}) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const [content, setContent] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [artifactTruncated, setArtifactTruncated] = useState(false);
  const [severity, setSeverity] = useState<'all' | Severity>('all');
  const [confidence, setConfidence] = useState<'all' | Confidence>('all');
  const [reportPath, setReportPath] = useState<string | null>(null);
  const [reportContent, setReportContent] = useState<string | null>(null);
  const [reportError, setReportError] = useState<string | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const reportRequest = useRef(0);

  // `t` is deliberately NOT a dependency: i18n memoizes it per language, and
  // including it would re-read the artifact and reset every filter on a
  // language switch. The truncated message is resolved at render time.
  //
  // 日本語
  // `t` は意図的に依存配列に含めない。i18n は言語ごとに t をメモ化しているため、含めると
  // 言語切り替えのたびに成果物を読み直し、すべてのフィルターがリセットされてしまう。
  // 切り詰め（truncated）時のメッセージは描画時に解決する。
  // 【補足】この effect はパス・版が変わるたびに状態を全リセットしてから成果物を読み込む。
  // cancelled フラグで、アンマウント後や次の読み込み開始後に届いた古い Promise の結果を無視する
  // （React の useEffect のクリーンアップ関数が cancelled = true にする）。
  // ファイルが大きすぎて切り詰められた場合は、壊れた JSON をパースせずに専用エラーを表示する。
  useEffect(() => {
    let cancelled = false;
    reportRequest.current += 1;
    setContent(null);
    setLoadError(null);
    setArtifactTruncated(false);
    setSeverity('all');
    setConfidence('all');
    setReportPath(null);
    setReportContent(null);
    setReportError(null);
    setReportLoading(false);
    workspaceActions
      .readWorkspaceFile(workspacePath)
      .then((file) => {
        if (cancelled) return;
        if (file.truncated) {
          setArtifactTruncated(true);
          return;
        }
        setContent(file.content);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
      reportRequest.current += 1;
    };
  }, [artifactVersion, workspaceActions, workspacePath]);

  // 【補足】content が変わったときだけパースし直す（useMemo）。例外は捕まえて { error } として返し、
  // 描画側でエラー画面とフォールバック（.md レポートを開く）に切り替える。
  const parsed = useMemo(() => {
    if (content === null) return null;
    try {
      return { document: parseCodeReviewDocument(content), error: null };
    } catch (error) {
      return {
        document: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, [content]);

  // 【補足】Markdown レポートを読み込んで表示する。request 番号を採番し、応答到着時に
  // 最新の要求でなければ（「戻る」押下や別要求の後なら）結果を破棄する。
  const openReport = (path: string) => {
    const request = ++reportRequest.current;
    setReportPath(path);
    setReportContent(null);
    setReportError(null);
    setReportLoading(true);
    workspaceActions
      .readWorkspaceFile(path)
      .then((file) => {
        if (request !== reportRequest.current) return;
        if (file.truncated) {
          setReportError(t('codeReview.reportTruncated'));
        } else {
          setReportContent(file.content);
        }
      })
      .catch((error: unknown) => {
        if (request !== reportRequest.current) return;
        setReportError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (request === reportRequest.current) setReportLoading(false);
      });
  };

  // 【補足】レポート表示モード: 「戻る」ボタン + パス + Markdown 本文（またはエラー）を表示する。
  // 「戻る」でも reportRequest を進め、読み込み中の応答が後から画面を上書きしないようにする。
  if (reportContent !== null || reportError) {
    return (
      <div className={styles.report}>
        <button
          type="button"
          className={styles.secondaryButton}
          onClick={() => {
            reportRequest.current += 1;
            setReportPath(null);
            setReportContent(null);
            setReportError(null);
            setReportLoading(false);
          }}
        >
          {t('codeReview.back')}
        </button>
        <div className={styles.path}>{reportPath}</div>
        {reportError ? (
          <div className={styles.error} role="alert">
            {reportError}
          </div>
        ) : (
          <Markdown content={reportContent ?? ''} />
        )}
      </div>
    );
  }

  const loadFailure = artifactTruncated
    ? t('codeReview.artifactTruncated')
    : loadError;
  if (loadFailure || parsed?.error) {
    // The document that names the durable report failed to load, so derive
    // the report from the artifact path by the same-stem convention
    // save-artifact is invoked with: a truncated or unparsable artifact must
    // not become a dead end when its Markdown report is still readable.
    //
    // 日本語
    // 永続レポートの場所を記した文書自体の読み込みに失敗したので、save-artifact 呼び出し時の
    // 「同じ語幹（stem）」の規約に従って成果物のパスからレポートのパスを導く
    // （例: foo.json → foo.md）。切り詰められた・パースできない成果物でも、Markdown レポートが
    // 読めるなら行き止まりにしないため。
    const fallbackReport = workspacePath.endsWith('.json')
      ? `${workspacePath.slice(0, -'.json'.length)}.md`
      : null;
    return (
      <div className={styles.errorFallback}>
        <div className={styles.error} role="alert">
          <strong>{t('codeReview.loadErrorTitle')}</strong>
          <span>{loadFailure ?? parsed?.error}</span>
        </div>
        {fallbackReport && (
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => openReport(fallbackReport)}
            disabled={reportLoading}
          >
            {reportLoading
              ? t('codeReview.loadingReport')
              : t('codeReview.openReport')}
          </button>
        )}
      </div>
    );
  }
  if (!parsed?.document) {
    return <div className={styles.empty}>{t('codeReview.loading')}</div>;
  }

  // 【補足】パース成功時の通常表示。選択中の重大度・確信度フィルターで指摘を絞り込み、
  // 概要（判定行・対象・effort）→ 件数メトリクス → 判定の上限理由（cappedBy）→ フィルター →
  // 指摘カード一覧の順に描画する。assets は URL（isSafeHref で安全なスキームのみリンク化）、
  // assetFiles はワークスペース内のローカル証拠ファイル（EvidenceFile で画像表示）。
  const reviewDocument = parsed.document;
  const findings = reviewDocument.findings.filter(
    (finding) =>
      (severity === 'all' || finding.severity === severity) &&
      (confidence === 'all' || finding.confidence === confidence),
  );

  return (
    <div className={styles.root}>
      <section className={styles.summary}>
        <div>
          <div className={styles.eyebrow}>
            {t('codeReview.authoritativeVerdict')}
          </div>
          <h2 className={styles.verdict}>
            {reviewDocument.verdict.verdictLine}
          </h2>
          <div className={styles.meta}>
            {t('codeReview.targetEffort', {
              target: reviewDocument.target,
              effort: reviewDocument.effort,
            })}
          </div>
        </div>
        <button
          type="button"
          className={styles.primaryButton}
          onClick={() => openReport(reviewDocument.markdownReportPath)}
          disabled={reportLoading}
        >
          {reportLoading
            ? t('codeReview.loadingReport')
            : t('codeReview.openReport')}
        </button>
      </section>

      <section
        className={styles.metrics}
        aria-label={t('codeReview.reviewCounts')}
      >
        <Metric
          label={t('codeReview.total')}
          value={reviewDocument.counts.total}
        />
        {SEVERITIES.map((value) => (
          <Metric
            key={value}
            label={value}
            value={reviewDocument.counts.bySeverity[value]}
          />
        ))}
        {CONFIDENCES.map((value) => (
          <Metric
            key={value}
            label={t('codeReview.confidence', { value })}
            value={reviewDocument.counts.byConfidence[value]}
          />
        ))}
        <Metric
          label={t('codeReview.held')}
          value={reviewDocument.counts.held}
        />
      </section>

      <section className={styles.caps}>
        <span className={styles.eyebrow}>{t('codeReview.caps')}</span>
        <span>
          {reviewDocument.verdict.cappedBy.length > 0
            ? reviewDocument.verdict.cappedBy.join(', ')
            : t('codeReview.none')}
        </span>
      </section>

      <div className={styles.filters}>
        <label>
          {t('codeReview.severity')}
          <select
            aria-label={t('codeReview.severity')}
            value={severity}
            onChange={(event) =>
              setSeverity(event.target.value as 'all' | Severity)
            }
          >
            <option value="all">{t('codeReview.all')}</option>
            {SEVERITIES.map((value) => (
              <option key={value} value={value}>
                {value} ({reviewDocument.counts.bySeverity[value]})
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('codeReview.confidenceLabel')}
          <select
            aria-label={t('codeReview.confidenceLabel')}
            value={confidence}
            onChange={(event) =>
              setConfidence(event.target.value as 'all' | Confidence)
            }
          >
            <option value="all">{t('codeReview.all')}</option>
            {CONFIDENCES.map((value) => (
              <option key={value} value={value}>
                {value} ({reviewDocument.counts.byConfidence[value]})
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className={styles.findings}>
        {findings.length === 0 ? (
          <div className={styles.empty}>{t('codeReview.noMatches')}</div>
        ) : (
          findings.map((finding) => (
            <article key={finding.id} className={styles.finding}>
              <div className={styles.findingHeader}>
                <span className={styles.severity}>{finding.severity}</span>
                <span>
                  {t('codeReview.confidence', {
                    value: finding.confidence,
                  })}
                </span>
                <span>{t('codeReview.source', { value: finding.source })}</span>
                {finding.category && <span>{finding.category}</span>}
              </div>
              <h3>{finding.summary}</h3>
              <Detail
                label={t('codeReview.failureScenario')}
                value={finding.failureScenario}
              />
              {finding.witness && (
                <Detail
                  label={t('codeReview.witness')}
                  value={finding.witness}
                />
              )}
              {finding.suggestedFix && (
                <Detail
                  label={t('codeReview.suggestedFix')}
                  value={finding.suggestedFix}
                />
              )}
              {finding.fixWitness && (
                <Detail
                  label={t('codeReview.fixWitness')}
                  value={finding.fixWitness}
                />
              )}
              {finding.outcome && (
                <Detail
                  label={t('codeReview.outcome')}
                  value={`${finding.outcome}${finding.outcomeNote ? ` — ${finding.outcomeNote}` : ''}`}
                />
              )}
              {finding.heldByMeasurement && (
                <Detail
                  label={t('codeReview.heldByMeasurement')}
                  value={finding.heldByMeasurement.file}
                />
              )}
              <div className={styles.detailBlock}>
                <strong>{t('codeReview.locations')}</strong>
                <ul>
                  {finding.locations.map((location, index) => (
                    <li
                      key={`${location.file}:${location.line ?? ''}:${index}`}
                    >
                      <code>
                        {location.file}
                        {location.line === undefined ? '' : `:${location.line}`}
                      </code>
                      {location.anchor && <span> — {location.anchor}</span>}
                    </li>
                  ))}
                </ul>
              </div>
              {((finding.assets && finding.assets.length > 0) ||
                (finding.assetFiles && finding.assetFiles.length > 0)) && (
                <div className={styles.detailBlock}>
                  <strong>{t('codeReview.evidence')}</strong>
                  <ul>
                    {(finding.assets ?? []).map((asset, index) => (
                      <li key={`${asset}-${index}`}>
                        {isSafeHref(asset) ? (
                          <a
                            href={asset}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(event) => openExternalLink(event, asset)}
                          >
                            {asset}
                          </a>
                        ) : (
                          <span className={styles.notLinked}>
                            {asset} ({t('codeReview.notLinked')})
                          </span>
                        )}
                      </li>
                    ))}
                    {(finding.assetFiles ?? []).map((file, index) => (
                      <EvidenceFile
                        key={`${file}-${index}`}
                        path={file}
                        workspaceActions={workspaceActions}
                      />
                    ))}
                  </ul>
                </div>
              )}
            </article>
          ))
        )}
      </div>
    </div>
  );
}

// A local evidence file (`assetFiles`): an inline image when the workspace
// file is readable, the bare path when it is not. Local evidence usually
// lives under `.qwen/tmp/`, which review cleanup removes, so a path that no
// longer resolves is an ordinary state — the caption stays either way.
//
// 日本語
// ローカルの証拠ファイル（`assetFiles`）: ワークスペースのファイルが読めればインライン画像、
// 読めなければパスだけを表示する。ローカル証拠は通常 `.qwen/tmp/` 配下にあり、レビュー後の
// 後片付けで削除されるため、パスが解決できないのは普通の状態であり、キャプションはどちらでも残す。
// 【補足】画像拡張子でなければ（mimeType が無ければ）読み込まない。読めたバイト列から
// URL.createObjectURL で blob: URL を作り、クリーンアップで revokeObjectURL してメモリを解放する。
// 読み込み失敗は .catch(() => {}) で黙って無視する（パス表示だけになる）。
function EvidenceFile({
  path,
  workspaceActions,
}: {
  path: string;
  workspaceActions: ArtifactWorkspaceActions;
}) {
  const mimeType = getImageMimeTypeFromPath(path);
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!mimeType) return;
    let cancelled = false;
    let objectUrl: string | undefined;
    readWorkspaceFileAsBlob(
      (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
      path,
      mimeType,
      {
        statFile: (filePath) => workspaceActions.stat(filePath),
        isCancelled: () => cancelled,
      },
    )
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mimeType, path, workspaceActions]);

  return (
    <li>
      {src && <img className={styles.evidenceImage} src={src} alt={path} />}
      <code>{path}</code>
    </li>
  );
}

// 【補足】件数メトリクス 1 個（数値 + ラベル）を表示する小さな表示用コンポーネント。
function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className={styles.metric}>
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

// 【補足】指摘カード内の「ラベル + 本文」1 ブロックを表示する小さな表示用コンポーネント。
function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.detailBlock}>
      <strong>{label}</strong>
      <p>{value}</p>
    </div>
  );
}
