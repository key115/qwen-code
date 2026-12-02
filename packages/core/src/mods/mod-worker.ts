/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod 実行用ワーカースレッドの本体。runtime.ts の ModRuntime が
// `new Worker(...)` でこのファイルを起動する（workerData は中断フラグ用の SharedArrayBuffer）。
// 各 Mod（プラグイン）ごとに QuickJS（WASM 上の軽量 JS エンジン）の独立した実行環境（Realm）を作り、
// guest.ts のゲストランタイムを介して Mod のフックを呼び出す。Node.js の API には一切触れさせない
// サンドボックス設計で、Mod が使える機能は `$.xxx` API（bridge 経由のホスト呼び出し）だけ。
// 全体の流れ:
//   1. ホストから 'load' を受け、各 Mod を compileModModules()（module-loader.ts）でコンパイルし
//      Realm にロード → register() でフック登録 → session.start イベントを配信 → フック有無の宣言を返す。
//   2. 以降、ホストからルートディスパッチ（tool / render / turn-start など）を 1 件ずつ受け、
//      dispatch() で全 Mod のフックをチェーン状に呼ぶ（Mod 0 → 1 → ... → 最下層 bottom）。
//   3. フックが `$.xxx` を呼ぶと hostCall() が処理し、必要ならホストへ依頼メッセージ（ModReply）を送り、
//      応答（ModRequest の *-result）を id で対応付けて Promise を解決する。
//   4. タイムアウト: フック 1 回ごと（ModBudget 10 秒）とルート全体（60 秒）の 2 段。ホスト側の処理を
//      待っている間は時計を止める（updateActivity() でホストに通知）。
// 用語: realm = Mod 1 つ分の QuickJS 環境 / call（ModInvocation）= フック 1 回の呼び出し /
//   frames = 入れ子呼び出しで既に実行中のフック登録の一覧（同じフックの再入を避ける）/
//   epoch = ルートディスパッチの世代番号（古い呼び出しを無効化する）。
import { parentPort, workerData } from 'node:worker_threads';
import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import { CLAUDE_CODE_EVENTS_VERSION } from './claude-events.js';
import { MOD_GUEST_FACTORY } from './guest.js';
import { compileModModules } from './module-loader.js';
import { modToolInputView } from './tool-dialect.js';
import type { ModToolCallInput, ModToolCheckResult } from './tool-events.js';
import {
  MOD_MAX_BYTES,
  MOD_TIMEOUT_MS,
  MOD_END_TIMEOUT_MS,
  type ModCommand,
  type ModHostRead,
  type ModPlugin,
  type ModQueuedPrompt,
  type ModModelCompleteInput,
  type ModModelCompleteResult,
  type ModReply,
  type ModSessionFacts,
  type ModStoreOperation,
  type ModWorkerRequest,
} from './types.js';
import {
  ENGINE_NODE,
  MOD_ROW_SITES,
  type ModRenderSite,
  type ModRenderSurface,
} from './render-tree.js';
import {
  MOD_EVENTS,
  MOD_HOST_EVENTS,
  MOD_HOST_READ_EVENTS,
  MOD_STORE_EVENTS,
  MOD_TOOL_EVENTS,
  MOD_METHODS,
  MOD_READS,
  ModBudget,
  ModRenderShapeError,
  ModTimeoutError,
  assertModDepth,
  engineOrigin,
  isModMethod,
  modelCompleteCall,
  promptSubmitCall,
  record,
  settingsReadSource,
  validateInput,
  validateResult,
  validModelResult,
  type ModEvent,
  type ModFrame,
  type ModInput,
  type ModInvocation,
  type ModModelScope,
  type ModOrigin,
} from './dispatch.js';

// 【補足】ワーカー全体の状態（モジュールスコープの変数。ワーカー 1 つにつき 1 組）。
//   port: ホストとの通信口（`!` は「null ではない」と型チェッカーに伝える非 null アサーション）。
//   cancelled: ホストと共有する中断フラグ（0 以外なら中断）。
//   wasm: QuickJS の WASM モジュール（トップレベル await で読み込み完了を待つ。ESM ならではの書き方）。
//   realms: Mod ごとの実行環境（配列の添字がプラグイン番号）。calls: 実行中のフック呼び出し（id → 状態）。
//   commands: 登録済みスラッシュコマンド。notifications: 実行中の bridge 呼び出し（ルート終了前に全完了を待つ）。
//   guestNotifications: そのうち時計を止めない（Mod 自身の処理時間とみなす）呼び出し。
//   hostOperations: ホストに依頼中の実ツール実行（host-call）。
const port = parentPort!;
const cancelled = new Int32Array(workerData as SharedArrayBuffer);
const wasm = await newQuickJSWASMModuleFromVariant(variant);
const realms: Realm[] = [];
const calls = new Map<number, ModInvocation>();
const commands = new Map<string, ModCommand & { plugin: string }>();
const notifications = new Set<Promise<unknown>>();
const guestNotifications = new Set<Promise<unknown>>();
const hostOperations = new Map<
  number,
  {
    parent?: ModInvocation;
    frames: ModFrame[];
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
  }
>();
// $.turn.abort calls waiting for the host, which owns the running turn.
// ホストの応答を待っている $.turn.abort 呼び出し（実行中のターンはホストが所有している）。
const turnAborts = new Map<
  number,
  { resolve: () => void; reject: (error: Error) => void }
>();
// $.prompt.submit calls waiting for the host to queue what they submitted.
// 送信内容をホストがキューに積むのを待っている $.prompt.submit 呼び出し。
const promptQueues = new Map<
  number,
  { resolve: (refused?: string) => void; reject: (error: Error) => void }
>();
// $.env.get and $.settings.read calls waiting for the host's answer.
// ホストの応答を待っている $.env.get と $.settings.read 呼び出し。
const hostReads = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
// $.model.complete calls the host is running, by host operation id.
// ホストが実行中の $.model.complete 呼び出し（キーはホスト操作 ID）。
const modelOperations = new Map<
  number,
  {
    parent?: ModInvocation;
    cancellation: Int32Array;
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
  }
>();
// The AbortController behind each running call's `options.signal`, by the
// caller's invocation and the token its guest gave the call.
// 実行中の各呼び出しの `options.signal` の裏にある AbortController。キーは呼び出し元の
// invocation ID と、ゲストがその呼び出しに付けたトークン（"<callId>:<token>"）。
// 【補足】ゲスト側で signal が中断されると bridge 経由で 'model.abort' が届き、ここから abort() する。
const modelSignals = new Map<string, AbortController>();
// $.store calls the host is answering, by id.
// ホストが応答中の $.store 呼び出し（キーは ID）。
const storeCalls = new Map<
  number,
  {
    parent?: ModInvocation;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }
>();
// 【補足】ルートディスパッチ単位の状態（新しいルート開始時にリセット）:
//   serial: 呼び出し・操作 ID の採番、epoch: ルートの世代、rootId: 現在のルート番号、
//   rootBudget: ルート全体の持ち時間、toolRoot: tool ルートか、native: ホストが実行中と報告した
//   ネイティブツール操作 ID、reportedNative / reportedPhase: 最後にホストへ報告した値、
//   activityRevision: activity 通知の版数、phase: ホストと同期する段階番号、checks: 処理中の
//   権限チェック数、lastCheck: 最後に受けた tool-check の ID、executing: QuickJS 実行中の深さ、
//   starting: session.start 中か（コマンド登録はこの間だけ可能）、busy: ルート処理中か、
//   logChars: ログ文字数の累計（上限 100,000）、operations: 操作回数（上限 4096）、
//   pumping: kick() のジョブ処理ループが動作中か、builtinTool: 組み込みツール判定結果。
let serial = 0;
let epoch = 0;
let rootId = 0;
let rootBudget: ModBudget | undefined;
let toolRoot = false;
let native: number | undefined;
let reportedNative: number | undefined;
let activityRevision = 0;
let phase = 0;
let reportedPhase = 0;
let checks = 0;
let lastCheck = 0;
let executing = 0;
let starting = false;
let busy = false;
let logChars = 0;
let debugLogEnabled = true;
let operations = 0;
let pumping = false;
let builtinTool: string | undefined;
let surface: ModRenderSurface | null = null;
let sites: readonly ModRenderSite[] = [];
let version = 'unknown';
// Whether the host runs what `$.prompt.submit` submits.
// `$.prompt.submit` で送信されたものをホストが実行するか。
let submitsPrompts = false;
// Whether the host runs `$.model.complete` calls.
// ホストが `$.model.complete` 呼び出しを実行するか。
let runsModels = false;
// Whether the host keeps each plugin's `$.store`.
// ホストがプラグインごとの `$.store` を保持するか。
let keepsStore = false;
// Whether the host answers `$.env.get` and `$.settings.read`.
// ホストが `$.env.get` と `$.settings.read` に応答するか。
let readsHost = false;
// The events this host runs: those it raises only where it draws need a site.
// このホストが実行するイベント。描画する場所でのみ発生させるイベントは、描画サイトが必要になる。
let supported: readonly ModEvent[] = MOD_EVENTS;
// A render hook that keeps failing the same way is said once per load.
// 同じ理由で失敗し続ける描画フックは、ロードごとに 1 回だけログに出す。
const renderSkips = new Set<string>();
let facts: ModSessionFacts | undefined;
// 【補足】send: ホストへメッセージを送る（現在のルート番号と段階番号を付ける）。
// abandoned: ルート全体が中断（共有フラグ）またはタイムアウトしたか。
const send = (reply: ModReply, root = rootId) =>
  port.postMessage({ ...reply, root, phase });
const abandoned = () =>
  Atomics.load(cancelled, 0) !== 0 || rootBudget?.expired === true;
// The timeout timer cannot fire during a synchronous guest slice.
// ゲストの同期実行区間の間はタイムアウトのタイマーが発火できないので、期限（deadline）も直接比較する。
// 【補足】modelAbandoned: model.complete フック内の処理なら、その呼び出しの signal・期限切れも中断扱いにする。
// callAbandoned: 呼び出し（とその親たち）が中断・世代切れ・終了済みか。assertLive / assertBudget はその検査版。
const modelAbandoned = (scope?: ModModelScope) =>
  scope !== undefined &&
  (scope.signal.aborted || performance.now() >= scope.deadline);
const callAbandoned = (call?: ModInvocation): boolean =>
  abandoned() ||
  Boolean(
    call &&
      (call.epoch !== epoch ||
        call.closed ||
        modelAbandoned(call.modelScope) ||
        (call.parent && callAbandoned(call.parent))),
  );
const assertLive = (call?: ModInvocation, modelScope?: ModModelScope) => {
  if (callAbandoned(call) || modelAbandoned(modelScope))
    throw new Error('Mod dispatch cancelled or timed out.');
};
const assertBudget = (call: ModInvocation) => {
  if (call.budget.expired) throw new ModTimeoutError();
};

// The root's clock stops while all it waits on is the host: a native tool
// or a model call.
// ルートの時計は、待っているものがホスト側の処理（ネイティブツールかモデル呼び出し）だけの間は止まる。
// 【補足】止めてよい条件: 待ち対象がある、かつ中断されていない、かつ QuickJS が実行中でなく、
// Mod 自身の処理（guestNotifications・保留中のジョブ）も無く、時計が動いている生きた呼び出しも無いこと。
// 状態が変わったらルートの ModBudget を pause/resume し、ホストへ activity を送って
// ホスト側（runtime.ts）のタイマーも同じように止めさせる。
function updateActivity(): void {
  if (!busy || !rootBudget) return;
  const waiting =
    !checks && toolRoot && native !== undefined && hostOperations.has(native)
      ? native
      : modelOperations.keys().next().value;
  const lending =
    waiting !== undefined &&
    !abandoned() &&
    !executing &&
    !guestNotifications.size &&
    !realms.some((realm) => realm.runtime.hasPendingJob()) &&
    ![...calls.values()].some((call) => call.live && !call.budget.lending);
  if (lending !== rootBudget.lending) {
    if (lending) rootBudget.pause();
    else rootBudget.resume();
  }
  const operation = lending ? waiting : undefined;
  if (operation !== reportedNative || phase !== reportedPhase) {
    reportedNative = operation;
    reportedPhase = phase;
    send({ type: 'activity', revision: ++activityRevision, operation });
  }
}

// 【補足】Realm: Mod 1 つ分の QuickJS 実行環境。メモリ 64 MiB・スタック 1 MiB に制限し、
// 割り込みハンドラ（QuickJS が実行中に定期的に呼ぶ関数。true を返すと実行を中断）で
// 無限ループやタイムアウトを止める。guest は guest.ts のファクトリが返すゲストランタイムのハンドル。
// patterns: Mod が登録したフックのイベントパターン（"tool.*" や "!ui.render" など）。
// QuickJSHandle は QuickJS 内の値への参照で、使い終わったら dispose() で解放する必要がある
// （WASM 側のメモリは JS の GC では回収されないため。Java の try-with-resources に近い扱い）。
class Realm {
  readonly runtime = wasm.newRuntime();
  readonly vm = this.runtime.newContext();
  readonly guest: QuickJSHandle;
  patterns: string[] = [];
  // Beside each pattern, the render sites its matcher's component allows;
  // null where it names no component.
  // 各パターンに対応する、そのマッチャーの component が許す描画サイト。component を指定していなければ null。
  renderSites: Array<readonly string[] | null> = [];
  private sliceDeadline = Infinity;
  private executingCall?: ModInvocation;
  private notifying = false;
  constructor(readonly plugin: ModPlugin) {
    this.runtime.setMemoryLimit(64 * 1024 * 1024);
    this.runtime.setMaxStackSize(1024 * 1024);
    // 【補足】中断条件: 1 回の同期実行区間の期限超過（通常 10 秒、通知中は 25ms）、ルート全体の中断、
    // 実行中の呼び出しの持ち時間切れ・中断。通知（abort/finish の後始末）中はルート中断でも止めない。
    this.runtime.setInterruptHandler(() => {
      if (performance.now() >= this.sliceDeadline) return true;
      if (this.notifying) return false;
      if (abandoned()) return true;
      const active = this.executingCall;
      // A pending promise job has no invocation ID. Per-call limits are
      // enforced at its own hook and API boundaries instead.
      // 保留中の Promise ジョブには呼び出し ID が無い。呼び出しごとの制限は、代わりに
      // そのフック自身や API の境界で適用する。
      return (
        active !== undefined && (active.budget.expired || callAbandoned(active))
      );
    });
    // 【補足】bridge: ゲスト（QuickJS 内）からホスト（このワーカー）を呼ぶための関数 modCall。
    // ゲストの `$.xxx(...)` や next(e) は最終的にこれを呼ぶ。処理:
    //   - 'model.abort' は同期的に該当 AbortController を中断して終わり。
    //   - それ以外は入力 JSON のサイズ・深さを検査し、QuickJS 側の Promise（deferred）を作って返す。
    //     実処理 hostCall() は次のマイクロタスクで非同期に実行し、結果を JSON 文字列で deferred に解決する。
    //   - 完了時は kick() で QuickJS の保留ジョブを進め、updateActivity() で時計の状態を更新する。
    const bridge = this.vm.newFunction('modCall', (id, kind, data, token) => {
      const callId = this.vm.getNumber(id);
      const method = this.vm.getString(kind);
      if (method === 'model.abort') {
        modelSignals.get(`${callId}:${this.vm.getNumber(data)}`)?.abort();
        return this.vm.undefined;
      }
      const json = this.vm.getString(data);
      if (Buffer.byteLength(json) > MOD_MAX_BYTES)
        throw new Error('Mod API input is too large.');
      assertModDepth(json, 'Mod API input');
      const deferred = this.vm.newPromise();
      let modelKey: string | undefined;
      let model: AbortController | undefined;
      // Register before yielding so the same guest slice can cancel the call.
      // 制御を返す前に登録しておくことで、同じゲスト実行区間の中でも呼び出しを取り消せるようにする。
      if (method === 'model.complete') {
        modelKey = `${callId}:${this.vm.getNumber(token)}`;
        model = new AbortController();
        modelSignals.set(modelKey, model);
      }
      const task = Promise.resolve().then(() =>
        hostCall(callId, method, JSON.parse(json), model),
      );
      notifications.add(task);
      // A model call waits on the host as a next does, so its clock may stop.
      // モデル呼び出しは next と同様にホストを待つので、その間は時計を止めてよい（guestNotifications に入れない）。
      if (method !== 'next' && method !== 'model.complete')
        guestNotifications.add(task);
      void task
        .then((value) => {
          const json = JSON.stringify({
            value,
            voidValue:
              record(value) && 'value' in value && value['value'] === undefined,
          });
          if (Buffer.byteLength(json) > MOD_MAX_BYTES)
            throw new Error('Mod API result is too large.');
          const result = this.vm.newString(json);
          deferred.resolve(result);
          result.dispose();
        })
        .catch((error) => {
          const value = this.vm.newError(String(error).slice(0, 4000));
          deferred.reject(value);
          value.dispose();
        })
        .finally(() => {
          if (modelKey !== undefined) modelSignals.delete(modelKey);
          notifications.delete(task);
          guestNotifications.delete(task);
          deferred.dispose();
          kick();
          updateActivity();
        });
      return deferred.handle;
    });
    // 【補足】status: ゲストからの同期的な問い合わせ・検証用関数 modStatus。
    //   validate: next(e) に渡す入力の検証、validateResult: フックの戻り値の検証、
    //   promptFallback: prompt.submit の戻り値を検証し、後で使う代替結果として保存、
    //   aborted: 呼び出しが中断されたか、ms / それ以外: 持ち時間の総量 / 残り時間。
    const status = this.vm.newFunction('modStatus', (id, key, input) => {
      const call = calls.get(this.vm.getNumber(id));
      const name = this.vm.getString(key);
      if (
        name === 'validate' ||
        name === 'validateResult' ||
        name === 'promptFallback'
      ) {
        if (!call?.live || callAbandoned(call))
          throw new Error('Mod continuation is no longer active.');
        assertBudget(call);
        const json = this.vm.getString(input);
        if (name !== 'validate' && Buffer.byteLength(json) > MOD_MAX_BYTES)
          throw new Error('Mod result is too large.');
        assertModDepth(json, 'Mod value');
        const value = JSON.parse(json);
        if (name === 'validate') validateInput(call.event, value, call.input);
        else {
          validateResult(call.event, value, call.input);
          if (name === 'promptFallback')
            call.promptFallback = Promise.resolve(value);
        }
        return this.vm.undefined;
      }
      if (name === 'aborted')
        return call?.aborted || call?.budget.expired || callAbandoned(call)
          ? this.vm.true
          : this.vm.false;
      return this.vm.newNumber(
        call ? (name === 'ms' ? call.budget.ms : call.budget.remainingMs) : 0,
      );
    });
    // 【補足】guest.ts のゲストランタイム（文字列のソース）を評価してファクトリ関数を得て、bridge・status・
    // プラグイン名とルート・描画面を渡して呼び出し、ゲストオブジェクトを得る。不要になったハンドルは即 dispose。
    const factory = this.vm.unwrapResult(
      this.vm.evalCode(MOD_GUEST_FACTORY, 'mod-host.js'),
    );
    const identity = this.vm.newString(
      JSON.stringify({ name: plugin.name, root: plugin.source.root }),
    );
    const drawnOn = this.vm.newString(surface ?? '');
    this.guest = this.vm.unwrapResult(
      this.vm.callFunction(
        factory,
        this.vm.undefined,
        bridge,
        status,
        identity,
        drawnOn,
      ),
    );
    factory.dispose();
    bridge.dispose();
    status.dispose();
    identity.dispose();
    drawnOn.dispose();
  }
  // 【補足】QuickJS のコードを同期実行する区間を囲む。区間の期限（sliceDeadline）と実行中の呼び出しを設定し、
  // executing カウンタで「Mod が実行中（時計を止めない）」ことを updateActivity() に伝える。
  execute<T>(action: () => T, call?: ModInvocation): T {
    executing++;
    updateActivity();
    this.sliceDeadline =
      performance.now() + (this.notifying ? 25 : MOD_TIMEOUT_MS);
    this.executingCall = call;
    try {
      return action();
    } finally {
      this.executingCall = undefined;
      this.sliceDeadline = Infinity;
      executing--;
      updateActivity();
    }
  }
  // 【補足】pump: QuickJS 内の保留中の Promise ジョブ（マイクロタスク）を最大 64 件実行する。
  // QuickJS は Node のイベントループと独立しているため、こちらから明示的に回す必要がある。
  // settle: QuickJS の Promise ハンドルの解決を待ち、結果（JSON 文字列）を検査・パースして返す。
  pump(): void {
    const jobs = this.execute(() => this.runtime.executePendingJobs(64));
    if (jobs.error) jobs.error.dispose();
  }
  async settle(handle: QuickJSHandle): Promise<unknown> {
    const pending = this.vm.resolvePromise(handle);
    handle.dispose();
    kick();
    const value = this.vm.unwrapResult(await pending);
    try {
      if (this.vm.typeof(value) === 'undefined') return undefined;
      const json = this.vm.getString(value);
      if (Buffer.byteLength(json) > MOD_MAX_BYTES)
        throw new Error('Mod result is too large.');
      assertModDepth(json, 'Mod result');
      return JSON.parse(json);
    } finally {
      value.dispose();
    }
  }
  // 【補足】invoke: ゲストの run（フックチェーンの実行）または recover（エラー後の回復処理）を呼び、結果を待つ。
  // notify: ゲストの abort / finish（中断通知と後始末）を呼ぶ。後始末はゲストの例外で妨げられないよう握りつぶす。
  async invoke(
    call: ModInvocation,
    method: 'run' | 'recover',
    data: ModInput,
  ): Promise<unknown> {
    assertLive(call);
    assertBudget(call);
    const input = this.vm.newString(JSON.stringify({ ...data, id: call.id }));
    try {
      return await this.settle(
        this.execute(
          () =>
            this.vm.unwrapResult(
              this.vm.callMethod(this.guest, method, [input]),
            ),
          call,
        ),
      );
    } finally {
      input.dispose();
    }
  }
  notify(method: string, id: number): void {
    const input = this.vm.newNumber(id);
    this.notifying = true;
    try {
      this.execute(() =>
        this.vm.unwrapResult(this.vm.callMethod(this.guest, method, [input])),
      ).dispose();
    } catch {
      /* Guest abort listeners cannot prevent cleanup. （ゲストの abort リスナーが例外を投げても後始末は妨げられない） */
    } finally {
      this.notifying = false;
      input.dispose();
    }
  }
  // 【補足】Mod をロードする: ソースをコンパイル → QuickJS のモジュールローダーを compileModModules() の
  // 結果表だけを引くよう設定（表に無いモジュールは読めない）→ エントリを ES モジュールとして評価 →
  // export された register 関数とオプションをゲストの load に渡し、登録されたフックのパターンと描画サイトを保存。
  async load(): Promise<void> {
    const { modules, imports } = await compileModModules(this.plugin.source);
    this.runtime.setModuleLoader(
      (name) => {
        const source = modules.get(name);
        if (source === undefined) throw new Error('Unknown Mod module.');
        return source;
      },
      (base, name) => {
        const resolved = imports.get(base)?.get(name);
        if (!resolved) throw new Error('Unknown Mod import.');
        return resolved;
      },
    );
    const evaluation = this.execute(() =>
      this.vm.unwrapResult(
        this.vm.evalCode(
          modules.get(this.plugin.source.entry)!,
          this.plugin.source.entry,
          { type: 'module' },
        ),
      ),
    );
    const namespacePromise = this.vm.resolvePromise(evaluation);
    evaluation.dispose();
    kick();
    const namespace = this.vm.unwrapResult(await namespacePromise);
    const register = this.vm.getProp(namespace, 'register');
    const options = this.vm.newString(JSON.stringify(this.plugin.options));
    try {
      const hooks = (await this.settle(
        this.execute(() =>
          this.vm.unwrapResult(
            this.vm.callMethod(this.guest, 'load', [register, options]),
          ),
        ),
      )) as Array<{ event: string; sites: string[] | null }>;
      this.patterns = hooks.map((hook) => hook.event);
      this.renderSites = hooks.map((hook) => hook.sites);
    } finally {
      register.dispose();
      options.dispose();
      namespace.dispose();
    }
  }
}

// 【補足】全 Realm の保留ジョブが無くなるまで pump() を繰り返す非同期ループを（未起動なら）起動する。
// 1 周ごとに setImmediate で Node のイベントループに制御を返し、ホストからのメッセージ処理を妨げない。
function kick(): void {
  if (pumping || !busy) return;
  pumping = true;
  void (async () => {
    try {
      while (busy && realms.some((realm) => realm.runtime.hasPendingJob())) {
        for (const realm of realms)
          if (realm.runtime.hasPendingJob()) realm.pump();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      pumping = false;
    }
  })();
}

// 【補足】イベントパターンの照合。"*" は全イベント、"tool.*" は前方一致、"!x" は否定。
function patternMatches(pattern: string, event: string): boolean {
  if (pattern.startsWith('!')) return !patternMatches(pattern.slice(1), event);
  return (
    pattern === '*' ||
    pattern === event ||
    (pattern.endsWith('.*') && event.startsWith(pattern.slice(0, -1)))
  );
}

// 【補足】フック呼び出し run() を、呼び出しの持ち時間・中断で打ち切れるように実行する。
// 5ms ごとの監視タイマーと Promise.race で競争させ、時間切れなら ModTimeoutError にする
// （QuickJS の割り込みで止まった 'interrupted' エラーもタイムアウトとして扱う）。
// 失敗時は call.aborted を立て、finally でゲストに abort を通知する。
async function bounded(
  call: ModInvocation,
  run: () => Promise<unknown>,
): Promise<unknown> {
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const expiry = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        if (callAbandoned(call))
          reject(new Error('Mod dispatch cancelled or timed out.'));
        else if (call.budget.expired) reject(new ModTimeoutError());
      }, 5);
    });
    const result = await Promise.race([Promise.resolve().then(run), expiry]);
    assertLive(call);
    assertBudget(call);
    return result;
  } catch (error) {
    call.aborted = true;
    if (
      call.budget.expired ||
      (error instanceof Error &&
        error.name === 'InternalError' &&
        error.message === 'interrupted')
    )
      throw new ModTimeoutError();
    throw error;
  } finally {
    clearInterval(timer);
    call.live = false;
    if (call.aborted) realms[call.plugin].notify('abort', call.id);
    updateActivity();
  }
}

// Accepted from a hook and dropped: `by` is the engine's own, and Qwen Code
// names the plugin on each note itself; a Mod command's text is display-only
// here already.
// フックから受け付けるが捨てるフィールド: `by` はエンジン自身が持つ情報で、Qwen Code は各注記に
// プラグイン名を自分で付ける。Mod コマンドのテキストは、ここでは元から表示専用である（isTextDisplayOnly は不要）。
function withoutDroppedFields(event: ModEvent, value: unknown): unknown {
  if (!record(value)) return value;
  if (event === 'turn.complete' && 'by' in value) {
    const { by: _by, ...rest } = value;
    return rest;
  }
  if (event === 'command.run' && 'isTextDisplayOnly' in value) {
    const { isTextDisplayOnly: _only, ...rest } = value;
    return rest;
  }
  return value;
}

// The engine names the plugin behind an ask it made or reworded; an answer
// passed up as heard keeps the owner it had, and a hook cannot write one.
// `setting` names a host option's own check, which Qwen Code does not report,
// so a hook's is dropped too.
// 'ask'（ユーザーに確認）の判定を出した、または言い換えたプラグインの名前はエンジンが付ける。
// 下位から聞いたまま上へ渡した答えは元の所有者を保ち、フックが plugin を書き込むことはできない。
// `setting` はホストのオプション自身による判定を表すが Qwen Code はそれを報告しないので、フックが書いたものも捨てる。
// 【補足】結果: 'ask' 以外ならそのまま。下位の判定と同じ 'ask'・同じ理由なら下位の plugin を引き継ぎ、
// それ以外（このフックが ask を出した・理由を変えた）はこのフックのプラグイン名を付ける。
// この plugin 名は coreToolScheduler.ts で「Mod <name> が確認を求めた」という表示に使われる。
async function ownCheck(
  value: ModToolCheckResult,
  below: Promise<unknown> | undefined,
  plugin: string,
): Promise<ModToolCheckResult> {
  const { plugin: _written, setting: _setting, ...answer } = value;
  if (answer.decision !== 'ask') return answer;
  const heard = (await below?.catch(() => undefined)) as
    | ModToolCheckResult
    | undefined;
  if (heard?.decision === 'ask' && heard.reason === answer.reason)
    return heard.plugin === undefined
      ? answer
      : { ...answer, plugin: heard.plugin };
  return { ...answer, plugin };
}

// 【補足】ルートあたりの操作回数（ディスパッチ・ホスト操作）を数え、4096 を超えたら失敗させる（暴走防止）。
function chargeDispatch(): void {
  if (++operations > 4096)
    throw new Error('Mod dispatch operation limit exceeded.');
}

// 【補足】イベントを Mod のフックチェーンに流す中核処理（再帰関数）。index 番目の Mod から始め、
// その Mod のフックが next(e) を呼ぶと index + 1 番目へ、全 Mod を通り抜けたら bottom（最下層の既定処理。
// 例: tool.call なら executeHostTool で実ツール実行）に到達する。ミドルウェアパターン（Express などと同じ）。
// 手順:
//   1. 該当パターンのフックが無い Mod、Claude 方言で見せられないツール（view が undefined）は飛ばす。
//   2. ModInvocation（call）を作り、bounded() 付きでゲストの run を呼ぶ。frames のうちこの Mod の分は
//      leftOut としてゲストに渡し、入れ子呼び出しで同じフックが再入しないようにする。
//   3. 戻り値を validateResult() で検証。tool.check は ownCheck() で plugin 名を整え、
//      ui.log / ui.invalidate（notice）は { value } だけにし、他は不要フィールドを除いて返す。
//   4. フックが例外・タイムアウトしたら、持ち時間 1 秒の recovery 呼び出しでゲストの recover（.catch ハンドラ）
//      を試す。回復値があれば同様に検証して返す。
//   5. 回復できなければ debug ログに「hook skipped」を出し（ui.render は同じ理由で 1 回だけ）、
//      このフックが既に next() していればその結果、無ければ自分で next() を呼んで下位の結果を返す
//      （失敗したフックを「無かったこと」にしてチェーンを続ける）。
//   6. finally で呼び出しを閉じ、親を失ったホスト操作を取り消し、ゲストに finish を通知する。
async function dispatch(
  event: ModEvent,
  input: ModInput,
  origin: ModOrigin,
  frames: ModFrame[],
  bottom: (
    e: ModInput,
    frames: ModFrame[],
    parent?: ModInvocation,
  ) => Promise<unknown>,
  index = 0,
  parent?: ModInvocation,
  modelScope = parent?.modelScope,
  charged = false,
): Promise<unknown> {
  assertLive(parent, modelScope);
  if (index === 0 && !charged) chargeDispatch();
  const realm = realms[index];
  if (!realm) return bottom(input, frames, parent);
  let owner = parent;
  const next = (e: ModInput, nested: ModFrame[]) =>
    dispatch(event, e, origin, nested, bottom, index + 1, owner, modelScope);
  if (!realm.patterns.some((pattern) => patternMatches(pattern, event)))
    return next(input, frames);
  const view = modToolInputView(
    event,
    input,
    realm.plugin.toolDialect,
    builtinTool,
  );
  if (!view) return next(input, frames);
  const leftOut = frames
    .filter((frame) => frame.plugin === index)
    .map((frame) => frame.registration);
  const call: ModInvocation = {
    id: ++serial,
    epoch,
    parent,
    modelScope,
    closed: false,
    plugin: index,
    event,
    input: view.input,
    toNativeInput: view.toNativeInput,
    origin,
    frames,
    budget: new ModBudget(MOD_TIMEOUT_MS),
    live: true,
    recovering: false,
    aborted: false,
    next,
  };
  owner = call;
  calls.set(call.id, call);
  let recovery: ModInvocation | undefined;
  try {
    try {
      const value = await bounded(call, () =>
        realm.invoke(call, 'run', {
          event,
          input: call.input,
          origin,
          leftOut,
        }),
      );
      validateResult(event, value, call.input);
      if (event === 'tool.check')
        return await ownCheck(
          value as ModToolCheckResult,
          call.last,
          realm.plugin.name,
        );
      return notice(event) && record(value) && !('deny' in value)
        ? { value: value['value'] }
        : withoutDroppedFields(event, value);
    } catch (error) {
      assertLive(call);
      await call.last?.catch(() => {});
      assertLive(call);
      recovery = {
        ...call,
        last: call.last ? (call.promptFallback ?? call.last) : undefined,
        id: ++serial,
        budget: new ModBudget(1000),
        live: true,
        recovering: true,
        aborted: false,
      };
      calls.set(recovery.id, recovery);
      try {
        const value = await bounded(recovery, () =>
          realm.invoke(recovery!, 'recover', {
            previous: call.id,
            called: call.last !== undefined,
            error: {
              kind: error instanceof ModTimeoutError ? 'timeout' : 'throw',
              message: failure(error).slice(0, 4000),
              budget: 1000,
            },
          }),
        );
        if (value !== undefined) {
          validateResult(event, value, call.input);
          await assertDropBeforeNext(event, value, recovery.last ?? call.last);
          if (event === 'prompt.submit' && (recovery.last ?? call.last))
            return await (recovery.last ?? call.last);
          if (event === 'tool.check')
            return await ownCheck(
              value as ModToolCheckResult,
              recovery.last ?? call.last,
              realm.plugin.name,
            );
          return notice(event) && record(value) && !('deny' in value)
            ? { value: value['value'] }
            : withoutDroppedFields(event, value);
        }
      } catch {
        assertLive(call);
      }
      const why = failure(error);
      if (
        event !== 'ui.render' ||
        !renderSkips.has(realm.plugin.name + '\0' + why)
      ) {
        if (event === 'ui.render')
          renderSkips.add(realm.plugin.name + '\0' + why);
        send({
          type: 'log',
          plugin: realm.plugin.name,
          to: 'debug',
          text: event + ' hook skipped: ' + why.slice(0, 2000),
        });
      }
      return await (recovery.last ??
        call.last ??
        call.promptFallback ??
        next(input, frames));
    }
  } finally {
    call.live = false;
    call.closed = true;
    cancelAbandonedOperations();
    realm.notify('finish', call.id);
    calls.delete(call.id);
    if (recovery) {
      recovery.live = false;
      recovery.closed = true;
      cancelAbandonedOperations();
      realm.notify('finish', recovery.id);
      calls.delete(recovery.id);
    }
  }
}

// A prompt a hook passed on has entered beneath it, so the hook cannot then
// drop it; it fails, and its last next stands. Handing on the drop its next
// resolved to is no drop of its own.
// フックが次へ渡したプロンプトは既にその下へ入っているので、後からそのフックが破棄（drop）することはできない。
// そうした場合は失敗扱いとなり、最後の next の結果が有効になる。ただし、next が返した drop を
// そのまま上へ渡すのは自分自身の破棄ではない（許される）。
async function assertDropBeforeNext(
  event: ModEvent,
  value: unknown,
  last: Promise<unknown> | undefined,
): Promise<void> {
  if (
    event !== 'prompt.submit' ||
    !last ||
    !record(value) ||
    !('drop' in value)
  )
    return;
  const below = await last.catch(() => undefined);
  if (!record(below) || below['drop'] !== value['drop'])
    throw new Error('a drop after its next(e) was answered');
}

// A tree that does not validate is told in Claude Code's words, unprefixed.
// 検証に通らないツリーは、Claude Code の言い回しのまま（"Error:" などの接頭辞なしで）伝える。
const failure = (error: unknown) =>
  error instanceof ModRenderShapeError ? error.message : String(error);

// Void notifications: the caller does not wait, and they outlive its hook.
// 戻り値の無い通知。呼び出し元は待たず、通知はそのフックより長く生き残る。
const notice = (event: string) =>
  event === 'ui.log' || event === 'ui.invalidate';

// 【補足】ゲストからの bridge 呼び出し 1 件を処理する。id は呼び出し元フックの invocation ID、method は API 名。
//   - 'next': 下位チェーンへ進む（入力を検証し、方言変換を戻してから call.next を実行。持ち時間は貸し出し）。
//     recovery 中で既に next 済みなら、その結果を再利用する。
//   - それ以外の `$.xxx` API: ホストの対応状況を確認し、API 呼び出し自体も 1 つのイベントとして dispatch() で
//     全 Mod のフックに流す（例: ある Mod の `$.model.complete` を別の Mod の model.complete フックが書き換えられる）。
//     最下層（bottom）の関数がそれぞれの実処理（コマンド登録、セッション情報、時計、ターン中断、環境変数・設定、
//     テレメトリ、モデル呼び出し、ストア、プロンプト投入、再描画要求、ログ）を行う。
//   - 通知系（ui.log / ui.invalidate）と prompt.submit は呼び出し元フックから切り離して（detached）実行する。
async function hostCall(
  id: number,
  method: string,
  payload: unknown,
  model?: AbortController,
): Promise<unknown> {
  const call = calls.get(id);
  if (!call?.live || callAbandoned(call) || model?.signal.aborted) {
    if (model) return ABORTED_MODEL_CALL;
    throw new Error('Mod continuation is no longer active.');
  }
  if (
    !record(payload) ||
    !Array.isArray(payload['frames']) ||
    payload['frames'].some((i) => !Number.isInteger(i) || i < 0 || i >= 128)
  )
    throw new Error('Invalid Mod call context.');
  const frames = [
    ...call.frames,
    ...payload['frames'].map((registration: number) => ({
      plugin: call.plugin,
      registration,
    })),
  ];
  assertBudget(call);
  const value = payload['value'];
  if (method === 'next') {
    let task: Promise<unknown>;
    if (call.recovering && call.last) {
      task = call.budget.lend(() => call.last!);
    } else {
      validateInput(call.event, value, call.input);
      const nativeInput = call.toNativeInput(value);
      task = call.budget.lend(() => call.next(nativeInput, frames));
      call.last = task;
    }
    void task.catch(() => {});
    updateActivity();
    try {
      return await task;
    } finally {
      updateActivity();
    }
  }
  if (!isModMethod(method)) throw new Error('Mod API not supported: ' + method);
  const plugin = realms[call.plugin].plugin;
  if (model && !runsModels)
    throw new Error('Mod model.complete: this host runs no model calls.');
  const store = MOD_STORE_EVENTS.includes(method);
  if (store && !keepsStore) throw new Error('This host keeps no Mod store.');
  if (MOD_HOST_READ_EVENTS.includes(method) && !readsHost)
    throw new Error('This host gives Mods no environment or settings.');
  // A settings read carries the layers the host read, and answers their
  // merge beneath every hook.
  // 設定の読み取りは、ホストが読んだ各層を入力として運び、すべてのフックの下（最下層）でそれらのマージ結果を答える。
  // 【補足】先にホストから設定を取得してから dispatch するので、フックは層の内容を書き換えて結果を変えられる。
  type SettingsSnapshot = { layers: ModInput[]; merged?: ModInput };
  let source: ReturnType<typeof settingsReadSource>;
  let settings: SettingsSnapshot | undefined;
  if (method === 'settings.read') {
    source = settingsReadSource(value);
    chargeDispatch();
    settings = (await hostRead({ method, source }, call)) as SettingsSnapshot;
  }
  // A submitted prompt raises prompt.submit as a typed one does, through
  // every hook but the caller's. What arrives beneath them last is queued once
  // they have all answered. Its hooks do not run beneath the caller's, so a
  // call the caller does not await still queues after the caller returns.
  // Mod が送信したプロンプトは、人が入力したものと同様に prompt.submit を発生させ、呼び出し元以外の
  // すべてのフックを通る。全フックが答えた後、最後に下まで届いた内容がキューに積まれる。
  // そのフックは呼び出し元のフックの配下では実行されないので、呼び出し元が await しなかった呼び出しでも、
  // 呼び出し元が戻った後にちゃんとキューに積まれる。
  // 【補足】「呼び出し元以外」は frames（呼び出し元のフック登録）による再入防止で実現される。
  const submits = method === 'prompt.submit';
  const input = submits
    ? promptSubmitCall(value, plugin.name)
    : model
      ? modelCompleteCall(value)
      : settings
        ? {
            ...(source !== undefined && { source }),
            // Pin the JSON the guest receives, which omits unset properties.
            // ゲストが受け取る JSON の形（未設定のプロパティは省かれる）に合わせて固定しておく。
            // 【補足】JSON 往復で undefined のプロパティを除去し、フックが「変更した」と誤判定されないようにする【推測】。
            layers: JSON.parse(JSON.stringify(settings.layers)) as ModInput[],
          }
        : value;
  if (!submits) validateInput(method, input, {});
  // No hook hears a prompt the host would not run, or one with no words.
  // ホストが実行しないプロンプトや、中身の無いプロンプトはどのフックにも聞かせない（その場で drop を返す）。
  else if (!submitsPrompts)
    return { drop: 'this host does not run prompts a Mod submits' };
  else if (!String((input as ModInput)['text']).trim())
    return { drop: 'the prompt is empty' };
  else if (overPromptBudget(input as ModInput))
    return { drop: 'the prompt is too long for a Mod payload' };
  const detached = notice(method) || submits;
  let arrived: ModInput | undefined;
  // The original call's deadline applies even while a hook is rewriting it.
  // フックが書き換えている最中でも、元の呼び出しの期限が適用される。
  // 【補足】model.complete の場合、timeoutMs と呼び出し元の signal から modelScope（signal + deadline）を作り、
  // 入れ子の呼び出しにも引き継ぐ（親の期限より延びることはない）。
  let modelScope = call.modelScope;
  let modelTimer: ReturnType<typeof setTimeout> | undefined;
  if (model) {
    const timeout = (input as ModInput)['timeoutMs'];
    const deadline =
      typeof timeout === 'number' ? performance.now() + timeout : Infinity;
    modelScope = {
      signal: modelScope
        ? AbortSignal.any([model.signal, modelScope.signal])
        : model.signal,
      deadline: Math.min(deadline, modelScope?.deadline ?? Infinity),
    };
    if (typeof timeout === 'number')
      modelTimer = setTimeout(() => model.abort(), timeout);
  }
  const invoke = async () => {
    const result = await dispatch(
      method,
      input as ModInput,
      { plugin: plugin.name, tier: 'user' },
      frames,
      async (e, _frames, owner) => {
        assertLive(detached ? undefined : call, modelScope);
        if (call.epoch !== epoch)
          throw new Error('Mod call belongs to an ended dispatch.');
        // 【補足】command.register: session.start 中のみ可能。他プラグインと同名は不可、合計 64 個まで。
        // Claude Code 固有で Qwen Code が使わないフィールド（immediate 等）は捨てて保存する。
        if (method === 'command.register') {
          if (!starting)
            throw new Error('Register Mod commands during session.start.');
          const {
            immediate: _immediate,
            isHidden: _isHidden,
            isWorkspaceFree: _isWorkspaceFree,
            ...spec
          } = e as unknown as ModCommand & {
            immediate?: true;
            isHidden?: true;
            isWorkspaceFree?: true;
          };
          const existing = commands.get(spec.name);
          if (existing && existing.plugin !== plugin.id)
            throw new Error('Mod command already registered: ' + spec.name);
          if (!existing && commands.size >= 64)
            throw new Error('Too many Mod commands.');
          // Another command's name or alias, in any case, refuses an alias,
          // and its alias refuses a name.
          // 他のコマンドの名前や別名（大文字小文字を問わない）と重なる別名は拒否し、
          // 他のコマンドの別名と重なる名前も拒否する。
          const names = new Set<string>();
          const aliases = new Set<string>();
          for (const other of commands.values()) {
            if (other === existing) continue;
            names.add(other.name.toLowerCase());
            for (const alias of other.aliases ?? [])
              aliases.add(alias.toLowerCase());
          }
          const taken = aliases.has(spec.name.toLowerCase())
            ? spec.name
            : spec.aliases?.find(
                (alias) =>
                  names.has(alias.toLowerCase()) ||
                  aliases.has(alias.toLowerCase()),
              );
          if (taken)
            throw new Error('Mod command name already registered: ' + taken);
          commands.set(spec.name, { ...spec, plugin: plugin.id });
          return { value: { command: spec.name } };
        }
        // 【補足】session.version: ホストのバージョンと、このホストで使えるイベント・API メソッドの一覧を返す
        // （ホストが提供しない機能のメソッドは除く）。Mod はこれで機能の有無を判定できる。
        if (method === 'session.version')
          return {
            value: {
              version,
              qwen: {
                claudeCode: CLAUDE_CODE_EVENTS_VERSION,
                events: supported,
                methods: [...MOD_METHODS, ...MOD_READS]
                  .filter((name) => name !== 'prompt.submit' || submitsPrompts)
                  .filter((name) => name !== 'model.complete' || runsModels)
                  .filter(
                    (name) =>
                      keepsStore ||
                      !MOD_STORE_EVENTS.includes(name as ModEvent),
                  )
                  .filter(
                    (name) =>
                      readsHost ||
                      !MOD_HOST_READ_EVENTS.includes(name as ModEvent),
                  )
                  .sort(),
              },
            },
          };
        const fact = SESSION_FACTS[method];
        if (fact) {
          if (!facts) throw new Error('Mod session facts are unavailable.');
          return { value: facts[fact] };
        }
        if (method === 'session.surfaces')
          return { value: surface ? [surface] : [] };
        if (method === 'session.surface') return { value: surface };
        if (method === 'clock.now') return { value: Date.now() };
        if (method === 'clock.sleep') {
          await sleep(call, Number(e['ms']));
          return { value: undefined };
        }
        if (method === 'turn.abort') {
          await abortTurn(String(e['turnId']));
          return { value: undefined };
        }
        if (method === 'env.get')
          return {
            value: await hostRead({ method, name: String(e['name']) }, owner),
          };
        if (settings)
          return {
            value:
              e['source'] === undefined
                ? settings.merged
                : ((e['layers'] as ModInput[])[0]?.['settings'] ?? {}),
          };
        // Rows and marks go nowhere; the debug log shows what was asked.
        // テレメトリの行やマークはどこにも送信しない。何が要求されたかをデバッグログに示すだけ。
        if (method === 'telemetry.log' || method === 'telemetry.mark') {
          if (!debugLogEnabled) return { value: undefined };
          const text = `${method} (not sent): ${JSON.stringify(e).slice(0, 2000)}`;
          const cost = text.length + 1;
          if (logChars + cost <= 100_000) {
            logChars += cost;
            send({ type: 'log', plugin: plugin.name, text, to: 'debug' });
          }
          return { value: undefined };
        }
        if (model && modelScope)
          return { value: await completeModel(e, modelScope, owner) };
        if (store) {
          const key = String(e['key']);
          return {
            value: await storeCall(
              method === 'store.keys'
                ? { method, plugin: plugin.name }
                : method === 'store.set'
                  ? { method, plugin: plugin.name, key, value: e['value'] }
                  : {
                      method: method as 'store.get' | 'store.delete',
                      plugin: plugin.name,
                      key,
                    },
              owner,
            ),
          };
        }
        if (submits) {
          arrived = {
            text: e['text'],
            ...(e['context'] !== undefined && { context: e['context'] }),
            origin: e['origin'],
          };
          return arrived;
        }
        if (method === 'ui.invalidate') {
          send({
            type: 'invalidate',
            plugin: plugin.name,
            event: String(e['event']),
          });
          return { value: undefined };
        }
        // 【補足】ここまでに該当しなければ ui.log（Mod のログ出力）。ルートあたり累計 100,000 文字まで。
        logChars += String(e['text']).length + 1;
        if (logChars > 100_000) throw new Error('Mod log budget exceeded.');
        send({
          type: 'log',
          plugin: plugin.name,
          text: String(e['text']),
          to: e['to'] as 'debug' | 'transcript',
        });
        return { value: undefined };
      },
      0,
      detached ? undefined : call,
      modelScope,
      method === 'settings.read',
    );
    if (modelScope) assertLive(model ? call : undefined, modelScope);
    if (!record(result)) throw new Error('Invalid Mod API result.');
    if (submits) return queueArrived(result, arrived, plugin.name);
    if ('deny' in result) throw new Error(String(result['deny']));
    return result['value'];
  };
  // Void log notifications do not suspend their caller's execution, and a
  // sleep is the caller's own time; nor does a submit, whose hooks are the
  // other Mods' time and may still run after the caller has moved on. Other
  // calls lend the caller's budget.
  // 戻り値の無いログ通知は呼び出し元の実行を止めず、sleep は呼び出し元自身の時間として数える。
  // submit も同様で、そのフックは他の Mod の時間であり、呼び出し元が先へ進んだ後も動き続けうる。
  // それ以外の呼び出しは、呼び出し元の持ち時間を貸し出す（その間、呼び出し元の時計は止まる）。
  try {
    return await (detached || method === 'clock.sleep'
      ? invoke()
      : call.budget.lend(invoke));
  } catch (error) {
    if (model && (modelAbandoned(modelScope) || callAbandoned(call))) {
      model.abort();
      return ABORTED_MODEL_CALL;
    }
    throw error;
  } finally {
    clearTimeout(modelTimer);
  }
}

// 【補足】`$.session.xxx` API 名と ModSessionFacts のフィールドの対応表。`keyof T` は T のキー名のユニオン型。
const SESSION_FACTS: Partial<Record<ModEvent, keyof ModSessionFacts>> = {
  'session.cwd': 'cwd',
  'session.id': 'id',
  'session.model': 'model',
  'session.root': 'root',
  'session.turns': 'turns',
  'session.usage': 'usage',
};

// Work cannot outlive its dispatch yet, so a sleep ends with its hook.
// 処理はまだディスパッチより長く生き残れないので、sleep はそのフックの終了とともに終わる。
// 【補足】setTimeout の上限（2^31-1 ms）に丸め、5ms ごとにフックの生存を確認する。
function sleep(call: ModInvocation, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (error?: Error) => {
      clearTimeout(timer);
      clearInterval(watch);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => settle(), Math.min(ms, 2 ** 31 - 1));
    const watch = setInterval(() => {
      // A hook that timed out is no longer live while its catch recovers.
      // タイムアウトしたフックは、その catch が回復処理をしている間はもう生存（live）していない。
      if (!call.live || callAbandoned(call))
        settle(new Error('Mod sleep ended with its hook.'));
    }, 5);
  });
}

// 【補足】abortTurn / storeCall / hostRead / queuePrompt: いずれも「ID を採番 → 待機表に resolve/reject を登録 →
// ホストへ依頼メッセージを送る → 応答（*-result）で解決 → finally で待機表から削除」という同じ型の非同期 RPC。
function abortTurn(turnId: string): Promise<void> {
  const id = ++serial;
  return new Promise<void>((resolve, reject) => {
    turnAborts.set(id, { resolve, reject });
    send({ type: 'turn-abort', id, turnId });
  }).finally(() => turnAborts.delete(id));
}

// A hook that passed the prompt on more than once queues it once, as it last
// arrived, and the call resolves to that.
// A prompt is held to half a Mod payload, as a typed one is, so what the call
// resolves to, which echoes it, always fits: it is never refused once queued.
// プロンプトを複数回次へ渡したフックがあっても、キューに積むのは 1 回だけで、最後に届いた内容を積む。
// 呼び出しはその内容に解決する。
// プロンプトは人が入力したものと同様に Mod ペイロードの半分までに制限する。そのため、それを
// そのまま含む呼び出しの結果も必ず上限に収まり、一度キューに積んだ後で拒否されることはない。
const overPromptBudget = (prompt: ModInput) =>
  Buffer.byteLength(JSON.stringify(prompt)) > MOD_MAX_BYTES / 2;

// 【補足】`$.prompt.submit` のフックチェーンが終わった後、最下層に届いたプロンプトをホストのキューに積む。
// フックが drop した・次へ渡さなかった・空にした・長くしすぎた場合は積まずに drop を返す。
async function queueArrived(
  result: ModInput,
  arrived: ModInput | undefined,
  plugin: string,
): Promise<ModInput> {
  if (typeof result['drop'] === 'string') return result;
  if (!arrived)
    return { drop: 'a hook answered without passing the prompt on' };
  if (!String(arrived['text']).trim())
    return { drop: 'a hook left the prompt empty' };
  if (overPromptBudget(arrived))
    return { drop: 'a hook made the prompt too long for a Mod payload' };
  const context = arrived['context'] as string[] | undefined;
  const origin = arrived['origin'] as ModInput;
  const refused = await queuePrompt({
    plugin,
    text: String(arrived['text']),
    ...(context !== undefined && { context }),
    ...(origin['asUser'] === true && { asUser: true }),
  });
  return refused === undefined ? arrived : { drop: refused };
}

function storeCall(
  operation: ModStoreOperation,
  parent?: ModInvocation,
): Promise<unknown> {
  assertLive(parent);
  const id = ++serial;
  return new Promise<unknown>((resolve, reject) => {
    storeCalls.set(id, { parent, resolve, reject });
    send({
      type: 'store',
      id,
      operation,
      deadline: parent?.modelScope?.deadline ?? Infinity,
    });
  }).finally(() => storeCalls.delete(id));
}

function hostRead(read: ModHostRead, parent?: ModInvocation): Promise<unknown> {
  assertLive(parent);
  if (hostReads.size >= 32) throw new Error('Too many pending Mod host reads.');
  const id = ++serial;
  return new Promise<unknown>((resolve, reject) => {
    hostReads.set(id, { resolve, reject });
    send({ type: 'read', id, read });
  }).finally(() => hostReads.delete(id));
}

function queuePrompt(prompt: ModQueuedPrompt): Promise<string | undefined> {
  const id = ++serial;
  return new Promise<string | undefined>((resolve, reject) => {
    promptQueues.set(id, { resolve, reject });
    send({ type: 'prompt-queue', id, prompt });
  }).finally(() => promptQueues.delete(id));
}

// 【補足】呼び出し元のフックが既に終わった（中断・終了した）ホスト操作（ツール・モデル・ストア）を
// 待機表から外して reject し、まとめて host-cancel でホストに取り消しを伝える。
// モデル呼び出しは共有フラグ（cancellation）にも書き込み、ホストが未着手なら開始しないようにする。
function cancelAbandonedOperations(): void {
  const cancelled: number[] = [];
  for (const [id, operation] of hostOperations) {
    if (!callAbandoned(operation.parent)) continue;
    hostOperations.delete(id);
    cancelled.push(id);
    operation.reject(new Error('Mod tool continuation is no longer active.'));
  }
  for (const [id, operation] of modelOperations) {
    if (!callAbandoned(operation.parent)) continue;
    Atomics.store(operation.cancellation, 0, 1);
    modelOperations.delete(id);
    cancelled.push(id);
    operation.reject(new Error('Mod model call ended with its dispatch.'));
  }
  for (const [id, operation] of storeCalls) {
    if (!callAbandoned(operation.parent)) continue;
    storeCalls.delete(id);
    cancelled.push(id);
    operation.reject(new Error('Mod store call ended with its dispatch.'));
  }
  if (cancelled.length) send({ type: 'host-cancel', ids: cancelled });
}

// 【補足】中断されたモデル呼び出しの結果（使用量 0）。例外ではなく結果として返す（types.ts の ModModelCompleteResult 参照）。
const ABORTED_MODEL_CALL: ModModelCompleteResult = Object.freeze({
  isAnswered: false,
  reason: 'aborted',
  usage: Object.freeze({
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  }),
}) as ModModelCompleteResult;

// The host runs the call; the caller's signal cuts it, resolving `aborted`.
// 呼び出し自体はホストが実行する。呼び出し元の signal で打ち切ると、`aborted` として解決する。
// 【補足】フックチェーン最下層での model.complete の実処理。ホストに model-complete を送り、model-result を待つ。
// 5ms ごとに cancelAbandonedOperations() で親フックの終了を監視する。ホスト操作は合計 32 件まで同時実行可。
async function completeModel(
  input: ModInput,
  { signal, deadline }: ModModelScope,
  parent?: ModInvocation,
): Promise<unknown> {
  assertLive(parent);
  if (signal.aborted) return ABORTED_MODEL_CALL;
  if (++operations > 4096 || hostOperations.size + modelOperations.size >= 32)
    throw new Error('Mod host operation limit exceeded.');
  const id = ++serial;
  // The host can receive the request after its cancellation has already run.
  // ホストは、取り消し処理が既に走った後でこの要求を受け取ることがある（そのため共有メモリのフラグで伝える）。
  const cancellation = new Int32Array(new SharedArrayBuffer(4));
  // A hook that passed `null` or `false` down sends no system prompt.
  // フックが `null` か `false` を下へ渡した場合は、system プロンプトを送らない。
  const { system, ...request } = input;
  const sent = {
    ...request,
    ...(typeof system === 'string' && { system }),
  } as unknown as ModModelCompleteInput;
  let timer: ReturnType<typeof setInterval> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise((resolve, reject) => {
      modelOperations.set(id, { parent, cancellation, resolve, reject });
      abort = () => {
        if (!modelOperations.delete(id)) return;
        Atomics.store(cancellation, 0, 1);
        send({ type: 'host-cancel', ids: [id] });
        resolve(ABORTED_MODEL_CALL);
      };
      signal.addEventListener('abort', abort, { once: true });
      timer = setInterval(cancelAbandonedOperations, 5);
      send({ type: 'model-complete', id, input: sent, deadline, cancellation });
      updateActivity();
    });
  } finally {
    clearInterval(timer);
    if (abort) signal.removeEventListener('abort', abort);
    modelOperations.delete(id);
    updateActivity();
  }
}

// 【補足】tool.call チェーンの最下層。ホストへ host-call を送り、実ツールの実行結果（host-result）を待つ。
// ホスト側では runtime.ts の executeHost() が処理する。
async function executeHostTool(
  input: ModInput,
  frames: ModFrame[],
  parent?: ModInvocation,
): Promise<unknown> {
  assertLive(parent);
  if (++operations > 4096 || hostOperations.size >= 32)
    throw new Error('Mod host operation limit exceeded.');
  const id = ++serial;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      hostOperations.set(id, { parent, frames, resolve, reject });
      timer = setInterval(cancelAbandonedOperations, 5);
      send({ type: 'host-call', id, input: input as ModToolCallInput });
    });
  } finally {
    clearInterval(timer);
    hostOperations.delete(id);
    updateActivity();
  }
}

// 【補足】ホストからのメッセージ受信ハンドラ。前半は実行中ルートへの応答（native / host-result /
// turn-abort-result / model-result / prompt-queue-result / read-result / store-result / tool-check）を
// 待機表に振り分ける。ルート番号や段階番号が古いものは無視する。
// tool-check はネイティブツール実行中の権限チェックで、Mod の tool.check フックチェーンを
// その host-call を出したフックの文脈（frames・親呼び出し）で dispatch し、判定を check-result で返す。
// 後半は新しいルートディスパッチの開始。処理中（busy）なら拒否し、状態をリセットしてから種類ごとに
// dispatch する。終了後は残った通知の完了を待って結果を送り、finally で未完了の操作をすべて取り消す。
port.on('message', async (request: ModWorkerRequest) => {
  if (
    request.type === 'native' ||
    request.type === 'host-result' ||
    request.type === 'tool-check'
  ) {
    if (!busy || request.root !== rootId) return;
    if (request.phase < phase) return;
    phase = request.phase;
  }
  if (request.type === 'native') {
    if (!hostOperations.has(request.id)) return;
    native = request.id;
    updateActivity();
    return;
  }
  if (request.type === 'host-result') {
    const operation = hostOperations.get(request.id);
    if (!operation) return;
    if (native === request.id) native = undefined;
    updateActivity();
    hostOperations.delete(request.id);
    if (request.error !== undefined) operation.reject(new Error(request.error));
    else operation.resolve(request.result);
    return;
  }
  if (request.type === 'turn-abort-result') {
    if (!busy || request.root !== rootId) return;
    const pending = turnAborts.get(request.id);
    if (request.error !== undefined) pending?.reject(new Error(request.error));
    else pending?.resolve();
    return;
  }
  if (request.type === 'model-result') {
    if (!busy || request.root !== rootId) return;
    const operation = modelOperations.get(request.id);
    if (!operation) return;
    modelOperations.delete(request.id);
    updateActivity();
    if (request.error !== undefined)
      operation.reject(new Error('Mod model.complete: ' + request.error));
    else if (!validModelResult(request.result))
      operation.reject(new Error('Mod model.complete: invalid host result.'));
    else operation.resolve(request.result);
    return;
  }
  if (request.type === 'prompt-queue-result') {
    if (!busy || request.root !== rootId) return;
    promptQueues.get(request.id)?.resolve(request.refused);
    return;
  }
  if (request.type === 'read-result') {
    if (!busy || request.root !== rootId) return;
    const pending = hostReads.get(request.id);
    if (request.error !== undefined) pending?.reject(new Error(request.error));
    else pending?.resolve(request.value);
    return;
  }
  if (request.type === 'store-result') {
    if (!busy || request.root !== rootId) return;
    const pending = storeCalls.get(request.id);
    if (request.error !== undefined) pending?.reject(new Error(request.error));
    else pending?.resolve(request.value);
    return;
  }
  if (request.type === 'tool-check') {
    if (request.id <= lastCheck) return;
    lastCheck = request.id;
    const operation = hostOperations.get(request.operation);
    checks++;
    updateActivity();
    try {
      if (!busy || !operation) throw new Error('Mod tool operation has ended.');
      assertLive(operation.parent);
      const result = (await dispatch(
        'tool.check',
        request.input,
        engineOrigin,
        operation.frames,
        async () => request.verdict,
        0,
        operation.parent,
      )) as ModToolCheckResult;
      assertLive(operation.parent);
      send({ type: 'check-result', id: request.id, result }, request.root);
    } catch (error) {
      send(
        {
          type: 'check-result',
          id: request.id,
          error: String(error).slice(0, 4000),
        },
        request.root,
      );
    } finally {
      if (request.root === rootId) {
        checks--;
        updateActivity();
      }
    }
    return;
  }
  if (busy) {
    send(
      {
        type: 'error',
        message: 'Concurrent Mod dispatch is not supported.',
      },
      request.root,
    );
    return;
  }
  if (request.root <= rootId) return;
  busy = true;
  rootId = request.root;
  phase = reportedPhase = request.phase;
  toolRoot = request.type === 'tool';
  native = reportedNative = undefined;
  activityRevision = 0;
  checks = 0;
  lastCheck = 0;
  builtinTool = request.type === 'tool' ? request.builtinTool : undefined;
  facts = request.facts;
  debugLogEnabled = request.debugLogEnabled ?? true;
  epoch++;
  logChars = 0;
  operations = 0;
  rootBudget = new ModBudget(
    request.type === 'end' ? MOD_END_TIMEOUT_MS : 60_000,
  );
  try {
    let result: unknown;
    // 【補足】load: ホストの対応機能を記録し、supported（実際に実行するイベント）を決める。ホスト依存イベントは
    // 対応する機能が有効なときだけ含める。次に各 Mod を Realm に読み込み、未対応イベントへのフックがあれば
    // unsupportedEvents 設定に従いエラーにするか会話画面へ警告を出す。最後に session.start を配信し、
    // イベントごとのフック有無と登録コマンドを結果として返す（runtime.ts の createGroup() が検証する）。
    if (request.type === 'load') {
      if (realms.length) throw new Error('Mods already loaded.');
      surface = request.surface;
      version = request.version;
      sites = request.sites ?? [];
      submitsPrompts = request.submits === true;
      runsModels = request.models === true;
      keepsStore = request.stores === true;
      readsHost = request.reads === true;
      supported = MOD_EVENTS.filter(
        (event) =>
          !MOD_HOST_EVENTS.includes(event) ||
          (event === 'prompt.submit'
            ? request.prompts === true
            : MOD_TOOL_EVENTS.includes(event)
              ? request.tools === true
              : MOD_STORE_EVENTS.includes(event)
                ? keepsStore
                : MOD_HOST_READ_EVENTS.includes(event)
                  ? readsHost
                  : sites.length > 0),
      );
      for (const plugin of request.plugins) {
        assertLive();
        const realm = new Realm(plugin);
        realms.push(realm);
        try {
          await realm.load();
        } catch (error) {
          throw new Error('Mod ' + plugin.name + ': ' + String(error));
        }
        const skipped = [
          ...new Set(
            realm.patterns.filter(
              (pattern) => !supported.some((e) => patternMatches(pattern, e)),
            ),
          ),
        ].sort();
        if (skipped.length && plugin.unsupportedEvents === 'reject')
          throw new Error(
            'Mod ' +
              plugin.name +
              ': Mod events not supported: ' +
              skipped.join(', '),
          );
        if (skipped.length)
          send({
            type: 'log',
            plugin: plugin.name,
            to: 'transcript',
            text:
              'Hooks for unsupported events will not run: ' +
              skipped.join(', '),
          });
      }
      starting = true;
      await dispatch(
        'session.start',
        // A surface that draws has a person at its prompt.
        // 描画する面があるなら、その入力欄の前には人がいる（対話的）とみなす。
        { cwd: request.cwd, surface, isInteractive: surface !== null },
        engineOrigin,
        [],
        async (e) => ({ cwd: e['cwd'] }),
      );
      const hooked = (event: ModEvent) =>
        !supported.includes(event)
          ? []
          : realms
              .filter((realm) =>
                realm.patterns.some((pattern) =>
                  patternMatches(pattern, event),
                ),
              )
              .map((realm) => realm.plugin.name);
      result = {
        commands: [...commands.values()],
        tools: hooked('tool.call').length + hooked('tool.check').length > 0,
        turnStart: hooked('turn.start').length > 0,
        promptSubmit: hooked('prompt.submit'),
        turnComplete: hooked('turn.complete'),
        // Per site the host draws, the plugins with a hook that may hear it.
        // ホストが描く各サイトについて、それを受け取りうるフックを持つプラグイン。
        render: Object.fromEntries(
          sites.map((site) => [
            site,
            supported.includes('ui.render')
              ? realms
                  .filter((realm) =>
                    realm.patterns.some(
                      (pattern, index) =>
                        patternMatches(pattern, 'ui.render') &&
                        (realm.renderSites[index] === null ||
                          realm.renderSites[index]!.includes(site)),
                    ),
                  )
                  .map((realm) => realm.plugin.name)
              : [],
          ]),
        ),
      };
    } else if (request.type === 'command') {
      if (!commands.has(request.command))
        throw new Error('Unknown Mod command.');
      result = await dispatch(
        'command.run',
        {
          command: request.command,
          args: request.args,
          origin: { kind: surface === 'terminal' ? 'composer' : 'sdk' },
          presentation:
            surface === 'terminal' && request.presentation
              ? request.presentation
              : { isFullscreen: false, columns: 80 },
        },
        engineOrigin,
        [],
        async (e) => {
          throw new Error('No Mod hook answered /' + String(e['command']));
        },
      );
    } else if (request.type === 'tool') {
      result = await dispatch(
        'tool.call',
        request.input,
        engineOrigin,
        [],
        executeHostTool,
      );
    } else if (request.type === 'turn-start') {
      result = await dispatch(
        'turn.start',
        { ...request.input },
        engineOrigin,
        [],
        async (e) => ({ turnId: e['turnId'] }),
      );
    } else if (request.type === 'prompt-submit') {
      // The prompt that enters is the one that arrives beneath the hooks.
      // 実際に入力として入るのは、フックの下まで届いたプロンプトである。
      let arrived: ModInput | undefined;
      const settled = await dispatch(
        'prompt.submit',
        { ...request.input },
        engineOrigin,
        [],
        async (e) => {
          arrived = {
            text: e['text'],
            ...(e['context'] !== undefined && { context: e['context'] }),
          };
          return { ...arrived, origin: e['origin'] };
        },
      );
      result =
        record(settled) && typeof settled['drop'] === 'string'
          ? { drop: settled['drop'], byHook: true }
          : (arrived ?? {
              drop: 'a hook answered without passing the prompt on',
              byHook: false,
            });
    } else if (request.type === 'render') {
      if (!sites.includes(request.input.component))
        throw new Error('This host draws no ' + request.input.component + '.');
      // The engine draws with the props that last reached it.
      // エンジンは、最後に自分まで届いた props で描画する。
      // 【補足】行サイトでは { tree, props } を返し、runtime.ts の render() が props の text 書き換えを採用する。
      let props: unknown = request.input.props;
      const tree = await dispatch(
        'ui.render',
        { ...request.input },
        engineOrigin,
        [],
        async (e) => {
          props = e['props'];
          return ENGINE_NODE;
        },
      );
      result = MOD_ROW_SITES.has(request.input.component)
        ? { tree, props }
        : tree;
    } else if (request.type === 'turn-complete') {
      result = await dispatch(
        'turn.complete',
        { ...request.input },
        engineOrigin,
        [],
        async (e) => ({
          text: e['answer'],
          ...(e['usage'] === undefined ? {} : { usage: e['usage'] }),
        }),
      );
    } else {
      result = await dispatch(
        'session.end',
        {
          sessionId: request.sessionId,
          reason: request.reason,
          resume: { id: request.sessionId },
        },
        engineOrigin,
        [],
        async (e) => ({ sessionId: e['sessionId'] }),
      );
    }
    // 【補足】切り離して実行された通知（ログ、prompt.submit など）がすべて終わるまで待ってから結果を返す。
    while (notifications.size) {
      assertLive();
      await Promise.allSettled([...notifications]);
    }
    assertLive();
    send({ type: 'result', json: JSON.stringify(result) });
  } catch (error) {
    send({ type: 'error', message: String(error).slice(0, 4000) });
  } finally {
    // 【補足】ルート終了時の後始末: 残っているモデル呼び出しに取り消しフラグを立て、生きている呼び出しを
    // 閉じてゲストに abort を通知し、ホスト操作の取り消しを送り、全待機表を reject・クリアして状態を戻す。
    for (const operation of modelOperations.values())
      Atomics.store(operation.cancellation, 0, 1);
    for (const call of calls.values()) {
      call.closed = true;
      call.aborted = true;
      realms[call.plugin].notify('abort', call.id);
    }
    if (hostOperations.size || modelOperations.size)
      send({
        type: 'host-cancel',
        ids: [...hostOperations.keys(), ...modelOperations.keys()],
      });
    for (const operation of [
      ...hostOperations.values(),
      ...modelOperations.values(),
      ...turnAborts.values(),
      ...promptQueues.values(),
      ...storeCalls.values(),
      ...hostReads.values(),
    ]) {
      operation.reject(new Error('Mod root dispatch has ended.'));
    }
    hostOperations.clear();
    modelOperations.clear();
    modelSignals.clear();
    turnAborts.clear();
    promptQueues.clear();
    storeCalls.clear();
    hostReads.clear();
    starting = false;
    builtinTool = undefined;
    rootBudget = undefined;
    native = reportedNative = undefined;
    toolRoot = false;
    busy = false;
  }
});
