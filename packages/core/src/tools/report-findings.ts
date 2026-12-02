/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `report_findings`: the review findings as a typed contract to the client,
// instead of a Markdown convention.
//
// A review's findings already exist as data once — the `qwen review findings`
// artifact — but that file lives on disk, registered after the fact via
// `record_artifact`. Every client rendering the session live (the terminal UI,
// the Web Shell transcript, ACP hosts) saw only the prose restatement, which
// is exactly the transcription surface the artifact exists to close. This tool
// is the in-band half of the same contract: one call, `{level, findings[]}`,
// values copied from the artifact, rendered by the host UI as a per-finding
// list.
//
// The second call is the reason the first is trustworthy: after fixes are
// applied, the reporter calls again with every finding carrying an `outcome`,
// and — like the artifact's own `--outcomes` merge — a PARTIAL outcome set is
// refused. A fixer that applies six of nine findings and reports six has not
// lied about any one of them; it has silently shortened the list — so an
// outcome call is also held to the active report's identity: the same ids,
// none dropped, none added.
//
// 日本語
// `report_findings`: レビュー指摘（findings）を、Markdown の慣習ではなく、型付きの契約（contract）として
// クライアントに渡すツール。
//
// レビューの指摘は既にデータとして 1 か所に存在する — `qwen review findings` の成果物（artifact）だ。
// しかしそのファイルはディスク上にあり、後から `record_artifact` で登録されるだけである。セッションを
// ライブで描画しているクライアント（ターミナル UI、Web Shell のトランスクリプト、ACP ホスト）には
// 散文で言い直した内容しか見えておらず、それはまさに成果物が無くすために存在する「書き写し」の面である。
// このツールは同じ契約のインバンド（会話内）側の半分を担う: 1 回の呼び出しで `{level, findings[]}` を渡し、
// 値は成果物からコピーし、ホスト UI が指摘ごとのリストとして描画する。
//
// 2 回目の呼び出しこそが、1 回目を信頼できるものにする: 修正の適用後、報告者はすべての指摘に `outcome`
// （結果）を付けて再度呼び出す。そして成果物自身の `--outcomes` マージと同様に、outcome が一部の指摘にしか
// 付いていない集合は拒否される。9 件中 6 件を修正して 6 件だけ報告した修正者は、個々の指摘について嘘は
// ついていないが、リストを黙って短くしている。そのため outcome 付きの呼び出しは、現在アクティブな報告の
// 同一性（identity）にも縛られる: 同じ id の集合で、欠落も追加もあってはならない。
//
// 【補足】このファイルの役割: report_findings ツール（ToolNames.REPORT_FINDINGS）の実装。
// - packages/core/src/config/config.ts の createToolRegistry() で遅延登録される。
// - 返す returnDisplay（type: 'findings_list'）は CLI の
//   packages/cli/src/ui/components/messages/ToolMessage.tsx や packages/cli/src/ui/utils/findings-coalescing.ts で描画・集約される。
// - 列挙値（重大度など）は packages/cli/src/commands/review/findings.ts が再エクスポートして共有する。

import type { ToolInvocation, ToolResult, ReportedFinding } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { hasControlCharacter } from './record-artifact.js';

// These enum spellings have two other deliberate copies: the findings
// artifact (`packages/cli/src/commands/review/findings.ts`, which re-exports these) and
// the Web Shell renderer (`CodeReviewArtifactDetail.tsx`, a browser bundle
// that must not import Node-side packages and fails closed on unknown
// values). A value added here must be added to the renderer copy in the same
// change.
//
// 日本語
// これらの列挙値の綴りには、意図的に用意された複製が他に 2 つある: 指摘の成果物
// （`packages/cli/src/commands/review/findings.ts`、ここから再エクスポートしている）と、Web Shell の描画部
// （`CodeReviewArtifactDetail.tsx`。Node 側パッケージを import できないブラウザーバンドルで、未知の値に対しては
// 安全側に倒して失敗する）である。ここに値を追加したら、同じ変更で描画部の複製にも追加しなければならない。
// 【補足】`as const` で配列をリテラル型の読み取り専用タプルにし、`(typeof X)[number]` でその要素の
// ユニオン型（'Critical' | 'Suggestion' | ...）を取り出している。Java の enum の代わりによく使う書き方。
/** The severity ladder, most severe first — this array IS the sort order. （重大度の序列。最も重いものが先頭で、この配列の順がそのままソート順になる） */
export const FINDING_SEVERITIES = [
  'Critical',
  'Suggestion',
  'Nice to have',
] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const FINDING_CONFIDENCES = ['high', 'low'] as const;
export type FindingConfidence = (typeof FINDING_CONFIDENCES)[number];

export const FINDING_OUTCOMES = [
  'fixed',
  'skipped',
  'no_change_needed',
] as const;
export type FindingOutcome = (typeof FINDING_OUTCOMES)[number];

export const FINDING_SOURCES = [
  'review',
  'build',
  'test',
  'probe',
  'lint',
] as const;
export type FindingSource = (typeof FINDING_SOURCES)[number];

/**
 * The two decision axes a Critical's severity bit used to collapse (#10291).
 *
 * `direction` — which way the defect fails: `certifies-falsely` means the
 * code produces a wrong result it presents as correct (a wrong output, a
 * silent corruption, a bypassed check, a decision taken over state nobody
 * read); `fails-closed` means it refuses, wedges, crashes or degrades to its
 * own absence under some input or configuration without producing a wrong
 * result. `baseline` — what the defect is measured against: `regression`
 * means the merge base handled the trigger correctly and this change breaks
 * it; `new-surface` means the failing path does not exist at the merge base
 * (the change adds the feature, the defense or the branch the defect lives
 * in). Both are optional: a verifier states them off its own witness, and a
 * Critical it could not classify carries neither — which every consumer
 * reads as "posts at any floor", never as a classification.
 *
 * 日本語
 * Critical の重大度ビット 1 つに潰されていた、2 つの判断軸（#10291）。
 *
 * `direction` — 欠陥がどちら向きに失敗するか: `certifies-falsely` は、コードが誤った結果を正しいものとして
 * 提示すること（誤った出力、黙ったデータ破損、迂回されたチェック、誰も読んでいない状態に基づいて下された判断）。
 * `fails-closed` は、ある入力や設定のもとで誤った結果は出さずに、拒否・停止（wedge）・クラッシュ・
 * 機能が無いのと同じ状態への劣化を起こすこと。`baseline` — 欠陥を何と比べて測るか: `regression` は、
 * マージベースではその条件を正しく扱えていたのにこの変更が壊したこと。`new-surface` は、失敗する経路が
 * マージベースには存在しないこと（その機能・防御・分岐自体をこの変更が追加している）。どちらも任意項目:
 * 検証者は自分で確認した根拠に基づいて記入し、分類できなかった Critical はどちらも持たない。その場合、
 * すべての利用側はそれを分類としてではなく「どの閾値でも投稿する」と解釈する。
 */
export const FINDING_DIRECTIONS = [
  'certifies-falsely',
  'fails-closed',
] as const;
export type FindingDirection = (typeof FINDING_DIRECTIONS)[number];

export const FINDING_BASELINES = ['regression', 'new-surface'] as const;
export type FindingBaseline = (typeof FINDING_BASELINES)[number];

export const REPORT_FINDINGS_LEVELS = ['low', 'medium', 'high'] as const;
export type ReportFindingsLevel = (typeof REPORT_FINDINGS_LEVELS)[number];

export const REPORT_FINDINGS_MAX = 50;
export const SHORT_SUMMARY_MAX = 60;
// The artifact and the repository set the path domain: repo-relative paths
// run to the filesystem limit (PATH_MAX, 4096), and the artifact keeps any
// one of them — a narrower cap refused whole lists the artifact preserves,
// and truncating a path would identify a different location.
// パスの取り得る範囲は成果物とリポジトリが決める: リポジトリ相対パスはファイルシステムの上限
// （PATH_MAX、4096）まで伸び得て、成果物はそのどれも保持する。より狭い上限にすると成果物が保持している
// リスト全体を拒否することになり、パスを切り詰めれば別の場所を指してしまう。
export const REPORT_FINDINGS_FILE_MAX = 4096;

/** `shortSummary`, when the caller did not supply one within the cap. （呼び出し側が上限内の shortSummary を渡さなかったときに、summary から生成する短縮ラベル） */
export function compressFindingSummary(
  summary: string,
  max = SHORT_SUMMARY_MAX,
): string {
  // Collapse whitespace first: a summary that wrapped across lines in the source
  // prose would otherwise carry its newlines into a single-line list cell.
  // 先に空白類を 1 つにまとめる: そうしないと、元の文章で複数行に折り返された要約が、
  // 1 行のリストセルに改行を持ち込んでしまう。
  const flat = summary.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  // Cut on a word boundary when one is reasonably near the limit, so the label
  // reads as a clause rather than a severed word. `max - 1` leaves room for
  // the ellipsis, which is one character (U+2026), not three dots. The hard cut
  // backs off one unit when it would land inside a surrogate pair — an
  // unpaired high surrogate is not a character, and the codebase's other
  // truncation paths (terminal sanitizing, display compaction) all cut on
  // code-point boundaries.
  // 制限に十分近い位置に単語境界があればそこで切り、ラベルが単語の途中で切れずに句として読めるようにする。
  // `max - 1` は省略記号の分の余白で、省略記号は 3 つのドットではなく 1 文字（U+2026）である。
  // 強制的に切る位置がサロゲートペアの内側になる場合は 1 単位手前に戻す — 対になっていない上位
  // サロゲートは文字ではないし、コードベースの他の切り詰め処理（ターミナル出力のサニタイズ、表示の圧縮）も
  // すべてコードポイント境界で切っている。
  // 【補足】単語境界は max の 60% 以上の位置にある場合だけ採用する（それより手前なら単純に切る）。
  let head = flat.slice(0, max - 1);
  const lastUnit = head.charCodeAt(head.length - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    head = head.slice(0, -1);
  }
  const space = head.lastIndexOf(' ');
  const cut = space >= max * 0.6 ? head.slice(0, space) : head;
  return `${cut.trimEnd()}…`;
}

// 【補足】モデルから受け取る 1 件分の指摘パラメータ（FINDING_ITEM_SCHEMA と対応）。
// normalizeFinding() で trim 等を施して ReportedFinding（tools.ts で定義、UI へ渡す型）に変換される。
export interface ReportFindingsFindingParams {
  id?: string;
  severity: FindingSeverity;
  confidence?: FindingConfidence;
  source?: FindingSource;
  file: string;
  line?: number;
  summary: string;
  shortSummary?: string;
  failureScenario: string;
  category?: string;
  direction?: FindingDirection;
  baseline?: FindingBaseline;
  outcome?: FindingOutcome;
  outcomeNote?: string;
}

export interface ReportFindingsParams {
  level?: ReportFindingsLevel;
  findings: ReportFindingsFindingParams[];
}

// 【補足】モデル向けのツール説明文。レビュー用スキルなどから指示されたときだけ使うこと、成果物から
// 値をそのままコピーすること、修正後は全件に outcome を付けて再呼び出しすることを指示している。
const DESCRIPTION = `Reports code-review findings as typed data so clients (the terminal UI, the Web Shell, ACP hosts) can render a per-finding list. Use it only when an active review flow (such as the bundled review skill) instructs you to report findings with it; otherwise present findings as ordinary text. Call it once per report with the complete list, most severe first — a later call replaces the whole list, it never appends. When the review wrote a findings artifact, copy each field verbatim from it (id, severity, confidence, source, file/line, summary, shortSummary, failureScenario, category, direction, baseline); do not re-derive or re-word values — the artifact is the oracle.

After fixes are applied — at the review's own fix step, or ANY later time in the session a reported finding's disposition changes — call it again with the same findings, each carrying "outcome" ("fixed", "skipped", or "no_change_needed"; "outcomeNote" for the reason). Client per-finding status trusts only a call that carries outcomes, and a call where some findings carry an outcome and others do not is refused: account for every finding.

This tool renders data for the client and nothing else: it persists nothing, decides no verdict, and a failure is a UI-delivery failure — disclose it and move on without changing the review's artifacts or verdict.`;

const FINDING_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      maxLength: 64,
      description:
        'The findings artifact id (e.g. "R1-2"), when the review produced one.',
    },
    severity: {
      type: 'string',
      enum: [...FINDING_SEVERITIES],
    },
    confidence: {
      type: 'string',
      enum: [...FINDING_CONFIDENCES],
      description:
        'Verification confidence. Omit on an unverified (low-effort) pass.',
    },
    source: {
      type: 'string',
      enum: [...FINDING_SOURCES],
      description: 'Where the finding came from. Defaults to "review".',
    },
    file: {
      type: 'string',
      maxLength: REPORT_FINDINGS_FILE_MAX,
      description:
        'Repo-relative path, or the review\'s "(body)" stand-in for an unanchored finding.',
    },
    line: {
      type: 'integer',
      minimum: 1,
    },
    summary: {
      type: 'string',
      description: 'One sentence stating the defect.',
    },
    shortSummary: {
      type: 'string',
      description: `Compressed label for a compact list UI (<= ${SHORT_SUMMARY_MAX} characters; longer values are compressed, and it is derived from "summary" when absent).`,
    },
    failureScenario: {
      type: 'string',
      maxLength: 4000,
      description: 'The concrete trigger and wrong outcome.',
    },
    category: {
      type: 'string',
      maxLength: 64,
      description:
        'Free-form kebab-case tag ("correctness", "security", "test-coverage", …).',
    },
    direction: {
      type: 'string',
      enum: [...FINDING_DIRECTIONS],
      description:
        'Which way a Critical fails, from the artifact: "certifies-falsely" (a wrong result presented as correct) or "fails-closed" (refuses, wedges or degrades without a wrong result). Omit when the artifact carries none.',
    },
    baseline: {
      type: 'string',
      enum: [...FINDING_BASELINES],
      description:
        'What a Critical is measured against, from the artifact: "regression" (the merge base handled the trigger correctly) or "new-surface" (the failing path does not exist at the merge base). Omit when the artifact carries none.',
    },
    outcome: {
      type: 'string',
      enum: [...FINDING_OUTCOMES],
      description:
        'Set ONLY on a re-report after fixes were applied: what happened to this finding. All findings in the call must carry one, or none.',
    },
    outcomeNote: {
      type: 'string',
      maxLength: 1000,
      description: 'The fixer\'s reason — required reading for "skipped".',
    },
  },
  required: ['severity', 'file', 'summary', 'failureScenario'],
} as const;

class ReportFindingsInvocation extends BaseToolInvocation<
  ReportFindingsParams,
  ToolResult
> {
  constructor(
    params: ReportFindingsParams,
    // Identity is committed on successful delivery, not at build: the
    // scheduler builds every invocation of a batch up front and can still
    // discard it before execution (pre-validation cancellation, an aborted
    // signal), and a built-but-never-executed report must not replace the
    // identity the client actually received.
    // 同一性（identity）は invocation の構築時ではなく、配送に成功した時点で確定させる: スケジューラーは
    // バッチ内のすべての invocation を先にまとめて構築し、実行前に破棄することもある（事前検証での
    // キャンセル、中断されたシグナルなど）。構築されたが一度も実行されなかった報告が、クライアントが
    // 実際に受け取った同一性を置き換えてはならない。
    // 【補足】ReportFindingsTool.createInvocation() が activeReportIds を書き換えるクロージャーを渡す。
    private readonly commitActiveReport: (
      identity: ReadonlySet<string> | undefined,
    ) => void,
  ) {
    super(params);
  }

  override getDescription(): string {
    const n = this.params.findings.length;
    return `Report ${n} finding${n === 1 ? '' : 's'}`;
  }

  // 【補足】正規化・ソートした指摘を returnDisplay（type: 'findings_list'）としてクライアント UI に渡し、
  // モデルには重大度別・outcome 別の件数だけを要約して返す。何も永続化しない。
  // 最後に commitActiveReport() で、今回の報告の id 集合を次回の outcome 検証の基準として確定する。
  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const findings = sortReportedFindings(
      this.params.findings.map(normalizeFinding),
    );
    const display = {
      type: 'findings_list' as const,
      ...(this.params.level ? { level: this.params.level } : {}),
      findings,
    };

    const bySeverity = FINDING_SEVERITIES.map((severity) => {
      const count = findings.filter((f) => f.severity === severity).length;
      return count > 0 ? `${count} ${severity}` : undefined;
    }).filter((part): part is string => part !== undefined);
    const withOutcomes =
      findings.length > 0 && findings[0].outcome
        ? ` with outcomes (${FINDING_OUTCOMES.map((outcome) => {
            const count = findings.filter((f) => f.outcome === outcome).length;
            return count > 0 ? `${count} ${outcome}` : undefined;
          })
            .filter(Boolean)
            .join(', ')})`
        : '';
    const summaryLine =
      findings.length === 0
        ? 'Reported an empty findings list to the client UI.'
        : `Reported ${findings.length} finding${findings.length === 1 ? '' : 's'} to the client UI (${bySeverity.join(', ')})${withOutcomes}.`;

    this.commitActiveReport(reportIdentity(this.params.findings));

    return {
      llmContent: `${summaryLine} Nothing was persisted; the review's findings artifact remains the canonical record.`,
      returnDisplay: display,
    };
  }
}

// 【補足】文字列の前後空白を除き、空・未指定の任意項目はオブジェクトに含めない（`...(条件 ? {x} : {})`
// のスプレッド構文で条件付きにプロパティを足す、TypeScript でよく使う書き方）。shortSummary は常に生成する。
function normalizeFinding(raw: ReportFindingsFindingParams): ReportedFinding {
  const shortSource = raw.shortSummary?.trim() || raw.summary;
  return {
    ...(raw.id?.trim() ? { id: raw.id.trim() } : {}),
    severity: raw.severity,
    ...(raw.confidence ? { confidence: raw.confidence } : {}),
    ...(raw.source ? { source: raw.source } : {}),
    file: raw.file.trim(),
    ...(raw.line !== undefined ? { line: raw.line } : {}),
    summary: raw.summary.trim(),
    shortSummary: compressFindingSummary(shortSource),
    failureScenario: raw.failureScenario.trim(),
    ...(raw.category?.trim() ? { category: raw.category.trim() } : {}),
    ...(raw.direction ? { direction: raw.direction } : {}),
    ...(raw.baseline ? { baseline: raw.baseline } : {}),
    ...(raw.outcome ? { outcome: raw.outcome } : {}),
    ...(raw.outcomeNote?.trim() ? { outcomeNote: raw.outcomeNote.trim() } : {}),
  };
}

/**
 * Severity, then confidence, then location — matching the artifact's own
 * `sortFindings` (code-unit file/id comparison, a missing line ranked first),
 * so the list a client renders and the artifact a reader opens agree about
 * order. The one extension: the artifact requires `confidence`, this contract
 * does not (an unverified low-effort pass omits it), and an absent confidence
 * ranks between `high` and `low`.
 *
 * 日本語
 * 重大度、次に確信度、次に位置の順で並べる — 成果物自身の `sortFindings`（ファイル/id はコード単位で
 * 比較し、行番号が無いものを先にする）と一致させることで、クライアントが描画するリストと読者が開く成果物の
 * 順序が食い違わないようにする。唯一の拡張: 成果物は `confidence` を必須とするが、この契約では必須ではない
 * （未検証の低エフォートのパスでは省略される）。confidence が無いものは `high` と `low` の間に並ぶ。
 */
function sortReportedFindings(
  findings: readonly ReportedFinding[],
): ReportedFinding[] {
  const confidenceRank = (c: ReportedFinding['confidence']): number =>
    c === 'high' ? 0 : c === undefined ? 1 : 2;
  return [...findings].sort((a, b) => {
    const severity =
      FINDING_SEVERITIES.indexOf(a.severity) -
      FINDING_SEVERITIES.indexOf(b.severity);
    if (severity !== 0) return severity;
    const confidence =
      confidenceRank(a.confidence) - confidenceRank(b.confidence);
    if (confidence !== 0) return confidence;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    const line = (a.line ?? 0) - (b.line ?? 0);
    if (line !== 0) return line;
    const aId = a.id ?? '';
    const bId = b.id ?? '';
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });
}

export class ReportFindingsTool extends BaseDeclarativeTool<
  ReportFindingsParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.REPORT_FINDINGS;

  // Id set of the most recent DELIVERED report whose findings all carried
  // ids, committed in the invocation's execute(). An outcome call replaces
  // the whole list, so it must match this identity in full; undefined when
  // there is no identity to join on (no report yet, or a low-effort report
  // without artifact ids).
  //
  // The gate is a contract about the live process, not a persisted one: the
  // tool instance is cached by the registry for the session, but a cold
  // session resume (--resume, a daemon or process restart) constructs a
  // fresh instance with no active identity. That is the documented limit of
  // the join — after a restart an outcome call is validated on its own
  // terms (all-or-nothing outcomes) instead of against the pre-restart
  // report — and the transcript surfaces render the same replacement (the
  // last delivered list wins) independently of this gate.
  //
  // 日本語
  // 直近に「配送された」報告のうち、全指摘が id を持っていたものの id 集合。invocation の execute() で
  // 確定される。outcome 付きの呼び出しはリスト全体を置き換えるので、この同一性と完全に一致しなければ
  // ならない。突き合わせる同一性が無い場合（まだ報告が無い、または成果物の id を持たない低エフォートの報告）は
  // undefined。
  //
  // このゲートは永続化される契約ではなく、生きているプロセスについての契約である: ツールのインスタンスは
  // セッションの間レジストリにキャッシュされるが、コールドなセッション再開（--resume、デーモンやプロセスの
  // 再起動）では、アクティブな同一性を持たない新しいインスタンスが作られる。それがこの突き合わせの既知の限界で、
  // 再起動後の outcome 呼び出しは、再起動前の報告とではなく、それ自体の条件（outcome は全部か無しか）だけで
  // 検証される。トランスクリプトの描画側は、このゲートとは独立に同じ置き換え（最後に配送されたリストが勝つ）を
  // 行っている。
  private activeReportIds: ReadonlySet<string> | undefined;

  constructor() {
    super(
      ReportFindingsTool.Name,
      ToolDisplayNames.REPORT_FINDINGS,
      DESCRIPTION,
      Kind.Think,
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          level: {
            type: 'string',
            enum: [...REPORT_FINDINGS_LEVELS],
            description: 'The review effort the findings came from.',
          },
          findings: {
            type: 'array',
            maxItems: REPORT_FINDINGS_MAX,
            items: FINDING_ITEM_SCHEMA,
            description:
              'The complete findings list, most severe first. An empty array is a valid "nothing found" report.',
          },
        },
        required: ['findings'],
      },
      true,
      false,
      true,
      false,
      // 【補足】上の 4 つの位置引数は isOutputMarkdown=true, canUpdateOutput=false, shouldDefer=true,
      // alwaysLoad=false。最後は tool_search 用の searchHint。
      'review findings report code-review severity outcome fixed',
    );
  }

  // 【補足】値レベルの検証:
  // 1. 各指摘の文字列項目に制御文字が無いか（summary/failureScenario/outcomeNote は改行・タブを許可）。
  // 2. file/summary/failureScenario が空でないか、line が安全な整数か、skipped には理由（outcomeNote）があるか、
  //    id が重複していないか。
  // 3. outcome は全件に付いているか、全件に無いかのどちらか（一部だけは拒否）。
  // 4. 全件に outcome があり、アクティブな報告の id 集合があれば、欠落 id・未知 id が無いかを確認する。
  protected override validateToolParamValues(
    params: ReportFindingsParams,
  ): string | null {
    const seenIds = new Set<string>();
    let withOutcome = 0;
    for (const [index, finding] of params.findings.entries()) {
      for (const [field, value] of Object.entries({
        id: finding.id,
        file: finding.file,
        summary: finding.summary,
        shortSummary: finding.shortSummary,
        failureScenario: finding.failureScenario,
        category: finding.category,
        outcomeNote: finding.outcomeNote,
      })) {
        if (value === undefined) continue;
        if (
          hasControlCharacter(
            value,
            field === 'summary' ||
              field === 'failureScenario' ||
              field === 'outcomeNote',
          )
        ) {
          return `Finding at index ${index}: "${field}" contains control characters`;
        }
      }
      if (!finding.file.trim()) {
        return `Finding at index ${index}: "file" must not be empty`;
      }
      if (!finding.summary.trim()) {
        return `Finding at index ${index}: "summary" must not be empty`;
      }
      if (!finding.failureScenario.trim()) {
        return `Finding at index ${index}: "failureScenario" must not be empty`;
      }
      if (finding.line !== undefined && !Number.isSafeInteger(finding.line)) {
        return `Finding at index ${index}: "line" must be an integer within JavaScript's safe range`;
      }
      if (finding.outcome === 'skipped' && !finding.outcomeNote?.trim()) {
        return `Finding at index ${index}: "outcomeNote" is required when "outcome" is "skipped" — the reader is owed the reason for work not done`;
      }
      const id = finding.id?.trim();
      if (id) {
        if (seenIds.has(id)) {
          return `Finding at index ${index}: duplicate id "${id}"`;
        }
        seenIds.add(id);
      }
      if (finding.outcome) withOutcome++;
    }
    if (withOutcome > 0 && withOutcome < params.findings.length) {
      return `${withOutcome} of ${params.findings.length} findings carry an "outcome". Outcomes account for every finding or none: a partial set silently shortens the list. Add the missing outcomes (or remove them all) and call again.`;
    }
    const activeIds = this.activeReportIds;
    if (
      withOutcome === params.findings.length &&
      params.findings.length > 0 &&
      activeIds !== undefined
    ) {
      const newIds = new Set(
        params.findings.map((finding) => finding.id?.trim() ?? ''),
      );
      const missing = [...activeIds].filter((id) => !newIds.has(id));
      if (missing.length > 0) {
        return `Outcome report drops ${missing.length} finding(s) from the active report: ${missing
          .map((id) => JSON.stringify(id))
          .join(
            ', ',
          )}. An outcome call replaces the whole list — re-report every active finding with its outcome.`;
      }
      const unknown = [...newIds].filter(
        (id) => id === '' || !activeIds.has(id),
      );
      if (unknown.length > 0) {
        return `Outcome report carries finding(s) the active report does not have: ${unknown
          .map((id) => (id === '' ? '(missing id)' : JSON.stringify(id)))
          .join(', ')}. Outcomes join back to the active report by id.`;
      }
    }
    return null;
  }

  protected createInvocation(
    params: ReportFindingsParams,
  ): ToolInvocation<ReportFindingsParams, ToolResult> {
    return new ReportFindingsInvocation(params, (identity) => {
      this.activeReportIds = identity;
    });
  }
}

/**
 * The identity an outcome replacement is held to: the id set of a report
 * whose findings ALL carry ids. A report with any id-less finding (a
 * low-effort pass has no artifact ids) has no identity to join on, so a
 * later outcome call is accepted on its own terms.
 *
 * 日本語
 * outcome による置き換えが縛られる同一性: 全指摘が id を持つ報告の id 集合。id を持たない指摘が
 * 1 件でもある報告（低エフォートのパスには成果物の id が無い）には突き合わせる同一性が無いので、
 * 後続の outcome 呼び出しはそれ自体の条件だけで受け入れられる。
 * 【補足】空の報告も undefined（同一性なし）を返す。
 */
function reportIdentity(
  findings: readonly ReportFindingsFindingParams[],
): ReadonlySet<string> | undefined {
  const ids = findings.map((finding) => finding.id?.trim() ?? '');
  if (findings.length === 0 || ids.some((id) => id === '')) {
    return undefined;
  }
  return new Set(ids);
}
