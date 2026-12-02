/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Warnings we know about and want to keep out of the user-facing terminal.
 * Listener accumulation on long-lived AbortSignals during multi-round agent
 * sessions is structural, not a real memory leak — the listeners are removed
 * (via {once:true} + reverse-cleanup in utils/abortController.ts) but a few
 * extreme cases (e.g. OpenAI retry storms layered with multiple wrappers) can
 * still graze the per-signal cap. Match any MaxListenersExceededWarning that
 * mentions AbortSignal so we cover every shape Node ≥20 emits — `[AbortSignal]`,
 * `[AbortSignal{...}]`, `[AbortSignal { ... }]`. We deliberately don't match
 * the generic `EventTarget` token so unrelated EventTarget leaks stay visible.
 *
 * 日本語
 * ユーザー向けの端末表示では抑制する既知の警告。
 * 複数ラウンドにわたるエージェントセッションで、長く存続する AbortSignal にリスナーがたまるのは
 * 構造上の理由による。実際のメモリリークではなく、リスナーは utils/abortController.ts で
 * {once:true} と逆順の後片付けにより解除される。ただし、複数のラッパーで OpenAI の再試行が
 * 大量に発生するなどの極端な状況では、シグナルごとの上限に達することがある。
 * AbortSignal に言及する MaxListenersExceededWarning を検出し、Node.js 20 以降が出す
 * `[AbortSignal]`、`[AbortSignal{...}]`、`[AbortSignal { ... }]` のいずれにも対応する。
 * 一般的な `EventTarget` には意図的に一致させず、無関係な EventTarget のリークは表示する。
 */
const SUPPRESSED_WARNINGS: RegExp[] = [
  /MaxListenersExceededWarning.*AbortSignal/,
];

function isSuppressed(warning: Error): boolean {
  const text = `${warning.name}: ${warning.message}`;
  return SUPPRESSED_WARNINGS.some((re) => re.test(text));
}

function isDebugMode(): boolean {
  if (process.env['NODE_ENV'] === 'development') return true;
  const truthy = (v: string | undefined) =>
    !!v && v !== '0' && v.toLowerCase() !== 'false';
  return truthy(process.env['DEBUG']) || truthy(process.env['QWEN_DEBUG']);
}

let installedHandler: ((warning: Error) => void) | null = null;

/**
 * For tests only — uninstall the handler and reset internal state.
 *
 * 日本語
 * テスト専用。ハンドラーを外し、内部状態をリセットする。
 */
export function resetWarningHandlerForTests(): void {
  if (installedHandler) {
    process.removeListener('warning', installedHandler);
    installedHandler = null;
  }
}

/**
 * Install a process-level `warning` handler that swallows the well-known
 * `MaxListenersExceededWarning` for AbortSignal while letting every other
 * warning through — including generic EventTarget leak warnings, which we
 * leave visible because they likely indicate a real leak elsewhere. In
 * debug mode (NODE_ENV=development, or DEBUG / QWEN_DEBUG set), all
 * warnings are forwarded so developers can still see them.
 *
 * Implementation note: simply adding a `warning` listener does NOT prevent
 * Node's default printer from writing to stderr — the default handler is
 * registered as an ordinary listener (`lib/internal/process/warning.js`).
 * To actually suppress targeted warnings, we capture the existing listeners
 * (which include the default printer and any third-party telemetry hooks),
 * remove them, then install ours as the sole listener. Non-suppressed
 * warnings get fanned out to the captured listeners so the default printer
 * still fires for them; suppressed warnings stop here.
 *
 * Idempotent — repeated calls are a no-op.
 *
 * 日本語
 * プロセス全体に `warning` ハンドラーを登録し、AbortSignal に関する既知の
 * `MaxListenersExceededWarning` だけを抑える。一般的な EventTarget のリーク警告など、
 * ほかの警告はすべて通す。そうした警告は別の箇所で実際にリークが起きている可能性がある。
 * デバッグモード（NODE_ENV=development、または DEBUG か QWEN_DEBUG が設定済み）では、
 * 開発者が確認できるようにすべての警告を転送する。
 * `warning` リスナーを追加するだけでは、Node.js の既定の警告出力は標準エラーに書き込み続ける。
 * 既定のハンドラーも通常のリスナーとして登録されるため（`lib/internal/process/warning.js`）。
 * 対象の警告を実際に抑制するため、既定の出力とサードパーティーのテレメトリフックを含む
 * 既存のリスナーを記録して削除し、このハンドラーだけを登録する。
 * 抑制の対象外であれば、記録した各リスナーへ転送し、既定どおり出力する。対象の警告はここで止める。
 * 冪等なので、繰り返し呼び出しても何もしない。
 */
export function initializeWarningHandler(): void {
  if (installedHandler) return;

  // Snapshot everything currently listening on 'warning' (Node's default
  // onWarning printer + any third-party telemetry subscribers). We will fan
  // out non-suppressed warnings back to them.
  //
  // Trade-offs to be aware of (documented for future readers):
  //  - Listeners ADDED via `process.on('warning', ...)` after this init are
  //    independent of our snapshot. They receive `process.emit('warning')`
  //    directly and bypass the suppression filter. Node's default printer
  //    is in our snapshot (not added later), so stderr stays clean; late
  //    telemetry will see the full warning stream including AbortSignal
  //    leaks. This is intentional — telemetry should see what's happening.
  //  - Listeners REMOVED via `process.removeListener('warning', fn)` after
  //    this init have no effect: we hold our own strong reference in the
  //    snapshot. Re-snapshotting per warning doesn't fix this because the
  //    listeners are already removed from Node's list (we called
  //    `process.removeAllListeners` to disable Node's default printing of
  //    suppressed warnings). Callers who need conditional fan-out should
  //    install BEFORE initializeWarningHandler.
  //
  // 日本語
  // 現在 'warning' を受け取るリスナーをすべて記録する。
  // Node.js 既定の onWarning 出力やサードパーティーのテレメトリの購読処理も含む。
  // 抑制していない警告は各リスナーへ転送する。
  //
  // この方式で考慮すべき動作。
  // - 初期化してから `process.on('warning', ...)` で追加したリスナーは
  // この記録に含まれない。`process.emit('warning')` から
  // 直接警告を受け取るため、抑制の対象にならない。
  // Node.js の既定の出力は初期化時に記録済みなので、対象の警告は標準エラーには出ない。
  // 後から登録したテレメトリには、AbortSignal のリーク警告も
  // 含めてすべて届く。実際の状況を把握できるようにするための意図した動作。
  // - 初期化後に `process.removeListener('warning', fn)` を呼んでも、
  // 記録済みのリスナーには影響しない。このハンドラーは
  // 記録時の強参照を保持するため。警告ごとに記録し直しても、
  // 各リスナーはすでに Node.js のリストから削除されているので解決しない。
  // 抑制対象の警告が既定の方法で出力されないよう、
  // `process.removeAllListeners` を呼んでいるため。条件付きで警告の転送を受けたい
  // 呼び出し元は、initializeWarningHandler の前に登録する。
  const priorListeners = [...process.listeners('warning')] as Array<
    (warning: Error) => void
  >;

  installedHandler = (warning: Error) => {
    // Evaluate isDebugMode() per warning so DEBUG / QWEN_DEBUG can be
    // toggled at runtime (e.g. via a `/debug` slash command) without
    // re-running initializeWarningHandler.
    //
    // 日本語
    // 警告ごとに isDebugMode() を評価する。
    // これで `/debug` スラッシュコマンドなどにより実行中に DEBUG や QWEN_DEBUG を変更しても、
    // initializeWarningHandler を再実行せずに反映できる。
    if (!isDebugMode() && isSuppressed(warning)) return;
    for (const fn of priorListeners) {
      try {
        fn(warning);
      } catch {
        // Don't let a misbehaving prior listener (e.g. a buggy telemetry
        // hook) take down warning delivery for the rest of the chain.
        //
        // 日本語
        // 不具合のあるテレメトリフックなど、以前に登録したリスナーの異常で
        // ほかのリスナーへの警告の配信を止めない。
      }
    }
  };

  process.removeAllListeners('warning');
  process.on('warning', installedHandler);
}
