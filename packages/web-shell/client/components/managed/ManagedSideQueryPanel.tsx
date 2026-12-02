import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Textarea } from '../ui/textarea';
import { Checkbox } from '../ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Markdown } from '../messages/Markdown';
import { isManagedSideQueryActive } from './managed-side-query-types';
import type { useManagedSideQueries } from './use-managed-side-queries';

// 【補足】このファイルの役割: マネージドセッション（Java 製 managed-agent-server 側で動くセッション）に対する
// 「サイドクエリ（side query）」のダイアログ UI。サイドクエリには 2 種類ある。
//   - btw: 本筋のタスクを止めずに投げる「ついでの質問（By The Way）」
//   - recap: これまでの会話の要約（セッション回顧）を生成する
// 状態管理・サーバー通信はすべて ./use-managed-side-queries.ts の useManagedSideQueries() フックが担い、
// このコンポーネントはその戻り値（sideQueries）を受け取って表示とボタン操作だけを行う。
// 呼び出し元: ./ManagedSessionsPage.tsx がセッション画面の一部としてレンダリングする。
// 回答はアカウント単位で非公開に保存され、メインタスクの実行には影響しない（下の 'private' メッセージ参照）。

// 【補足】UI 文言の辞書。各キーの値はタプル [英語, 簡体字中国語, 繁体字中国語, ロシア語] の順。
// `as const` でリテラル型として固定し、`satisfies` で「4 要素の文字列タプルを値に持つ Record」という
// 形を満たすかだけをコンパイル時に検査する（Java の型宣言と違い、推論された具体的な型は失われない）。
// これにより keyof typeof messages が 'btw' | 'recap' | ... のユニオン型になり、t() の引数を型安全にできる。
const messages = {
  btw: ['BTW', 'BTW 追问', 'BTW 追問', 'BTW'],
  recap: ['Session recap', '会话回顾', '會話回顧', 'Обзор сессии'],
  private: [
    'Saved privately for your account. The main task keeps running.',
    '记录仅当前账号可见，主任务继续执行。',
    '記錄僅當前帳號可見，主任務繼續執行。',
    'Сохранено только для вашей учётной записи. Основная задача продолжает выполняться.',
  ],
  empty: [
    'No saved answers yet.',
    '暂无已保存的回答。',
    '暫無已儲存的回答。',
    'Пока нет сохранённых ответов.',
  ],
  older: ['Older answers', '更早的回答', '更早的回答', 'Более ранние ответы'],
  question: [
    'Ask a follow-up question',
    '继续追问',
    '繼續追問',
    'Задать уточняющий вопрос',
  ],
  send: ['Ask', '提问', '提問', 'Спросить'],
  generate: ['Generate recap', '生成回顾', '生成回顧', 'Сгенерировать обзор'],
  stop: ['Stop', '停止', '停止', 'Остановить'],
  retry: ['Retry', '重试', '重試', 'Повторить'],
  confirm: [
    'Confirm original submission',
    '确认原提交结果',
    '確認原提交結果',
    'Подтвердить исходную отправку',
  ],
  unconfirmed: [
    'The submission is not confirmed. Confirm it using the original request.',
    '提交结果尚未确认，可使用原请求再次确认。',
    '提交結果尚未確認，可使用原請求再次確認。',
    'Отправка не подтверждена. Подтвердите её исходным запросом.',
  ],
  preparing: ['Preparing', '准备中', '準備中', 'Подготовка'],
  running: ['Answering', '回答中', '回答中', 'Отвечает'],
  completed: ['Completed', '已完成', '已完成', 'Завершено'],
  failed: ['Failed', '失败', '失敗', 'Ошибка'],
  cancelled: ['Stopped', '已停止', '已停止', 'Остановлено'],
  interrupted: ['Interrupted', '已中断', '已中斷', 'Прервано'],
  insufficient: [
    'There is not enough completed conversation to recap.',
    '已完成的对话不足，暂时无法生成回顾。',
    '已完成的對話不足，暫時無法生成回顧。',
    'Недостаточно завершённого разговора для обзора.',
  ],
  partial: [
    'This answer is incomplete.',
    '此回答不完整。',
    '此回答不完整。',
    'Этот ответ неполный.',
  ],
  unavailable: [
    'Generation is unavailable for this session.',
    '此会话暂不支持生成。',
    '此會話暫不支援生成。',
    'Генерация недоступна для этой сессии.',
  ],
  storage: [
    'Browser storage is unavailable. The question was not submitted.',
    '浏览器存储不可用，问题尚未提交。',
    '瀏覽器儲存不可用，問題尚未提交。',
    'Хранилище браузера недоступно. Вопрос не был отправлен.',
  ],
  automatic: [
    'Recap after I am away for five minutes',
    '离开五分钟后自动回顾',
    '離開五分鐘後自動回顧',
    'Обзор, если меня нет пять минут',
  ],
  automaticHint: [
    'Off by default. Runs after the main task and queue are idle.',
    '默认关闭，主任务与队列空闲后生成。',
    '預設關閉，主任務與佇列空閒後生成。',
    'По умолчанию выключено. Запускается, когда основная задача и очередь простаивают.',
  ],
  source: [
    'Completed user turns',
    '已完成的用户轮次',
    '已完成的使用者輪次',
    'Завершённые ходы пользователя',
  ],
  boundary: [
    'Source message boundary',
    '来源消息边界',
    '來源訊息邊界',
    'Граница исходного сообщения',
  ],
} as const satisfies Record<string, readonly [string, string, string, string]>;

// 【補足】サイドクエリダイアログ本体。
// - sideQueries: useManagedSideQueries() の戻り値。ReturnType<typeof fn> で「関数の戻り値の型」を
//   そのまま取り出している（専用 interface を定義せずに済む TypeScript のユーティリティ型）。
//   sideQueries.open が現在開いている種類（'btw' / 'recap' / undefined）で、undefined ならダイアログは閉じる。
// - interactive: 操作可能か（閲覧専用セッションや接続不能時は false）。false のとき送信・停止などを無効化する。
export function ManagedSideQueryPanel({
  sideQueries,
  interactive,
}: {
  sideQueries: ReturnType<typeof useManagedSideQueries>;
  interactive: boolean;
}) {
  const { language } = useI18n();
  // 【補足】現在の UI 言語に応じてタプルの添字を選ぶ簡易翻訳関数。
  // 対応外の言語（日本語含む）は添字 0 の英語にフォールバックする。
  const t = (key: keyof typeof messages) =>
    messages[key][
      language === 'zh-TW'
        ? 2
        : language === 'zh-CN'
          ? 1
          : language === 'ru'
            ? 3
            : 0
    ];
  const kind = sideQueries.open;
  const [question, setQuestion] = useState('');
  // 【補足】identity はフックが provider/clientId/sessionId 等から作るオブジェクト。
  // セッションが切り替わると別オブジェクトになるので、そのタイミングで入力中の質問をクリアする
  // （別セッションに前の質問が残って誤送信されるのを防ぐ）。
  useEffect(() => setQuestion(''), [sideQueries.identity]);
  // 【補足】表示中の種類（btw / recap）のクエリだけに絞り込む。
  const queries = sideQueries.queries.filter((query) => query.kind === kind);
  // 【補足】active: 同種のクエリが preparing / running 中か。
  // pending: 送信意図（intent）を sessionStorage に記録済みだが、サーバーの受理がまだ確認できていない種類。
  const active = queries.some(isManagedSideQueryActive);
  const pending = kind !== undefined && sideQueries.pending.includes(kind);
  // 【補足】新規生成できる条件: 種類が開いていて、このセッションで生成可能（サーバー機能・設定が有効）、
  // 実行中・確認待ちのものが無く、かつ操作可能であること。同種の多重実行を UI 側でも防ぐ。
  const canGenerate =
    !!kind && sideQueries.available(kind) && !active && !pending && interactive;
  // 【補足】フォーム送信処理。btw は入力した質問文を、recap は trigger: 'manual'（手動実行）を送る。
  // create() は受理されたかを返す Promise。btw が受理されたときだけ入力欄を空にする
  // （失敗時は入力を残して再送できるようにするため）。
  const submit = async () => {
    if (!canGenerate || !kind) return;
    const accepted = await sideQueries.create(
      kind === 'btw'
        ? { kind, question: question.trim() }
        : { kind, trigger: 'manual' },
    );
    if (accepted && kind === 'btw') setQuestion('');
  };
  // 【補足】描画内容の概要（JSX 内にはコメントを書けないためここで説明する）:
  //   1. Dialog は kind があるときだけ開き、閉じる操作で sideQueries.close() を呼ぶ。
  //   2. nextCursor があれば「過去の回答」ボタンでページング読み込み（loadMore）。
  //   3. 各クエリを article として表示: 質問文、状態バッジ、要約元の範囲（完了済みユーザーターン数と
  //      メッセージ境界の連番）、Markdown の回答本文、不完全（truncated/partial/filtered）表示、エラーコード。
  //   4. 実行中なら「停止」（cancel）、完了以外（失敗・停止・中断）なら同じ内容で「再試行」ボタン。
  //   5. error が 'storage_unavailable' なら「ブラウザストレージ不可で未送信」を表示。
  //   6. pending かつ実行中でない場合は「元の送信を確認」ボタンを出す。ネットワーク断などで受理が
  //      不明なとき、保存済みの同じ冪等キー（idempotency key）で再確認し二重実行を避けるため。
  //   7. recap の場合は「5 分離席したら自動で回顧」チェックボックス（既定オフ）。
  //   8. 生成不可なら「利用不可」の文言、可能なら btw 用の質問入力欄（最大 4096 文字）と送信ボタン。
  return (
    <Dialog
      open={!!kind}
      onOpenChange={(open) => {
        if (!open) sideQueries.close();
      }}
    >
      <DialogContent
        className="flex max-h-[calc(85vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] flex-col sm:max-w-2xl"
        data-managed-side-query-panel={kind}
      >
        <DialogHeader>
          <DialogTitle>{t(kind === 'recap' ? 'recap' : 'btw')}</DialogTitle>
          <DialogDescription>{t('private')}</DialogDescription>
        </DialogHeader>
        <div
          className="min-h-0 flex-1 space-y-4 overflow-y-auto"
          aria-live="polite"
        >
          {sideQueries.nextCursor && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void sideQueries.loadMore()}
            >
              {t('older')}
            </Button>
          )}
          {!queries.length && (
            <p className="text-muted-foreground">{t('empty')}</p>
          )}
          {queries.map((query) => (
            <article
              key={query.queryId}
              className="space-y-2 rounded-md border p-3"
              data-side-query-id={query.queryId}
            >
              {query.question && (
                <p className="whitespace-pre-wrap font-medium">
                  {query.question}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="secondary">{t(query.status)}</Badge>
                <span>
                  {t('source')}: {query.source.completedUserTurnCount}
                </span>
                <span>
                  {t('boundary')}: {query.source.completedTurnSequence}
                </span>
              </div>
              {query.text && <Markdown content={query.text} />}
              {query.outcome === 'insufficient_context' && (
                <p>{t('insufficient')}</p>
              )}
              {query.outcome &&
                ['truncated', 'partial', 'filtered'].includes(
                  query.outcome,
                ) && <p role="status">{t('partial')}</p>}
              {query.errorCode && <p role="status">{query.errorCode}</p>}
              {isManagedSideQueryActive(query) ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!interactive}
                  onClick={() => void sideQueries.cancel(query)}
                >
                  {t('stop')}
                </Button>
              ) : (
                query.status !== 'completed' && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!canGenerate}
                    onClick={() =>
                      void sideQueries.create(
                        query.kind === 'btw'
                          ? { kind: 'btw', question: query.question ?? '' }
                          : { kind: 'recap', trigger: 'manual' },
                      )
                    }
                  >
                    {t('retry')}
                  </Button>
                )
              )}
            </article>
          ))}
        </div>
        {sideQueries.error && (
          <p role="alert">
            {sideQueries.error === 'storage_unavailable'
              ? t('storage')
              : sideQueries.error}
          </p>
        )}
        {pending && !active && kind && (
          <div className="space-y-2" role="status">
            <p>{sideQueries.error ? t('unconfirmed') : t('preparing')}</p>
            <Button
              variant="outline"
              disabled={!interactive}
              onClick={() => void sideQueries.confirm(kind)}
            >
              {t('confirm')}
            </Button>
          </div>
        )}
        {kind === 'recap' && (
          <div className="space-y-1 text-sm">
            <label className="flex items-center gap-2">
              <Checkbox
                aria-label={t('automatic')}
                checked={sideQueries.automatic}
                disabled={
                  !interactive ||
                  (!sideQueries.available('recap') && !sideQueries.automatic)
                }
                onCheckedChange={(checked) =>
                  sideQueries.setAutomatic(checked === true)
                }
              />
              {t('automatic')}
            </label>
            <p className="text-xs text-muted-foreground">
              {t('automaticHint')}
            </p>
          </div>
        )}
        {!kind || !sideQueries.available(kind) ? (
          <p className="text-muted-foreground">{t('unavailable')}</p>
        ) : (
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {kind === 'btw' && (
              <Textarea
                aria-label={t('question')}
                placeholder={t('question')}
                maxLength={4096}
                rows={3}
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                disabled={!interactive}
              />
            )}
            <Button
              type="submit"
              disabled={!canGenerate || (kind === 'btw' && !question.trim())}
            >
              {t(kind === 'btw' ? 'send' : 'generate')}
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
