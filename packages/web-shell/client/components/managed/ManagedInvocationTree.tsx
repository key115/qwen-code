// 【補足】このファイルの役割: マネージドセッションの診断パネルで、サブエージェント呼び出し
// （invocation）を親→子セッションの木構造として表示するコンポーネント。
// - 呼び出し元: ManagedDiagnosticsPanel.tsx の「agents」タブ（ManagedInvocationTree）。
// - ルートの呼び出し一覧（items）は親から渡され、ノードを展開すると子セッションの
//   エージェントトレース（provider.listAgentTrace）をページング取得して再帰的に描画する。
// - 子セッションの統計（トークン数など）は provider.getStatistics で取得する。
// - 取得前に祖先セッションすべてを getStatistics で再確認し、権限・ID の整合性を検証する。
// - 同時リクエスト数・ノード総数・深さに上限（treeBudget）を設けて、巨大/循環ツリーでの
//   リクエスト爆発を防ぐ。
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../ui/button';
import type {
  ManagedDiagnosticAgentTrace,
  ManagedDiagnosticStats,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { useManagedDiagnosticsText } from './managed-diagnostics-messages';

// 【補足】Invocation は配列要素型を取り出すインデックスアクセス型（T['items'][number]）。
// Java には直接対応する構文がない、型レベルの「要素型の抽出」。
type Invocation = ManagedDiagnosticAgentTrace['items'][number];
type Props = {
  provider: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
  running: boolean;
  onOpenChild?(sessionId: string): void;
};

// 【補足】treeBudget: 1 つのツリー表示全体で共有する「予算（上限）管理」オブジェクトを作る。
// - run(): 同時実行数を最大 3 に制限する簡易セマフォ。待ち行列 waiting に積み、空きができたら
//   drain() で開始する。開始時点で中断済みなら reject する。
// - admit(): 表示するノードを最大 200 個に制限する。既に登録済みのキーは常に許可する
//   （再描画で消えないように）。
// - target(): 同じ子セッションが複数の親ノードから参照された場合、最初に登録したノードだけを
//   展開可能にする（重複展開・循環の防止）。
// 戻り値の型は ReturnType<typeof treeBudget> で Budget 型として再利用している。
function treeBudget() {
  let active = 0;
  const waiting: Array<() => void> = [];
  const nodes = new Set<string>();
  const targets = new Map<string, string>();
  const run = <T,>(
    operation: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      const start = () => {
        if (signal.aborted) {
          reject(new Error('Aborted'));
          drain();
          return;
        }
        active++;
        void operation()
          .then(resolve, reject)
          .finally(() => {
            active--;
            drain();
          });
      };
      const drain = () => {
        while (active < 3 && waiting.length) waiting.shift()!();
      };
      waiting.push(start);
      drain();
    });
  return {
    run,
    admit(parent: string, items: Invocation[]) {
      return items.filter((item) => {
        const key = `${parent}:${item.taskId}`;
        if (nodes.has(key)) return true;
        if (nodes.size >= 200) return false;
        nodes.add(key);
        return true;
      });
    },
    target(child: string, key: string) {
      const previous = targets.get(child);
      if (previous && previous !== key) return false;
      targets.set(child, key);
      return true;
    },
  };
}

type Budget = ReturnType<typeof treeBudget>;

// 【補足】Branch: ある（子）セッションのエージェントトレースを 1 ページ（20 件）ずつ取得・表示する。
// - 祖先セッションを順に getStatistics で確認してから listAgentTrace を呼ぶ（スキーマ版 1 と
//   sessionId 一致を検証）。不一致は例外にして「利用不可」表示にする。
// - 5 秒ごとのポーリングと、タブが再表示（visibilitychange）された時に再取得する。
//   タブ非表示中はタイマーが発火しても読まない。inFlight で多重実行を防ぐ。
// - 「次へ」でカーソル（cursor）を進めると useEffect が再実行されて次ページを取得する。
function Branch({
  provider,
  sessionId,
  clientId,
  running,
  onOpenChild,
  ancestors,
  budget,
  depth,
}: Props & { ancestors: string[]; budget: Budget; depth: number }) {
  const t = useManagedDiagnosticsText();
  const [cursor, setCursor] = useState<string>();
  const [page, setPage] = useState<ManagedDiagnosticAgentTrace>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let inFlight = false;
    const read = async () => {
      if (inFlight || abort.signal.aborted) return;
      inFlight = true;
      try {
        const value = await budget.run(async () => {
          for (const parent of ancestors) {
            const permission = await provider.getStatistics(parent, {
              clientId,
              signal: abort.signal,
            });
            if (
              permission.sessionId !== parent ||
              permission.schemaVersion !== 1
            )
              throw new Error('Ancestor identity mismatch');
          }
          return provider.listAgentTrace(sessionId, {
            clientId,
            signal: abort.signal,
            cursor,
            limit: 20,
          });
        }, abort.signal);
        if (value.sessionId !== sessionId || value.schemaVersion !== 1)
          throw new Error('Trace identity mismatch');
        if (!abort.signal.aborted) {
          setPage(value);
          setError(false);
        }
      } catch {
        if (!abort.signal.aborted) {
          setPage(undefined);
          setError(true);
        }
      } finally {
        inFlight = false;
      }
    };
    void read();
    const visibleRead = () => {
      if (document.visibilityState === 'visible') void read();
    };
    const timer = window.setInterval(visibleRead, 5_000);
    document.addEventListener('visibilitychange', visibleRead);
    return () => {
      abort.abort();
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibleRead);
    };
  }, [provider, sessionId, clientId, ancestors, budget, cursor, running]);
  const items = page ? budget.admit(sessionId, page.items) : [];
  return (
    <div className="ml-3 space-y-2 border-l pl-3">
      {error && <p role="alert">{t('childUnavailable')}</p>}
      {!page && !error && <p role="status">{t('loading')}</p>}
      {page?.availability === 'partial' && <p role="status">{t('partial')}</p>}
      {page && items.length === 0 && !page.hasMore && <p>{t('empty')}</p>}
      {items.map((item) => (
        <Node
          key={`${sessionId}:${item.taskId}:${item.childSessionId ?? ''}`}
          {...{
            provider,
            sessionId,
            clientId,
            running,
            onOpenChild,
            ancestors,
            budget,
            depth,
            item,
          }}
        />
      ))}
      {page && items.length < page.items.length && (
        <p role="status">{t('treeLimit')}</p>
      )}
      {page?.hasMore && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setPage(undefined);
            setCursor(page.nextCursor ?? undefined);
          }}
        >
          {t('next')}
        </Button>
      )}
    </div>
  );
}

// 【補足】Node: 呼び出し 1 件のカード。状態・作成日時・継続元タスクを表示し、
// 子セッションがあれば「展開」「自身の使用量」「子セッションを開く」ボタンを出す。
// - nodeRunning: 親が実行中、または自身の state が終了状態でなければ実行中とみなす
//   （子 Branch のポーリング継続判定に渡る）。
// - expandable: 子があり、深さ 8 未満、祖先パスに含まれない（循環防止）、かつ target() で
//   展開権を得た場合のみ true。
// - expansion / usageSelection に budget を一緒に保存しているのは、ツリー全体が作り直された
//   （budget が変わった）とき古い開閉状態を無効化するため【推測】。
function Node({
  item,
  budget,
  ancestors,
  depth,
  ...props
}: Props & {
  item: Invocation;
  budget: Budget;
  ancestors: string[];
  depth: number;
}) {
  const t = useManagedDiagnosticsText();
  const [expansion, setExpansion] = useState<{
    budget: Budget;
    open: boolean;
  }>();
  const expanded = expansion?.budget === budget && expansion.open;
  const [usage, setUsage] = useState<ManagedDiagnosticStats>();
  const [usageSelection, setUsageSelection] = useState<{
    budget: Budget;
    open: boolean;
  }>();
  const usageOpen = usageSelection?.budget === budget && usageSelection.open;
  const [usageError, setUsageError] = useState(false);
  const child = item.childSessionId;
  const nodeRunning =
    props.running ||
    ![
      'completed',
      'failed',
      'cancelled',
      'settled',
      'success',
      'error',
    ].includes(item.state);
  const path = useMemo(
    () => [...ancestors, props.sessionId],
    [ancestors, props.sessionId],
  );
  const expandable =
    child &&
    depth < 8 &&
    !path.includes(child) &&
    budget.target(child, `${props.sessionId}:${item.taskId}`);
  useEffect(() => {
    if (!usageOpen || !child) return;
    const abort = new AbortController();
    setUsage(undefined);
    setUsageError(false);
    let inFlight = false;
    const read = async () => {
      if (inFlight || abort.signal.aborted) return;
      inFlight = true;
      await budget
        .run(async () => {
          for (const parent of path) {
            const permission = await props.provider.getStatistics(parent, {
              clientId: props.clientId,
              signal: abort.signal,
            });
            if (permission.sessionId !== parent)
              throw new Error('Ancestor identity mismatch');
          }
          return props.provider.getStatistics(child, {
            clientId: props.clientId,
            signal: abort.signal,
          });
        }, abort.signal)
        .then((value) => {
          if (!abort.signal.aborted) {
            if (value.sessionId !== child || value.schemaVersion !== 1)
              throw new Error('Usage identity mismatch');
            setUsage(value);
            setUsageError(false);
          }
        })
        .catch(() => {
          if (!abort.signal.aborted) {
            setUsage(undefined);
            setUsageError(true);
          }
        })
        .finally(() => {
          inFlight = false;
        });
    };
    void read();
    const visibleRead = () => {
      if (document.visibilityState === 'visible') void read();
    };
    const timer = window.setInterval(visibleRead, 5_000);
    document.addEventListener('visibilitychange', visibleRead);
    return () => {
      abort.abort();
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibleRead);
    };
  }, [
    usageOpen,
    child,
    path,
    budget,
    props.provider,
    props.clientId,
    nodeRunning,
  ]);
  return (
    <div
      role="treeitem"
      aria-level={depth}
      aria-expanded={expandable ? expanded : undefined}
      className="space-y-2 rounded-md border p-3 text-sm"
    >
      <p className="break-words font-medium">
        {item.description ?? item.taskId}
      </p>
      <p>
        {t('state')} · {item.state} ·{' '}
        {new Date(item.createdAt).toLocaleString()}
      </p>
      {item.predecessorTaskId && (
        <p className="text-muted-foreground">
          {t('continuation')} · {item.predecessorTaskId}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {expandable && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setExpansion({ budget, open: !expanded })}
          >
            {t(expanded ? 'collapse' : 'expand')}
          </Button>
        )}
        {child && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setUsageSelection({ budget, open: !usageOpen })}
          >
            {t('ownUsage')}
          </Button>
        )}
        {child && props.onOpenChild && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => props.onOpenChild?.(child)}
          >
            {t('openChild')}
          </Button>
        )}
      </div>
      {!child && (
        <p className="text-muted-foreground">{t('childUnavailable')}</p>
      )}
      {child && !expandable && <p role="status">{t('treeLimit')}</p>}
      {usageOpen && child && (
        <div className="space-y-2">
          <p>{t('ownOnly')}</p>
          {usageError ? (
            <p role="alert">{t('failed')}</p>
          ) : !usage ? (
            <p role="status">{t('loading')}</p>
          ) : usage.availability === 'unsupported' ? (
            <p>{t('unsupported')}</p>
          ) : usage.statistics ? (
            <>
              {usage.availability === 'partial' && (
                <p role="status">{t('partial')}</p>
              )}
              <p>
                {t('requests')}: {usage.statistics.totals.requests.total} ·{' '}
                {t('totalTokens')}:{' '}
                {usage.statistics.totals.requests.total > 0 &&
                usage.statistics.totals.usageKnown.total === 0
                  ? t('unknown')
                  : usage.statistics.totals.tokens.total}
              </p>
            </>
          ) : (
            <p>{t('not_recorded')}</p>
          )}
        </div>
      )}
      {expanded && expandable && child && (
        <Branch
          {...props}
          sessionId={child}
          ancestors={path}
          budget={budget}
          depth={depth + 1}
          running={nodeRunning}
        />
      )}
    </div>
  );
}

// 【補足】公開コンポーネント。provider / sessionId / clientId が変わるたびに新しい budget を作り、
// 祖先なし（depth=1）でルートの呼び出し一覧を描画する。上限超過分は treeLimit メッセージで知らせる。
export function ManagedInvocationTree({
  items,
  ...props
}: Props & { items: Invocation[] }) {
  const t = useManagedDiagnosticsText();
  const budget = useMemo(treeBudget, [
    props.provider,
    props.sessionId,
    props.clientId,
  ]);
  const ancestors = useMemo<string[]>(() => [], []);
  const admitted = budget.admit(props.sessionId, items);
  return (
    <div role="tree" aria-label={t('invocations')} className="space-y-3">
      {admitted.map((item) => (
        <Node
          key={`${props.sessionId}:${item.taskId}:${item.childSessionId ?? ''}`}
          {...props}
          item={item}
          budget={budget}
          ancestors={ancestors}
          depth={1}
        />
      ))}
      {admitted.length < items.length && <p role="status">{t('treeLimit')}</p>}
    </div>
  );
}
