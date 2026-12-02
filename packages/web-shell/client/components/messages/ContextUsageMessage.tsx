// 【補足】このファイルの役割: `/context` コマンドの結果（コンテキストウィンドウの使用状況）を
// パネルとして表示するコンポーネントと、そのデータをメッセージに載せる/取り出すための関数群。
// - LLM に送るコンテキスト（システムプロンプト・ツール定義・メモリファイル・スキル・会話履歴など）が
//   モデルのコンテキストウィンドウ（最大トークン数）のどれだけを占めるかを、内訳つきで可視化する。
// - データの流れ: ../ChatPane.tsx / ../../App.tsx が daemon の getContextUsage() 結果を
//   createContextUsageMessageData() で包んで status メッセージに載せる → ./SystemMessage.tsx が
//   parseContextUsageMessage() で判別して <ContextUsageMessage> を描画する。
// - ../artifacts/ContextUsagePanel.tsx からはサイドパネル用（compact 表示）としても使われる。
// - 警告/エラーの閾値は ../../utils/contextUsage.ts の getContextUsageLevel()（入力欄のリングと共通）。
// 【補足】`type ReactNode` は値 import の中に混ぜた型のみの import（インライン type 修飾子）。
import { useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react';
import type {
  DaemonContextMemoryDetail,
  DaemonContextSkillDetail,
  DaemonContextToolDetail,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { getContextUsageLevel } from '../../utils/contextUsage';
import { formatContextTokens as formatTokens } from '../../utils/formatTokenCount';
import styles from './ContextUsageMessage.module.css';

// 【補足】SENTINEL（番兵文字列）: このメッセージが「コンテキスト使用状況」であることを示す目印。
// 構造化データの type 値、または旧形式（文字列 content の先頭に付けた JSON）の接頭辞として使う。
// 末尾の v1 はフォーマットのバージョン。
const SENTINEL = 'web-shell:context-usage:v1:';

// 【補足】新形式: メッセージの data フィールドに載せる構造化オブジェクトを作る。
// ChatPane.tsx / App.tsx の /context 処理から呼ばれる。

export function createContextUsageMessageData(
  status: DaemonSessionContextUsageStatus,
) {
  return { type: SENTINEL, status };
}

// 【補足】旧形式: SENTINEL + JSON 文字列として content に埋め込む。本番コードからは現在呼ばれておらず、
// テスト（ContextUsageMessage.test.tsx / SystemMessage.test.tsx）で旧形式の互換性確認に使われている。
export function serializeContextUsageMessage(
  status: DaemonSessionContextUsageStatus,
): string {
  return `${SENTINEL}${JSON.stringify(status)}`;
}

// 【補足】メッセージがコンテキスト使用状況かを判定し、そうなら status を返す（違えば null）。
// 1. data が新形式（type === SENTINEL かつ usage.totalTokens が数値）ならそれを返す。
// 2. そうでなければ content が SENTINEL で始まるか確認し、後ろの JSON をパースする（旧形式との互換）。
// 3. JSON が壊れている・必須フィールドが無い場合は例外を握りつぶして null（通常メッセージとして表示される）。
// `data as ...` は unknown を型アサーションで絞っているだけなので、実行時の安全は typeof チェックで担保している。
// ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript のユーティリティ型。
export function parseContextUsageMessage(
  content: string,
  data?: unknown,
): DaemonSessionContextUsageStatus | null {
  const structured = data as
    | ReturnType<typeof createContextUsageMessageData>
    | undefined;
  if (
    structured?.type === SENTINEL &&
    typeof structured.status?.usage?.totalTokens === 'number'
  ) {
    return structured.status;
  }
  if (!content.startsWith(SENTINEL)) return null;
  try {
    const parsed = JSON.parse(content.slice(SENTINEL.length));
    if (!parsed?.usage || typeof parsed.usage.totalTokens !== 'number') {
      return null;
    }
    return parsed as DaemonSessionContextUsageStatus;
  } catch {
    return null;
  }
}

// 【補足】使用率を小数 1 桁の文字列にする。ウィンドウサイズ不明（0 以下）なら 0.0、100% 超は '>100'。
function formatPercentage(tokens: number, contextWindowSize: number): string {
  if (contextWindowSize <= 0) return '0.0';
  const percentage = (tokens / contextWindowSize) * 100;
  if (percentage > 100) return '>100';
  return percentage.toFixed(1);
}

// 【補足】トークン数の降順に並べ替えた新しい配列を返す（元配列は readonly なのでコピーしてから sort）。
// `<T extends { tokens: number }>` は「tokens プロパティを持つ任意の型」を受け取るジェネリクス
// （Java の <T extends Foo> に相当するが、TypeScript は構造的型付けなのでインターフェース実装は不要）。
function sortByTokens<T extends { tokens: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => b.tokens - a.tokens);
}

// 【補足】使用量バー。左から「使用済み（使用率に応じて青/警告色/エラー色）」「空き」
// 「自動圧縮（auto-compact）用バッファ」の 3 区間を幅 % で並べる。
// 自動圧縮バッファ: 使用量がこの領域に達すると会話履歴の要約（圧縮）が走るための予約分。
// 合計が 100% を超えないよう、バッファは残り幅で、空きは残りで頭打ちにする。
function ProgressBar({
  usedPercentage,
  bufferPercentage,
}: {
  usedPercentage: number;
  bufferPercentage: number;
}) {
  const usedLevel = getContextUsageLevel(usedPercentage);
  const usedCount = Math.min(usedPercentage, 100);
  const bufferCount = Math.min(
    bufferPercentage,
    Math.max(0, 100 - usedPercentage),
  );
  const freeCount = Math.max(0, 100 - usedCount - bufferCount);

  const usedColor =
    usedLevel === 'error'
      ? 'var(--error-color)'
      : usedLevel === 'warning'
        ? 'var(--warning-color)'
        : 'var(--agent-blue-500)';
  return (
    <div
      className={styles.progress}
      data-web-shell-context-meter
      aria-hidden="true"
    >
      <span style={{ width: `${usedCount}%`, background: usedColor }} />
      <span
        style={{
          width: `${freeCount}%`,
          background: 'var(--muted-foreground)',
          opacity: 0.25,
        }}
      />
      <span
        style={{
          width: `${bufferCount}%`,
          background: 'var(--warning-color)',
          opacity: 0.45,
        }}
      />
    </div>
  );
}

// 【補足】内訳の 1 行（ラベル・トークン数・使用率）。children（詳細リスト）があれば
// <details> で折りたたみ可能にし、compact 表示では初期状態を閉じる。
function CategoryRow({
  label,
  tokens,
  contextWindowSize,
  symbolClassName = styles.secondary,
  isOverLimit,
  children,
  compact = false,
}: {
  label: string;
  tokens: number;
  contextWindowSize: number;
  symbolClassName?: string;
  isOverLimit?: boolean;
  children?: ReactNode;
  compact?: boolean;
}) {
  const row = (
    <span className={styles.row}>
      <span
        className={`${styles.symbol} ${symbolClassName}`}
        aria-hidden="true"
      />
      <span className={styles.label}>{label}</span>{' '}
      <span
        className={`${styles.value}${isOverLimit ? ` ${styles.error}` : ''}`}
      >
        {formatTokens(tokens)}{' '}
        <span className={styles.ratio}>
          ({formatPercentage(tokens, contextWindowSize)}%)
        </span>
      </span>
    </span>
  );
  return children ? (
    <details className={styles.disclosure} open={!compact}>
      <summary className={styles.detailSummary}>{row}</summary>
      <div className={styles.detailSection}>{children}</div>
    </details>
  ) : (
    row
  );
}

// 【補足】詳細（ツール別・ファイル別の内訳）が未取得のときの案内。onShowDetail があれば
// 「詳細を表示」ボタン（/context detail を実行）、無ければヒント文を表示する。
function DetailHint({
  hint,
  onShowDetail,
}: {
  hint: string;
  onShowDetail?: () => void;
}) {
  const { t } = useI18n();
  return onShowDetail ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={styles.detailCommand}
      onClick={onShowDetail}
    >
      {t('contextUsage.viewDetails')}
    </Button>
  ) : (
    <div className={styles.hint}>{hint}</div>
  );
}

// 【補足】詳細リストの 1 項目（└ 名前 トークン数）。onOpen があれば名前をボタンにして
// メモリファイルのプレビューを開けるようにする。
function DetailRow({
  name,
  tokens,
  tokenLabel,
  onOpen,
}: {
  name: string;
  tokens: number;
  tokenLabel: string;
  onOpen?: () => void;
}) {
  return (
    <div className={styles.detailRow}>
      <span className={styles.secondary}>{'\u2514'} </span>
      {onOpen ? (
        <button
          type="button"
          className={styles.detailNameButton}
          title={name}
          onClick={onOpen}
        >
          {name}
        </button>
      ) : (
        <span className={styles.detailName} title={name}>
          {name}
        </span>
      )}
      <span className={styles.value}>
        {formatTokens(tokens)} {tokenLabel}
      </span>
    </div>
  );
}

// 【補足】ツールやメモリファイルの詳細一覧をトークン降順で描画する。
// items はツール詳細とメモリ詳細のユニオン型の配列なので、名前の取り出し方は呼び出し側が getName で渡す。
function DetailSection({
  items,
  getName,
  tokenLabel,
  onOpen,
}: {
  items: readonly (DaemonContextToolDetail | DaemonContextMemoryDetail)[];
  getName: (
    item: DaemonContextToolDetail | DaemonContextMemoryDetail,
  ) => string;
  tokenLabel: string;
  onOpen?: (item: DaemonContextMemoryDetail) => void;
}) {
  const sorted = sortByTokens(items);
  if (sorted.length === 0) return null;
  return (
    <>
      {sorted.map((item) => {
        // Only real files (those carrying an absolute path) are openable;
        // synthetic aggregates such as the auto-memory prompt are not.
        // 実ファイル（絶対パスを持つもの）だけが開ける。自動メモリ（auto-memory）のプロンプトの
        // ような合成された集計項目は開けない。
        // 【補足】`'absolutePath' in item` は in 演算子による型ガードで、ユニオン型のうち
        // absolutePath を持つメモリ詳細型に絞り込む（Java の instanceof に近い使い方）。
        const handleOpen =
          onOpen && 'absolutePath' in item && item.absolutePath
            ? () => onOpen(item)
            : undefined;
        return (
          <DetailRow
            key={getName(item)}
            name={getName(item)}
            tokens={item.tokens}
            tokenLabel={tokenLabel}
            onOpen={handleOpen}
          />
        );
      })}
    </>
  );
}

// 【補足】スキル一覧。並び順は「本文ロード済み（loaded）のスキルが先」→「説明分 + 本文分の
// 合計トークンの降順」。スキルは通常、名前と説明だけがコンテキストに入り、使用時に本文（bodyTokens）が
// 追加ロードされるため、ロード済みのものには「+本文トークン」の副行を出す。
// `!a.loaded !== !b.loaded` は boolean へ正規化してから比較するイディオム（undefined 対策）。
function SkillsSection({
  skills,
  labels,
}: {
  skills: readonly DaemonContextSkillDetail[];
  labels: {
    bodyLoaded: string;
    tokens: string;
  };
}) {
  const sorted = [...skills].sort((a, b) => {
    if (!a.loaded !== !b.loaded) return a.loaded ? -1 : 1;
    return b.tokens + (b.bodyTokens ?? 0) - (a.tokens + (a.bodyTokens ?? 0));
  });
  if (sorted.length === 0) return null;

  return (
    <>
      {sorted.map((skill) => (
        <div key={skill.name} className={styles.skillBlock}>
          <div className={styles.detailRow}>
            <span className={styles.secondary}>{'\u2514'} </span>
            <span className={styles.detailName} title={skill.name}>
              {skill.name}
            </span>
            <span className={styles.value}>
              {formatTokens(skill.tokens)} {labels.tokens}
            </span>
          </div>
          {skill.loaded && skill.bodyTokens != null && skill.bodyTokens > 0 && (
            <div className={styles.subDetailRow}>
              <span className={styles.secondary}>{'  \u2514'} </span>
              <span className={styles.bodyLoaded}>{labels.bodyLoaded}</span>
              <span className={styles.success}>
                +{formatTokens(skill.bodyTokens)} {labels.tokens}
              </span>
            </div>
          )}
        </div>
      ))}
    </>
  );
}

// 【補足】パネル本体。主な props:
// - status: daemon から取得した使用状況（usage に合計・内訳・各種詳細リスト）
// - onShowDetail: 「/context detail」を実行するコールバック（詳細リストを取得し直す）
// - compact: サイドパネル用の簡易表示（ヘッダー・折りたたみボタン無し、詳細は閉じた状態）
// - onOpenMemoryFile: メモリファイル行をクリックしたときに読み取り専用プレビューを開く
export function ContextUsageMessage({
  status,
  onShowDetail,
  compact = false,
  onOpenMemoryFile,
}: {
  status: DaemonSessionContextUsageStatus;
  /** Run /context detail, exactly like typing it. （/context detail を、手で入力したときとまったく同じように実行する） */
  onShowDetail?: () => void;
  compact?: boolean;
  /** Open a memory file row in a read-only preview. （メモリファイルの行を読み取り専用プレビューで開く） */
  onOpenMemoryFile?: (file: DaemonContextMemoryDetail) => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const { usage } = status;
  const { breakdown, contextWindowSize } = usage;
  // 【補足】hasTokenCount: 実際のトークン数が取れているか。まだプロバイダーから使用量が返っていない
  // （会話開始前など）場合は 0 になり、合計の代わりに「推定オーバーヘッド」表示に切り替える。
  // percentage / bufferPercentage はウィンドウサイズ 0 のときのゼロ除算を避けている。
  const hasTokenCount = usage.totalTokens > 0;
  const percentage =
    contextWindowSize > 0 ? (usage.totalTokens / contextWindowSize) * 100 : 0;
  const isOverLimit = percentage > 100;
  const bufferPercentage =
    contextWindowSize > 0
      ? (breakdown.autocompactBuffer / contextWindowSize) * 100
      : 0;

  const categoryProps = {
    contextWindowSize,
    compact,
    symbolClassName: styles.accent,
  };
  // 【補足】categoryProps は全 CategoryRow に共通の props。JSX 側で {...categoryProps} と
  // スプレッド構文で展開し、個別の値（symbolClassName など）は後ろに書いて上書きする。
  // hasDetails: /context detail で詳細リスト付きの結果を取得済みかどうか。
  const hasDetails = usage.showDetails;

  // 【補足】JSX の構成:
  // 1. ヘッダー（compact でないときのみ）: タイトル・「スナップショット」表記・折りたたみボタン
  // 2. モデル名
  // 3. トークン数が無い場合: 推定値である旨の説明とウィンドウサイズのみ。
  //    トークン数がある場合: 合計 / ウィンドウ・使用率・残り、推定値の注記、上限超過警告、
  //    使用量バー、使用済み・キャッシュ済みプレフィックス・空き・自動圧縮バッファの各行。
  // 4. 「詳細」<details>: システムプロンプト・組み込みツール・MCP ツール・指示ファイル・メモリ・
  //    スキル・起動時コンテキスト・会話メッセージの内訳（詳細取得済みなら項目別リスト付き）。
  //    instructionFiles が undefined の旧 daemon では、メモリ行のラベルを「メモリファイル」にする
  //    （新しい daemon では指示ファイルと自動メモリが分かれているため「自動メモリ」と表示）。
  // 5. 末尾: 詳細未取得なら「詳細を表示」、取得済みなら「現在の状態を表示」で再取得するボタン。
  // 中の JSX コメントの訳:
  // - 「/model・/restore・セッション再開の後は推定値に会話分も含まれるため、基本オーバーヘッドの
  //   説明文は正しくなくなる。」→ breakdown.messages > 0 のときは文言を切り替えている。
  // - 「これはカテゴリではなく注記: キャッシュ済みプレフィックスは複数のカテゴリにまたがる。」
  //   （プロンプトキャッシュの対象部分は内訳の合計に加算されない別枠の情報という意味）
  return (
    <section
      className={`${styles.panel}${compact ? ` ${styles.compact}` : ''}`}
      role={compact ? undefined : 'group'}
      aria-label={compact ? undefined : t('contextUsage.title')}
      data-collapsed={!compact && collapsed}
    >
      {!compact && (
        <div className={styles.header}>
          <div className={styles.title}>{t('contextUsage.title')}</div>
          <span className={styles.secondary}>{t('contextUsage.snapshot')}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={collapsed ? t('common.expand') : t('common.collapse')}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed ? (
              <ChevronDownIcon aria-hidden="true" />
            ) : (
              <ChevronUpIcon aria-hidden="true" />
            )}
          </Button>
        </div>
      )}
      <div className={styles.metaLine}>
        <span>
          {t('contextUsage.model')}: {usage.modelName}
        </span>
      </div>
      {!hasTokenCount ? (
        <>
          {/* After /model, /restore or a resume the estimate includes the
              conversation, so the base-overhead captions would be false. */}
          <div className={styles.estimateHint}>
            {breakdown.messages > 0
              ? t('contextUsage.usageEstimatedWithConversation')
              : t('contextUsage.usageUnavailable')}
          </div>
          <div className={styles.sectionTitle}>
            {breakdown.messages > 0
              ? t('contextUsage.estimatedUsage')
              : t('contextUsage.estimatedOverhead')}
          </div>
          <div className={styles.metaLine}>
            {t('contextUsage.contextWindow')}: {formatTokens(contextWindowSize)}{' '}
            {t('contextUsage.tokens')}
          </div>
        </>
      ) : (
        <>
          <div className={styles.overview}>
            <span className={styles.total}>
              <strong>{formatTokens(usage.totalTokens)}</strong>
              <span className={styles.secondary}>
                {' '}
                / {formatTokens(contextWindowSize)} {t('contextUsage.tokens')}
              </span>
            </span>
            <span
              className={styles.percentage}
              data-level={getContextUsageLevel(percentage)}
            >
              {percentage.toFixed(1)}%
            </span>
            <span className={styles.remaining}>
              {t('contextUsage.remaining')}{' '}
              <strong>
                {formatTokens(
                  Math.max(0, contextWindowSize - usage.totalTokens),
                )}
              </strong>
            </span>
          </div>
          {usage.isEstimated && (
            <div className={styles.estimateHint}>
              {t('contextUsage.estimatedUntilProviderUsage')}
            </div>
          )}
          {isOverLimit && (
            <div className={styles.error}>{t('contextUsage.overLimit')}</div>
          )}
          <ProgressBar
            usedPercentage={Math.min(percentage, 100)}
            bufferPercentage={bufferPercentage}
          />
          <CategoryRow
            {...categoryProps}
            label={t('contextUsage.used')}
            tokens={usage.totalTokens}
            symbolClassName={isOverLimit ? styles.error : styles.accent}
            isOverLimit={isOverLimit}
          />
          {/* Annotation, not a category: the cached prefix spans several categories. */}
          {(breakdown.cachedTokens ?? 0) > 0 && (
            <CategoryRow
              {...categoryProps}
              label={t('contextUsage.cachedPrefix')}
              tokens={breakdown.cachedTokens!}
              symbolClassName={styles.secondary}
            />
          )}
          <CategoryRow
            {...categoryProps}
            label={t('contextUsage.free')}
            tokens={breakdown.freeSpace}
            symbolClassName={styles.secondary}
          />
          <CategoryRow
            {...categoryProps}
            label={t('contextUsage.autocompactBuffer')}
            tokens={breakdown.autocompactBuffer}
            symbolClassName={styles.warning}
          />
        </>
      )}
      <details className={styles.advanced} open={!compact || !hasTokenCount}>
        <summary className={styles.advancedSummary}>
          {t('contextUsage.advanced')}
        </summary>
        <div className={styles.categories}>
          <CategoryRow
            {...categoryProps}
            label={t('contextUsage.systemPrompt')}
            tokens={breakdown.systemPrompt}
          />
          <CategoryRow
            {...categoryProps}
            label={t('contextUsage.builtinTools')}
            tokens={breakdown.builtinTools}
          >
            {hasDetails && usage.builtinTools.length > 0 ? (
              <DetailSection
                items={usage.builtinTools}
                getName={(item) => ('name' in item ? item.name : item.path)}
                tokenLabel={t('contextUsage.tokens')}
              />
            ) : undefined}
          </CategoryRow>
          {breakdown.mcpTools > 0 && (
            <CategoryRow
              {...categoryProps}
              label={t('contextUsage.mcpTools')}
              tokens={breakdown.mcpTools}
            >
              {hasDetails && usage.mcpTools.length > 0 ? (
                <DetailSection
                  items={usage.mcpTools}
                  getName={(item) => ('name' in item ? item.name : item.path)}
                  tokenLabel={t('contextUsage.tokens')}
                />
              ) : undefined}
            </CategoryRow>
          )}
          {breakdown.instructionFiles !== undefined && (
            <CategoryRow
              {...categoryProps}
              label={t('contextUsage.instructionFiles')}
              tokens={breakdown.instructionFiles}
            >
              {hasDetails && (usage.instructionFiles?.length ?? 0) > 0 ? (
                <DetailSection
                  items={usage.instructionFiles!}
                  getName={(item) => ('path' in item ? item.path : item.name)}
                  tokenLabel={t('contextUsage.tokens')}
                  onOpen={onOpenMemoryFile}
                />
              ) : undefined}
            </CategoryRow>
          )}
          <CategoryRow
            {...categoryProps}
            label={t(
              breakdown.instructionFiles === undefined
                ? 'contextUsage.memoryFiles'
                : 'contextUsage.autoMemory',
            )}
            tokens={breakdown.memoryFiles}
          >
            {hasDetails && usage.memoryFiles.length > 0 ? (
              <DetailSection
                items={usage.memoryFiles}
                getName={(item) => ('path' in item ? item.path : item.name)}
                tokenLabel={t('contextUsage.tokens')}
                onOpen={onOpenMemoryFile}
              />
            ) : undefined}
          </CategoryRow>
          <CategoryRow
            {...categoryProps}
            label={t('contextUsage.skills')}
            tokens={breakdown.skills}
          >
            {hasDetails && usage.skills.length > 0 ? (
              <SkillsSection
                skills={usage.skills}
                labels={{
                  bodyLoaded: t('contextUsage.bodyLoaded'),
                  tokens: t('contextUsage.tokens'),
                }}
              />
            ) : undefined}
          </CategoryRow>
          {(breakdown.startupContext ?? 0) > 0 && (
            <CategoryRow
              {...categoryProps}
              label={t('contextUsage.startupContext')}
              tokens={breakdown.startupContext!}
            />
          )}
          {(hasTokenCount || breakdown.messages > 0) && (
            <CategoryRow
              {...categoryProps}
              label={t('contextUsage.messages')}
              tokens={breakdown.messages}
            />
          )}
        </div>
      </details>
      {!hasDetails ? (
        <DetailHint
          hint={t('contextUsage.detailHint')}
          onShowDetail={onShowDetail}
        />
      ) : onShowDetail ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={styles.detailCommand}
          onClick={onShowDetail}
        >
          {t('contextUsage.viewCurrent')}
        </Button>
      ) : null}
    </section>
  );
}
