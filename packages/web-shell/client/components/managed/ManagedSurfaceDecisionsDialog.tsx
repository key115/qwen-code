import { useEffect, useId } from 'react';
import { useI18n } from '../../i18n';
import { useFilterInput } from '../../hooks/useFilterInput';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import {
  MANAGED_SURFACE_CATEGORY_LABELS,
  MANAGED_SURFACE_DECISIONS,
  type ManagedSurfaceCategory,
} from './managed-surface-decisions';

// 【補足】このファイルの役割: 「Managed 機能説明」ダイアログ。従来のローカル daemon 版 Web Shell には
// あるが、Managed（Java 製 managed-agent-server が管理するセッション）では異なる/未提供の画面・機能
// （surface）を一覧し、それぞれの理由と追跡中の GitHub Issue 番号を表示する。
// 一覧データ本体は ./managed-surface-decisions.ts の MANAGED_SURFACE_DECISIONS（静的な定数配列）。
// 呼び出し元: ./ManagedSessionsPage.tsx がヘッダー部分などに <ManagedSurfaceDecisionsDialog /> を置く。
// 「Tracked（追跡中）」は機能差を可視化しているだけで、恒久的に提供しないという意味ではない。

// 【補足】ダイアログ内でセクションを表示するカテゴリの並び順。
const CATEGORIES: readonly ManagedSurfaceCategory[] = [
  'configuration',
  'knowledge',
  'conversation',
  'files',
  'runtime',
];

const TEXT = {
  title: [
    'Managed capabilities',
    'Managed 功能说明',
    'Managed 功能說明',
    'Возможности Managed',
  ],
  description: [
    'Daemon surfaces that differ in Managed, with their current owner. Tracked makes a gap visible; it does not mean permanent exclusion.',
    '此处列出 Managed 与 daemon 的界面差异及当前归属。「已跟踪」表示缺口可见，不表示永久排除。',
    '此處列出 Managed 與 daemon 的介面差異及目前歸屬。「已追蹤」表示缺口可見，不表示永久排除。',
    'Различия интерфейсов daemon и Managed с текущим владельцем. «Отслеживается» показывает пробел, а не окончательное исключение.',
  ],
  search: ['Search surfaces', '搜索界面', '搜尋介面', 'Поиск интерфейсов'],
  empty: [
    'No surfaces match this search.',
    '没有符合搜索条件的界面。',
    '沒有符合搜尋條件的介面。',
    'Интерфейсы по этому запросу не найдены.',
  ],
  tracked: ['Tracked', '已跟踪', '已追蹤', 'Отслеживается'],
  trackedIn: ['Tracked in', '跟踪于', '追蹤於', 'Отслеживается в'],
} as const;

// 【補足】言語に対応する添字の文言を返す。value は [英語, ...その他] の可変長タプル型
// （readonly [string, ...string[]]）なので最低 1 要素（英語）は必ずある。
// MANAGED_SURFACE_DECISIONS の label/reason は [英語, 簡体字] の 2 要素しか持たないため、
// zh-TW や ru では value[index] が undefined になり、?? で英語（value[0]）にフォールバックする。
function localized(
  value: readonly [string, ...string[]],
  language: 'en' | 'zh-CN' | 'zh-TW' | 'ru',
): string {
  const index = ['en', 'zh-CN', 'zh-TW', 'ru'].indexOf(language);
  return value[index] ?? value[0];
}

// 【補足】ダイアログの中身（検索欄 + カテゴリ別一覧）。DialogContent の子として描画されるため、
// ダイアログが開いている間だけマウントされ、下の useEffect のリスナーもその間だけ有効になる。
function ManagedSurfaceDecisionsContent() {
  const { language } = useI18n();
  // 【補足】useId() はコンポーネントごとに一意な ID を生成する React フック。
  // セクション見出しの id と aria-labelledby を結び付けるのに使う。
  const id = useId();
  useEffect(() => {
    // Radix dismisses on document capture and prevents the native IME
    // cancellation. Mask that listener only, then restore the key for the input.
    //
    // 日本語
    // Radix（ダイアログ実装ライブラリ）は document のキャプチャフェーズで Escape を拾ってダイアログを閉じ、
    // ネイティブの IME 変換キャンセルを妨げてしまう。そのリスナーにだけ key を隠し、
    // その後入力欄のために key を元に戻す。
    //
    // 【補足】仕組み（日本語入力中に Esc で変換を取り消したらダイアログまで閉じる問題への対策）:
    //   1. window のキャプチャリスナーは document より先に呼ばれる。IME 変換中（isComposing、または
    //      変換中を示す keyCode 229）の Escape なら、event.key を自前プロパティ 'Process' で上書きする。
    //   2. 先に登録済みの Radix の document キャプチャリスナーは key='Process' を見るので閉じない。
    //   3. その後に一度だけ（once）走る document キャプチャリスナーで上書きプロパティを削除し、
    //      プロトタイプ本来の key（'Escape'）に戻す。入力欄自身のハンドラには正しい値が届く。
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      document.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { capture: true, once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () =>
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
  }, []);
  // 【補足】外部リンク（GitHub Issue）を開くハンドラ。埋め込み環境などでも適切に開くためのフック
  // （../../hooks/useExternalLinkOpener.ts）。
  const openExternalLink = useExternalLinkOpener();
  // 【補足】useFilterInput は IME 変換中は filterValue を更新しない検索欄用フック。
  // 分割代入の `filterValue: query` は「filterValue を query という名前で受け取る」という別名指定。
  const { filterValue: query, inputProps } = useFilterInput();
  const text = (value: readonly [string, ...string[]]) =>
    localized(value, language);
  // 【補足】検索は大文字小文字を無視した部分一致。ラベル・理由・カテゴリ名の全言語版、
  // 「Tracked」系の文言、Issue 番号（"15084" と "#15084" の両形式）を空白で連結した文字列に対して行う。
  // そのため表示言語と異なる言語で検索してもヒットする。
  const normalized = query.trim().toLowerCase();
  const visible = MANAGED_SURFACE_DECISIONS.filter((surface) =>
    [
      ...surface.label,
      ...surface.reason,
      ...MANAGED_SURFACE_CATEGORY_LABELS[surface.category],
      ...TEXT.tracked,
      ...TEXT.trackedIn,
      String(surface.issue),
      `#${surface.issue}`,
    ]
      .join(' ')
      .toLowerCase()
      .includes(normalized),
  );

  // 【補足】描画: ヘッダー、検索欄、カテゴリごとのセクション（該当 0 件のカテゴリは null で非表示）、
  // 各項目のラベル・「Tracked」バッジ・理由・GitHub Issue へのリンク、全件 0 件なら「該当なし」表示。
  return (
    <>
      <DialogHeader>
        <DialogTitle>{text(TEXT.title)}</DialogTitle>
        <DialogDescription>{text(TEXT.description)}</DialogDescription>
      </DialogHeader>
      <Input
        {...inputProps}
        type="search"
        placeholder={text(TEXT.search)}
        aria-label={text(TEXT.search)}
      />
      {CATEGORIES.map((category) => {
        const surfaces = visible.filter(
          (surface) => surface.category === category,
        );
        if (surfaces.length === 0) return null;
        return (
          <section
            key={category}
            aria-labelledby={`${id}-${category}`}
            className="space-y-3"
          >
            <h3 id={`${id}-${category}`} className="text-sm font-medium">
              {text(MANAGED_SURFACE_CATEGORY_LABELS[category])}
            </h3>
            <ul className="space-y-3">
              {surfaces.map((surface) => (
                <li
                  key={surface.id}
                  data-managed-surface={surface.id}
                  className="space-y-2 rounded-lg border p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-medium">
                      {text(surface.label)}
                    </h4>
                    <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                      {text(TEXT.tracked)}
                    </span>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {text(surface.reason)}
                  </p>
                  <a
                    className="inline-flex text-xs underline underline-offset-3 hover:text-foreground"
                    href={`https://github.com/QwenLM/qwen-code/issues/${surface.issue}`}
                    onClick={(event) =>
                      openExternalLink(
                        event,
                        `https://github.com/QwenLM/qwen-code/issues/${surface.issue}`,
                      )
                    }
                    target="_blank"
                    rel="noreferrer"
                  >
                    {text(TEXT.trackedIn)} #{surface.issue}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {visible.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          {text(TEXT.empty)}
        </p>
      )}
    </>
  );
}

// 【補足】公開コンポーネント。トリガーボタン（ラベルは TEXT.title）と、クリックで開くダイアログを持つ。
// Dialog は open 状態を内部管理（非制御）するので、呼び出し側は props なしで置くだけでよい。
// t('common.close') はアプリ共通の i18n 辞書、TEXT はこのファイル内のローカル辞書から文言を引いている。
export function ManagedSurfaceDecisionsDialog() {
  const { language, t } = useI18n();
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-managed-surface-decisions-trigger
        >
          {localized(TEXT.title, language)}
        </Button>
      </DialogTrigger>
      <DialogContent
        className="max-h-[calc(85vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-3xl"
        data-managed-surface-decisions
        closeLabel={t('common.close')}
      >
        <ManagedSurfaceDecisionsContent />
      </DialogContent>
    </Dialog>
  );
}
