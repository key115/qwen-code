/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon-local workspace skills enumeration.
 *
 * `/workspace/skills` is normally answered by the ACP child (which owns the
 * live `SkillManager`). But the child is not always available before the
 * first prompt: session creation is deferred until then, and the startup
 * preheat can time out on a slow cold start — most visibly under
 * `npm run dev`, where the child is transpiled on demand and its
 * `initialize` handshake routinely exceeds the 10s preheat budget, so no
 * channel ever comes up. In that window the child cannot list skills, which
 * drops skill-backed slash commands (e.g. `/review`) from the Web Shell's
 * pre-first-prompt autocomplete even though the skills exist on disk.
 *
 * This provider enumerates skills directly from the filesystem via
 * `SkillManager`, with no child and no MCP initialization, so the daemon can
 * answer `/workspace/skills` instantly whenever the child is unavailable.
 * `SkillManager.listSkills()` only reads a handful of `Config` getters
 * (safe/bare mode, project root, active extensions), so a lightweight config
 * shim is sufficient — no full `Config` construction (and no `initialize()`
 * side effects) required. The live child, when present, stays authoritative:
 * the facade only falls back here after a real child answer and the cached
 * last answer are both unavailable. This daemon-local view includes installed
 * extension Skills using the persistent extension store without binding a
 * runtime Config to the ExtensionManager.
 *
 * 日本語
 * デーモン（qwen serve）内で完結するワークスペースのスキル（skills）列挙。
 *
 * `/workspace/skills` は通常、ライブな `SkillManager` を持つ ACP 子プロセス
 * （ACP child）が応答する。しかし子プロセスは最初のプロンプトより前には
 * 常に使えるとは限らない。セッション生成は最初のプロンプトまで遅延されるうえ、
 * 起動時のプリヒート（preheat）は遅いコールドスタートでタイムアウトしうる。
 * 特に `npm run dev` では子プロセスがオンデマンドでトランスパイルされるため、
 * `initialize` ハンドシェイクが 10 秒のプリヒート予算を日常的に超え、
 * チャネルがいつまでも立ち上がらない。その間は子プロセスがスキルを列挙できず、
 * スキルがディスク上に存在するにもかかわらず、スキル由来のスラッシュコマンド
 * （例: `/review`）が Web Shell の「最初のプロンプト前」の補完候補から消えてしまう。
 *
 * このプロバイダーは子プロセスも MCP 初期化も使わず、`SkillManager` を介して
 * ファイルシステムから直接スキルを列挙する。これにより、子プロセスが使えない
 * ときでもデーモンが `/workspace/skills` に即座に応答できる。
 * `SkillManager.listSkills()` が読むのは `Config` のごく一部のゲッター
 * （safe/bare モード、プロジェクトルート、有効な拡張機能）だけなので、
 * 軽量な設定シム（config shim）で十分であり、完全な `Config` の構築
 * （および `initialize()` の副作用）は不要。ライブな子プロセスが存在する場合は
 * そちらが正（authoritative）であり、ファサードがここへフォールバックするのは
 * 子プロセスの実応答とキャッシュ済みの直近応答の両方が得られないときだけ。
 * このデーモンローカルな一覧には、永続化された拡張機能ストア（extension store）を
 * 使ってインストール済み拡張機能のスキルも含めるが、実行時の Config を
 * ExtensionManager に結び付けることはしない。
 *
 * 【補足】このファイルの役割: `createWorkspaceSkillsStatusProvider()` を公開する。
 * 主な呼び出し元:
 * - packages/cli/src/serve/run-qwen-serve.ts（各ワークスペースランタイム用の
 *   `workspaceSkillsStatusProvider` として生成。workspace-service/index.ts の
 *   ファサードがフォールバックとして使う）
 * - packages/cli/src/serve/server.ts（スキル設定画面用に trusted/untrusted の
 *   2 系統を `autoDiscover: true` で生成し、`snapshot()` も利用する）
 * 結果の各スキルは packages/cli/src/runtime/workspace-skills-mapping.ts の
 * `mapSkillConfigToStatus()` で子プロセス側と同じ形に変換される。
 */

import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { ExtensionStore } from '@qwen-code/qwen-code-core/extension/extension-store.js';
import {
  SkillManager,
  watcherIgnored,
  WATCHER_MAX_DEPTH,
} from '@qwen-code/qwen-code-core/skills/skill-manager.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { isSafeModeEnv } from '@qwen-code/qwen-code-core/utils/safe-mode.js';
import { closeFileWatcher } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import { getExtensionDisplayName } from '@qwen-code/qwen-code-core/extension/i18n.js';
import {
  authoredSkillName,
  qualifySkillName,
} from '@qwen-code/qwen-code-core/skills/types.js';
import type { Config, Extension, SkillLevel } from '@qwen-code/qwen-code-core';
import type { ServeWorkspaceSkillsStatus } from '@qwen-code/acp-bridge/status';
import { STATUS_SCHEMA_VERSION } from '@qwen-code/acp-bridge/status';
import * as fs from 'node:fs/promises';
import { watch, type FSWatcher } from 'chokidar';
import { loadSettings } from '../config/settings.js';
import { resolveLanguage, resolveLanguageSetting } from '../i18n/index.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { mapSkillConfigToStatus } from '../runtime/workspace-skills-mapping.js';
import { resolveSkillSettings } from '../config/skill-settings.js';
import {
  WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS,
  WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS,
} from './workspace-skills-refresh-policy.js';

// 【補足】「呼び出し可能なインターフェース」（call signature）。TypeScript では関数オブジェクトに
// プロパティを足せるため、`provider(cwd)` として呼べ、かつ `provider.invalidate(cwd)` も持つ型を
// 表現できる（Java の関数型インターフェース + 追加メソッドに近い）。
// - 呼び出し: ワークスペース cwd のスキル状態を返す
// - invalidate: その cwd のキャッシュ（SkillManager やファイル監視）を破棄する
// - dispose: 全キャッシュとファイル監視を閉じる（サーバー終了時など）
export interface WorkspaceSkillsStatusProvider {
  (workspaceCwd: string): Promise<ServeWorkspaceSkillsStatus>;
  invalidate?(workspaceCwd: string): void;
  dispose?(): Promise<void>;
}

// 【補足】`snapshot()` の戻り値。有効なスキルの本文（body = SKILL.md の指示部分）まで含む
// カタログで、フィールド名は外部 API 向けに snake_case（model_invocable 等）になっている。
// server.ts の `getSkillsSnapshot` 経由で、ワークスペース修飾付きスキルルートから使われる。
export interface WorkspaceSkillsSnapshot {
  workspaceCwd: string;
  skills: Array<{
    name: string;
    description: string;
    body: string;
    model_invocable?: boolean;
    user_invocable?: boolean;
  }>;
}

export interface WorkspaceSkillsStatusProviderOptions {
  // 【補足】ワークスペースが信頼済み（trusted folder）か。未指定時は true 扱い。
  // false の場合はワークスペース設定を読まず、拡張機能スキルも読み込まない。
  workspaceTrusted?: boolean;
  /** Read inert on-disk Skill manifests without loading workspace settings. （ワークスペース設定を読み込まずに、ディスク上のスキルマニフェストを「不活性な（実行されない）」データとして読む。） */
  includeUntrustedSkills?: boolean;
  /** Enable independent automatic discovery for the configuration catalog. （設定カタログ用に、独立した自動検出（ファイル監視 + バックグラウンド再検証）を有効にする。） */
  autoDiscover?: boolean;
}

// 【補足】settings.json の `skills.disabledLevels` に書かれた値のうち、有効なレベル名だけを
// 通すための許可リスト。`new Set<SkillLevel>([...])` で要素がユニオン型 SkillLevel であることを
// コンパイル時に検査しつつ、外側の型は string 集合として `.has(v)` に任意文字列を渡せるようにしている。
const VALID_SKILL_LEVELS: ReadonlySet<string> = new Set<SkillLevel>([
  'project',
  'user',
  'extension',
  'bundled',
]);

/**
 * The `Config` surface `SkillManager.listSkills()` actually reads. Declaring it
 * as a `Pick` (rather than casting an inline object literal) type-checks the
 * shimmed getters against `Config`'s real signatures, so a signature drift is
 * caught at compile time. Should `SkillManager` grow a dependency on some other
 * `Config` method, that call would be `undefined` at runtime — which
 * `buildWorkspaceSkillsStatus`'s try/catch turns into an empty, non-initialized
 * status (the facade then leaves skills to the live child) rather than a crash.
 *
 * 日本語
 * `SkillManager.listSkills()` が実際に読む `Config` の部分集合。インラインの
 * オブジェクトリテラルをキャストするのではなく `Pick` として宣言することで、
 * シムのゲッターが `Config` の本物のシグネチャに照らして型検査され、
 * シグネチャのずれがコンパイル時に検出される。もし `SkillManager` が
 * `Config` の別メソッドに依存するようになった場合、その呼び出しは実行時に
 * `undefined` になるが、`buildWorkspaceSkillsStatus` の try/catch がそれを
 * クラッシュではなく「空・未初期化（initialized: false）」のステータスに変換する
 * （その場合ファサードはスキル一覧をライブな子プロセスに任せる）。
 *
 * 【補足】`Pick<T, K>` は型 T からキー K のプロパティだけを抜き出すユーティリティ型。
 * Java でいえば大きなインターフェースから必要なメソッドだけを持つ小さなインターフェースを
 * 自動生成するイメージ。
 */
type SkillManagerConfigShim = Pick<
  Config,
  | 'isSafeMode'
  | 'getBareMode'
  | 'getProjectRoot'
  | 'getActiveExtensions'
  | 'getDisabledSkillLevels'
>;

// 【補足】ワークスペース 1 つ分のキャッシュ単位。
// - skillManager: シム Config で生成した SkillManager（listSkills() の結果を内部キャッシュする）
// - extensionManager: 拡張機能ディレクトリが存在するときだけ生成される
// - extensionSkillStates: 拡張機能ごとの「スキル名（小文字）→ 有効/無効」
// - watchDirectories: 自動検出（autoDiscover）時に chokidar で監視するスキルディレクトリ
interface WorkspaceSkillManagers {
  skillManager: SkillManager;
  extensionManager?: ExtensionManager;
  extensionSkillStates: Map<Extension, Map<string, boolean>>;
  watchDirectories: string[];
}

// 【補足】autoDiscover 有効時の、ワークスペースごとの自動検出の状態。
// - safeMode: 状態生成時の safe mode 環境変数の値（変化したら状態ごと作り直す）
// - startedAt: 直近の再検証タスク開始時刻（スロットル判定に使う）
// - sequence / publishedSequence: 再検証の通し番号と、最後に結果を反映した番号。
//   遅れて終わった古いスキャンが新しい結果を上書きしないための世代管理。
// - activeScans: 実行中のスキャン数（最大 2 まで）
// - dirty: ファイル変更を検知したが未反映であることを示すフラグ
// - directories: このワークスペースが購読中の監視ディレクトリ
// - debounce: ファイル変更通知をまとめるためのタイマー（150ms）
// - pending: 実行中スキャンの「枠」を占有していることを示す。タイムアウトで枠だけ解放される
interface SkillsDiscoveryState {
  safeMode: boolean;
  startedAt: number;
  sequence: number;
  publishedSequence: number;
  activeScans: number;
  dirty: boolean;
  directories: Set<string>;
  debounce?: NodeJS.Timeout;
  pending?: { timeout: NodeJS.Timeout };
}

/**
 * 【補足】スキル状態プロバイダーを生成するファクトリ関数。
 * クラスではなくクロージャ（closure）で状態（Map 群や disposed フラグ）を閉じ込め、
 * 関数オブジェクトに invalidate/dispose/snapshot メソッドを生やして返す。
 * 戻り値の型 `A & B` は交差型（intersection type）で、両方のメンバーを併せ持つことを表す。
 *
 * 処理の流れ（呼び出し `provider(cwd)` 時）:
 * 1. dispose 済みなら未初期化ステータスを即返す。
 * 2. autoDiscover 有効なら cwd ごとの検出状態を用意する（safe mode が変わっていたら作り直す）。
 * 3. 同じ cwd の列挙が進行中ならその Promise を共有する（重複実行の抑止）。
 * 4. キャッシュ済みで前回の開始から一定時間経っていればバックグラウンド再検証を起動する。
 * 5. キャッシュ（無ければ新規作成）の SkillManager でスキルを列挙して返す。
 */
export function createWorkspaceSkillsStatusProvider(
  options: WorkspaceSkillsStatusProviderOptions = {},
): WorkspaceSkillsStatusProvider & {
  snapshot(workspaceCwd: string): Promise<WorkspaceSkillsSnapshot>;
} {
  // Warm reads reuse a committed manager while discovery builds its replacement
  // separately. Runtime fallback callers keep explicit invalidation semantics.
  //
  // 日本語
  // ウォームな（2 回目以降の）読み取りは確定済みのマネージャーを再利用し、
  // 自動検出はその置き換えを別途構築する。ランタイムのフォールバック呼び出し元
  // （autoDiscover なし）は従来どおり明示的な invalidate による無効化に従う。
  const managers = new Map<string, WorkspaceSkillManagers>();
  // An enumeration that overlaps an invalidation captured pre-invalidation
  // settings, so it must not install its managers; the next read rebuilds.
  //
  // 日本語
  // invalidate と重なって実行された列挙は、無効化前の設定を取り込んでいるため、
  // そのマネージャーをキャッシュに登録してはならない。次の読み取りで作り直す。
  // 【補足】invalidate のたびに cwd の世代番号（epoch）を 1 増やし、列挙開始時の epoch と
  // 比較して一致したときだけキャッシュ登録を許す（楽観的な世代チェック）。
  const epochs = new Map<string, number>();
  // 【補足】cwd ごとの進行中の列挙 Promise。同時に来た読み取りは同じ Promise を共有する。
  const inFlight = new Map<string, Promise<ServeWorkspaceSkillsStatus>>();
  // 【補足】cwd ごとの自動検出状態（autoDiscover 有効時のみ登録される）。
  const discovery = new Map<string, SkillsDiscoveryState>();
  // 【補足】監視ディレクトリ → chokidar の監視オブジェクトと、それを購読している cwd 集合。
  // 同じディレクトリ（例: ユーザーの ~/.qwen/skills）を複数ワークスペースで共有するための参照カウント。
  const watchers = new Map<
    string,
    { watcher: FSWatcher; workspaces: Set<string> }
  >();
  // 【補足】クローズ処理中の Promise。dispose() で全部の完了を待つために保持する。
  const closing = new Set<Promise<void>>();
  // 【補足】監視の作成に失敗したディレクトリ → 再試行してよい時刻（ミリ秒）。30 秒間は再作成しない。
  const watcherRetryAfter = new Map<string, number>();
  let disposed = false;

  // 【補足】指定ディレクトリの監視を Map から外して非同期にクローズする。
  // 失敗しても標準エラーにログを出すだけで例外は投げない。
  function closeWatcher(directory: string): void {
    const subscription = watchers.get(directory);
    if (!subscription) return;
    watchers.delete(directory);
    const pending = closeFileWatcher(subscription.watcher)
      .catch((error: unknown) => {
        writeStderrLine(
          `qwen serve: Skills watcher close failed: ${String(error)}`,
        );
      })
      .finally(() => closing.delete(pending));
    closing.add(pending);
  }

  // 【補足】ワークスペースが購読していた全監視ディレクトリから抜ける。
  // 購読者が 0 になったディレクトリの監視は閉じる（参照カウント方式）。
  function releaseDirectories(
    workspaceCwd: string,
    state: SkillsDiscoveryState,
  ) {
    for (const directory of state.directories) {
      const subscription = watchers.get(directory);
      subscription?.workspaces.delete(workspaceCwd);
      if (subscription?.workspaces.size === 0) closeWatcher(directory);
    }
    state.directories.clear();
  }

  // 【補足】ファイル変更を検知したときの処理。dirty を立て、150ms のデバウンス（debounce）
  // 後に refresh() を呼ぶ。短時間に多数のファイルイベントが来ても再検証は 1 回にまとめる。
  // `discovery.get(cwd) !== state` は、invalidate 後の古い状態オブジェクトからの呼び出しを無視する判定。
  // `unref()` はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
  function scheduleChange(workspaceCwd: string, state: SkillsDiscoveryState) {
    if (disposed || discovery.get(workspaceCwd) !== state) return;
    state.dirty = true;
    if (state.debounce) clearTimeout(state.debounce);
    state.debounce = setTimeout(() => {
      state.debounce = undefined;
      refresh(workspaceCwd, state);
    }, 150);
    state.debounce.unref();
  }

  // 【補足】キャッシュ済みマネージャーの watchDirectories に合わせて監視購読を同期する。
  // 1. もう不要になったディレクトリからは抜ける（購読者 0 なら監視を閉じる）。
  // 2. 新たに必要なディレクトリは、既存の監視があれば相乗りし、無ければ chokidar で作成する。
  //    直近に失敗したディレクトリは watcherRetryAfter の時刻まで作成をスキップする。
  // 3. 監視イベント（'all' = 追加/変更/削除すべて）が来たら、購読中の全 cwd に scheduleChange する。
  //    'error' のときは 30 秒の再試行待ちを設定して監視を閉じる。
  function subscribe(workspaceCwd: string, state: SkillsDiscoveryState) {
    const cached = managers.get(workspaceCwd);
    if (!cached || disposed || discovery.get(workspaceCwd) !== state) return;
    const directories = new Set(cached.watchDirectories);
    for (const directory of state.directories) {
      if (directories.has(directory)) continue;
      const subscription = watchers.get(directory);
      subscription?.workspaces.delete(workspaceCwd);
      if (subscription?.workspaces.size === 0) closeWatcher(directory);
    }
    state.directories = directories;
    for (const directory of directories) {
      const existing = watchers.get(directory);
      if (existing) {
        existing.workspaces.add(workspaceCwd);
        continue;
      }
      if (Date.now() < (watcherRetryAfter.get(directory) ?? 0)) continue;
      try {
        const workspaces = new Set([workspaceCwd]);
        const watcher = watch(directory, {
          ignoreInitial: true,
          ignored: watcherIgnored,
          depth: WATCHER_MAX_DEPTH,
        });
        watchers.set(directory, { watcher, workspaces });
        watcherRetryAfter.delete(directory);
        watcher.on('all', () => {
          for (const cwd of workspaces) {
            const current = discovery.get(cwd);
            if (current) scheduleChange(cwd, current);
          }
        });
        watcher.on('error', (error: unknown) => {
          if (watchers.get(directory)?.watcher !== watcher) return;
          watcherRetryAfter.set(directory, Date.now() + 30_000);
          writeStderrLine(
            `qwen serve: Skills watcher failed: ${String(error)}`,
          );
          if (watchers.get(directory)?.watcher === watcher)
            closeWatcher(directory);
        });
      } catch (error) {
        watcherRetryAfter.set(directory, Date.now() + 30_000);
        writeStderrLine(`qwen serve: Skills watcher failed: ${String(error)}`);
      }
    }
  }

  // 【補足】バックグラウンド再検証（revalidate）。現在のキャッシュとは別の Map
  // （freshManagers）に新しい SkillManager を作って列挙し、成功したときだけ
  // managers に差し替える（stale-while-revalidate 方式。読み取りは古い結果を即返せる）。
  // 開始しない条件: dispose 済み / 状態が古い / 枠（pending）を占有中 / 実行中スキャンが 2 本以上。
  // pending は WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS（5 秒）で自動解放されるので、
  // 遅いスキャンがあっても次の再検証を始められる（ただし同時実行は最大 2 本）。
  // release() は枠を解放し、その間に変更（dirty）が溜まっていれば再度スケジュールする。
  function refresh(workspaceCwd: string, state: SkillsDiscoveryState): void {
    if (
      disposed ||
      discovery.get(workspaceCwd) !== state ||
      state.pending ||
      state.activeScans >= 2
    )
      return;
    state.activeScans++;
    state.dirty = false;
    state.startedAt = Date.now();
    const sequence = ++state.sequence;
    const freshManagers = new Map<string, WorkspaceSkillManagers>();
    const release = () => {
      clearTimeout(pending.timeout);
      if (state.pending === pending) state.pending = undefined;
      if (!state.pending && state.dirty && state.activeScans < 2)
        scheduleChange(workspaceCwd, state);
    };
    const pending = {
      timeout: setTimeout(release, WORKSPACE_SKILLS_REVALIDATE_TIMEOUT_MS),
    };
    pending.timeout.unref();
    state.pending = pending;
    // 【補足】`void` は Promise を意図的に待たない（fire-and-forget）ことを示す。
    // 結果の処理は then/catch/finally で行う。
    void buildWorkspaceSkillsStatus(
      workspaceCwd,
      freshManagers,
      options.workspaceTrusted ?? true,
      options.includeUntrustedSkills ?? false,
    )
      .then((status) => {
        // 【補足】列挙が不完全（未初期化・エラーあり・読み取りエラーあり）なら反映しない。
        // 一時的な読み取り失敗で、正しいキャッシュを欠けた一覧で上書きするのを防ぐ。
        const candidate = freshManagers.get(workspaceCwd);
        if (
          !status.initialized ||
          status.errors?.length ||
          !candidate ||
          candidate.skillManager.hasDiscoveryReadErrors()
        )
          return;
        // A timeout releases the slot, not publication rights. A valid slow
        // scan can still publish, but cannot overwrite a newer successful one.
        //
        // 日本語
        // タイムアウトが解放するのは実行枠であって、結果を公開する権利ではない。
        // 正常な遅いスキャンも結果を公開できるが、より新しい成功済みスキャンの結果を
        // 上書きすることはできない（sequence <= publishedSequence なら破棄）。
        if (
          disposed ||
          discovery.get(workspaceCwd) !== state ||
          state.safeMode !== isSafeModeEnv() ||
          sequence <= state.publishedSequence
        )
          return;
        state.publishedSequence = sequence;
        managers.set(workspaceCwd, candidate);
        subscribe(workspaceCwd, state);
      })
      .catch((error: unknown) => {
        writeStderrLine(
          `qwen serve: Skills revalidation failed: ${String(error)}`,
        );
      })
      .finally(() => {
        state.activeScans--;
        release();
      });
  }

  // 【補足】プロバイダー本体（呼び出し可能オブジェクト）。末尾の `as ...` で
  // メソッド付きの型として扱い、直後に invalidate/dispose/snapshot を代入している。
  const provider = ((workspaceCwd: string) => {
    if (disposed) {
      return Promise.resolve({
        v: STATUS_SCHEMA_VERSION,
        workspaceCwd,
        initialized: false,
        skills: [],
      } satisfies ServeWorkspaceSkillsStatus);
    }
    // 【補足】safe mode の環境変数が状態作成時から変わっていたら、キャッシュ一式を捨てて作り直す。
    let state = discovery.get(workspaceCwd);
    if (state && state.safeMode !== isSafeModeEnv()) {
      provider.invalidate?.(workspaceCwd);
      state = undefined;
    }
    if (options.autoDiscover && !state) {
      state = {
        safeMode: isSafeModeEnv(),
        startedAt: Date.now(),
        sequence: 0,
        publishedSequence: 0,
        activeScans: 0,
        dirty: false,
        directories: new Set(),
      };
      discovery.set(workspaceCwd, state);
    }
    const pending = inFlight.get(workspaceCwd);
    if (pending) return pending;
    // 【補足】current() は「この読み取りの開始後に invalidate/dispose されていないか」を判定する。
    // buildWorkspaceSkillsStatus に canInstall として渡し、古い世代の結果をキャッシュに入れないようにする。
    const epoch = epochs.get(workspaceCwd) ?? 0;
    const current = () =>
      !disposed && (epochs.get(workspaceCwd) ?? 0) === epoch;
    // 【補足】キャッシュがある場合は即座にそれで応答しつつ、前回の再検証開始から
    // WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS 以上経っていればバックグラウンド再検証を起動する。
    // elapsed < 0 はシステム時計が巻き戻った場合の保険。
    if (state && managers.has(workspaceCwd)) {
      const elapsed = Date.now() - state.startedAt;
      if (elapsed < 0 || elapsed >= WORKSPACE_SKILLS_REVALIDATE_INTERVAL_MS) {
        refresh(workspaceCwd, state);
      }
    }
    const promise = buildWorkspaceSkillsStatus(
      workspaceCwd,
      managers,
      options.workspaceTrusted ?? true,
      options.includeUntrustedSkills ?? false,
      current,
    )
      .then((status) => {
        if (state && current()) subscribe(workspaceCwd, state);
        return status;
      })
      .finally(() => {
        if (inFlight.get(workspaceCwd) === promise) {
          inFlight.delete(workspaceCwd);
        }
      });
    inFlight.set(workspaceCwd, promise);
    return promise;
  }) as WorkspaceSkillsStatusProvider & {
    snapshot(workspaceCwd: string): Promise<WorkspaceSkillsSnapshot>;
  };
  // 【補足】cwd のキャッシュを破棄する。スキルのインストール/削除や設定変更の後に呼ばれる
  // （例: packages/cli/src/serve/server.ts の invalidateSkillsConfigStatus）。
  // 世代番号を進め、マネージャー・進行中 Promise・自動検出状態・ファイル監視購読をすべて外す。
  provider.invalidate = (workspaceCwd) => {
    epochs.set(workspaceCwd, (epochs.get(workspaceCwd) ?? 0) + 1);
    managers.delete(workspaceCwd);
    // An enumeration that started before this invalidation must not answer a
    // read issued after it; the caller needs its own observation.
    // この無効化より前に始まった列挙が、無効化後に発行された読み取りに応答してはならない。
    // 呼び出し元は自分自身の観測（新しい列挙結果）を必要としている。
    inFlight.delete(workspaceCwd);
    const state = discovery.get(workspaceCwd);
    discovery.delete(workspaceCwd);
    if (state) {
      clearTimeout(state.debounce);
      clearTimeout(state.pending?.timeout);
      releaseDirectories(workspaceCwd, state);
    }
  };
  // 【補足】全 cwd を invalidate し、非同期の監視クローズがすべて終わるまで待つ。
  provider.dispose = async () => {
    disposed = true;
    for (const cwd of new Set([
      ...managers.keys(),
      ...inFlight.keys(),
      ...discovery.keys(),
    ])) {
      provider.invalidate?.(cwd);
    }
    await Promise.all(closing);
    watcherRetryAfter.clear();
  };
  // 【補足】有効なスキルの本文込みカタログを返す（キャッシュを使わず毎回新規に列挙する）。
  // 信頼済みワークスペースでのみ許可し、発見エラーや本文欠落があれば部分的な結果を返さず例外にする。
  // サイズ上限: スキル数 256 件、本文 1 件 512KiB、JSON 全体 2MiB。
  // 呼び出し元: packages/cli/src/serve/server.ts の getSkillsSnapshot（trusted 側プロバイダー）。
  provider.snapshot = async (workspaceCwd) => {
    if (options.workspaceTrusted === false)
      throw new Error('Skills snapshots require a trusted Workspace.');
    const freshManagers = new Map<string, WorkspaceSkillManagers>();
    const status = await buildWorkspaceSkillsStatus(
      workspaceCwd,
      freshManagers,
      true,
      false,
    );
    const manager = freshManagers.get(workspaceCwd)?.skillManager;
    if (
      !status.initialized ||
      status.errors?.length ||
      !manager ||
      manager.hasDiscoveryErrors()
    )
      throw new Error('The enabled Skills could not be completely discovered.');
    const configured = new Map(
      manager.getCachedSkills()!.map((skill) => [skill.name, skill]),
    );
    const skills = status.skills
      .filter((skill) => skill.status === 'ok')
      .map((entry) => {
        const skill = configured.get(entry.name);
        if (!skill)
          throw new Error('An enabled Skill is missing its instructions.');
        // 【補足】`...(cond ? {} : { key: value })` は条件付きでプロパティを追加するスプレッド構文の定石。
        // 既定値（モデル呼び出し可・ユーザー呼び出し可）のときはキー自体を省略して出力を小さくする。
        return {
          name: entry.name,
          description: entry.description,
          body: skill.body,
          ...(entry.modelInvocable ? {} : { model_invocable: false }),
          ...(entry.userInvocable === false ? { user_invocable: false } : {}),
        };
      });
    if (
      skills.length > 256 ||
      skills.some(
        (skill) => Buffer.byteLength(skill.body, 'utf8') > 512 * 1024,
      ) ||
      Buffer.byteLength(JSON.stringify(skills), 'utf8') > 2 * 1024 * 1024
    )
      throw new Error(
        'Enabled Skills exceed the 256-item, 512-KiB/body or 2-MiB catalog limit.',
      );
    return { workspaceCwd, skills };
  };
  return provider;
}

/**
 * 【補足】1 ワークスペース分のスキル状態を組み立てる中核処理。
 * @param managers キャッシュ用 Map。cwd のエントリが無ければ SkillManager 等を新規作成して登録する
 *   （refresh/snapshot は使い捨ての Map を渡し、本キャッシュを汚さない）。
 * @param canInstall 新規作成したマネージャーを managers に登録してよいかの判定（世代チェック）。
 * 手順:
 * 1. 設定（settings）を読む。未信頼ならワークスペース設定はスキップ。表示言語（locale）も決める。
 * 2. キャッシュが無ければ: 無効化レベル・safe mode を決め、信頼済みなら拡張機能ストアから
 *    拡張機能と各スキルの有効/無効（拡張機能の既定値 → ワークスペース単位の上書き）を読み、
 *    シム Config で SkillManager を作る。監視対象の project/user スキルディレクトリも集める。
 * 3. listSkills() で列挙し、mapSkillConfigToStatus() で外部向けステータスに変換する。
 * 4. 非アクティブな拡張機能のスキルも「disabled」として一覧に加える（UI で再有効化できるように）。
 * 5. 名前順にソートして返す。途中の例外はすべて initialized: false + errors に変換する。
 */
async function buildWorkspaceSkillsStatus(
  workspaceCwd: string,
  managers: Map<string, WorkspaceSkillManagers>,
  workspaceTrusted: boolean,
  includeUntrustedSkills: boolean,
  canInstall?: () => boolean,
): Promise<ServeWorkspaceSkillsStatus> {
  try {
    // 【補足】副作用を避けるオプション: 設定破損時の環境変数を消費しない、.env を読み込まない、
    // 未信頼ならワークスペースの settings.json を読まない。
    const settings = loadSettings(workspaceCwd, {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !workspaceTrusted,
      workspaceTrusted,
    });
    const rawLanguage = settings.merged.general?.language;
    const locale = resolveLanguage(
      resolveLanguageSetting(
        typeof rawLanguage === 'string' ? rawLanguage : undefined,
      ),
    );
    let cached = managers.get(workspaceCwd);
    if (!cached) {
      // Mirror the CLI guard in loadCliConfig: safe mode nullifies
      // disabledSkillLevels so the child session loads all bundled skills.
      // loadCliConfig の CLI 側ガードと同じ挙動にする: safe mode では
      // disabledSkillLevels を無効化し、子セッションがバンドル済みスキルをすべて読み込むようにする。
      // 【補足】未信頼ワークスペースでもワークスペース設定由来の値は使わない。
      const rawLevels =
        !workspaceTrusted || isSafeModeEnv()
          ? undefined
          : settings.merged.skills?.disabledLevels;
      const disabledLevels = new Set<SkillLevel>(
        Array.isArray(rawLevels)
          ? rawLevels.filter(
              (v): v is SkillLevel =>
                typeof v === 'string' && VALID_SKILL_LEVELS.has(v),
            )
          : [],
      );
      // 【補足】SkillManager に渡す「safe mode」。未信頼かつ includeUntrustedSkills でない場合も
      // safe mode と同様に扱い、バンドル済みスキルだけを列挙させる。
      const safeMode =
        (!workspaceTrusted && !includeUntrustedSkills) || isSafeModeEnv();
      let extensionManager: ExtensionManager | undefined;
      const extensionSkillStates = new Map<Extension, Map<string, boolean>>();
      if (workspaceTrusted && !safeMode) {
        // 【補足】拡張機能ディレクトリが無い（ENOENT）なら拡張機能なしとして続行。
        // それ以外のエラー（権限不足など）は外側の catch でエラーステータスになる。
        // lstat の後の readdir は、読み取り可能かを事前に確かめる意図【推測】。
        const directory = Storage.getUserExtensionsDir();
        const entry = await fs
          .lstat(directory)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          });
        if (entry) {
          await fs.readdir(directory);
          const extensionStore = new ExtensionStore();
          extensionManager = new ExtensionManager({
            extensionStore,
            workspaceDir: workspaceCwd,
            isWorkspaceTrusted: workspaceTrusted,
            locale,
          });
          // 【補足】拡張機能ごとに各スキルの有効/無効を決める。優先順位は
          // ワークスペース単位の上書き（ストアの snapshot）> 拡張機能設定の skillStates 既定値 > true。
          // `Object.hasOwn` はプロトタイプ由来でない自前のキーかを判定する（"toString" 等の誤検出防止）。
          const snapshot = await extensionManager.refreshCacheWithSnapshot();
          for (const extension of extensionManager.getLoadedExtensions()) {
            const states = new Map<string, boolean>();
            for (const skill of extension.skills ?? []) {
              const name = skill.name.trim().toLowerCase();
              const defaults = extension.config.skillStates;
              const defaultEnabled =
                defaults && Object.hasOwn(defaults, name)
                  ? defaults[name]!
                  : true;
              states.set(
                name,
                extensionStore.getSkillWorkspaceOverride(
                  snapshot,
                  extension.id,
                  workspaceCwd,
                  name,
                ) ?? defaultEnabled,
              );
            }
            extensionSkillStates.set(extension, states);
          }
        }
      }
      const shim: SkillManagerConfigShim = {
        // Honor the safe-mode env the same way `Config` does when no explicit
        // flag is passed, so an operator running in safe mode gets the same
        // bundled-only listing the child would produce.
        // 明示フラグが無いときの `Config` と同じく safe mode の環境変数を尊重する。これにより
        // safe mode で動かしているオペレーターは、子プロセスが出すのと同じ
        // 「バンドル済みのみ」の一覧を得られる。
        isSafeMode: () => safeMode,
        // Bare mode is the interactive `--bare` CLI flag; the daemon never runs
        // bare, so it is always off here.
        // bare モードは対話 CLI の `--bare` フラグであり、デーモンは bare で動作しないので
        // ここでは常にオフ。
        getBareMode: () => false,
        getProjectRoot: () => workspaceCwd,
        getActiveExtensions: () =>
          extensionManager?.getLoadedExtensions().filter((e) => e.isActive) ??
          [],
        getDisabledSkillLevels: () => disabledLevels,
      };
      // 【補足】シムは Config の一部しか持たないため `as Config` で型を合わせて渡す。
      const skillManager = new SkillManager(shim as Config);
      // 【補足】project/user レベルのスキルディレクトリのうち実在するものを監視対象に集める
      // （ファイル監視は信頼済みワークスペースのみ）。存在しないディレクトリは無視する。
      const watchDirectories: string[] = [];
      if (!safeMode) {
        for (const level of ['project', 'user'] as const) {
          if (disabledLevels.has(level)) continue;
          for (const directory of skillManager.getSkillsBaseDirs(level)) {
            try {
              await fs.readdir(directory);
              if (workspaceTrusted) watchDirectories.push(directory);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
              }
            }
          }
        }
      }
      cached = {
        skillManager,
        extensionManager,
        extensionSkillStates,
        watchDirectories,
      };
      if (!canInstall || canInstall()) managers.set(workspaceCwd, cached);
    }
    // 【補足】settings から個別スキルの無効化指定（disablements）と明示的に有効化された名前を取り出す。
    const { disablements, enabledNames } = resolveSkillSettings(settings);
    const { skillManager, extensionManager, extensionSkillStates } = cached;
    const extensions = extensionManager?.getLoadedExtensions() ?? [];
    const skills = await skillManager.listSkills();
    const statuses = skills.map((skill) => {
      const extension =
        skill.level === 'extension'
          ? extensions.find((e) => e.name === skill.extensionName)
          : undefined;
      const enabled = extension
        ? extensionSkillStates
            .get(extension)
            ?.get(authoredSkillName(skill).trim().toLowerCase())
        : undefined;
      // Preserve missing display names; the helper otherwise falls back to the name.
      // 表示名が未設定ならそのまま（未設定）にしておく。ヘルパーは表示名が無いと名前で代用してしまうため。
      const localizedSkill =
        extension?.displayName !== undefined
          ? {
              ...skill,
              extensionDisplayName: getExtensionDisplayName(extension, locale),
            }
          : skill;
      return mapSkillConfigToStatus(localizedSkill, disablements, {
        enabled:
          enabledNames.has(skill.name.trim().toLowerCase()) ||
          enabled !== false,
      });
    });
    // 【補足】非アクティブな拡張機能のスキルは listSkills() に出てこないので、ここで
    // 「拡張機能名:スキル名」形式（qualifySkillName）の disabled エントリとして追加する。
    for (const extension of extensions) {
      if (extension.isActive) continue;
      const seenNames = new Set<string>();
      for (const skill of extension.skills ?? []) {
        if (seenNames.has(skill.name)) continue;
        seenNames.add(skill.name);
        statuses.push(
          mapSkillConfigToStatus(
            {
              ...skill,
              name: qualifySkillName(extension.name, skill.name),
              authoredName: skill.name,
              level: 'extension',
              extensionName: extension.name,
              extensionDisplayName:
                extension.displayName === undefined
                  ? undefined
                  : getExtensionDisplayName(extension, locale),
            },
            disablements,
            { disabled: true },
          ),
        );
      }
    }
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: true,
      skills: statuses.sort((a, b) => a.name.localeCompare(b.name)),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderrLine(
      `qwen serve: daemon-local skills enumeration failed for ${workspaceCwd}: ${message}`,
    );
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: false,
      skills: [],
      errors: [
        {
          kind: 'skills',
          status: 'error',
          error: message,
        },
      ],
    };
  }
}
