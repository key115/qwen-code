// 【補足】このファイルの役割: チャネルの「マルチセッション（multiSession）」機能で使う、名前付きセッション
// （ユーザーからは "タスク" と呼ばれる）のレジストリを管理する。1 人の所有者（チャネル × チャット × 送信者）が
// 最大 8 個のオープンなタスクを持ち、そのうち 1 つが「アクティブ」で、通常のメッセージはアクティブなタスクの
// エージェントセッションに送られる。タスクごとに作業場所を共有（shared）にするか、専用の Git worktree
// （worktree）にするかを選べる。
// 状態は JSON ファイル（ChannelBase が stateDir/named-sessions.json を指定）に永続化され、デーモン再起動後も復元される。
// 主な呼び出し元: packages/channels/base/src/ChannelBase.ts
//   - コンストラクタで config.multiSession が有効（かつデーモン管理モード）のときに new NamedSessionManager(...)
//   - `/session new|use|close|current ...`（handleNamedSessionCommand）と `/sessions [all]`（handleNamedSessionsCommand）
//   - 通常メッセージの配送時に resolve() / resolveAfterPreparation() / resumeReserved() でセッション ID を決める
// 実際のセッション作成・読み込み・切り離しは SessionRouter（*ManagedSession 系メソッド）に委譲する。
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import process from 'node:process';
import { canonicalizeWorkspacePath } from './paths.js';
import type { SessionTarget } from './types.js';
import type { SessionRouter } from './SessionRouter.js';

// 【補足】REGISTRY_VERSION: 永続化 JSON の形式バージョン。MAX_OPEN_TASKS: 所有者あたりのオープンなタスク数の上限。
// TASK_NAME_PATTERN: タスク名は英数字で始まる 1〜32 文字の英数字・`_`・`-`（大文字小文字は区別しない、normalizeName 参照）。
const REGISTRY_VERSION = 1;
const MAX_OPEN_TASKS = 8;
const TASK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

// 【補足】タスクの所有者を特定する入力（ChannelBase が Envelope から作る）。所有者のキーは channelName + chatId + senderId で、
// threadId / isGroup はセッション作成時の宛先（SessionTarget）に引き継ぐためだけに使う。
export interface NamedSessionOwnerInput {
  senderId: string;
  chatId: string;
  threadId?: string;
  isGroup?: boolean;
}

// 【補足】ユーザーに見せるタスク情報（View）と、セッション ID も含む選択結果（Selection）、
// セッション ID からの逆引き結果（TaskReference）。
export interface NamedSessionView {
  name: string;
  status: 'open' | 'closed';
  isolation: NamedSessionIsolation;
  active: boolean;
}

export interface NamedSessionSelection extends NamedSessionView {
  sessionId: string;
}

export interface NamedSessionTaskReference {
  taskName: string;
  status: 'open' | 'closed';
  target: SessionTarget;
}

// 【補足】コンストラクタの引数。isBusy は「そのセッションでプロンプト実行中/権限待ちか」を ChannelBase に問い合わせる関数、
// onSessionRetiring はセッションを手放す直前に ChannelBase 側の付随状態を片付けさせるコールバック、
// now はテストで時刻を差し替えるための関数（省略時は Date.now）。
export interface NamedSessionManagerOptions {
  channelName: string;
  cwd: string;
  filePath: string;
  router: SessionRouter;
  isBusy(sessionId: string): boolean;
  onSessionRetiring?(sessionId: string): void;
  now?: () => number;
}

// 【補足】タスクの隔離方式。shared = チャネルの作業ディレクトリ（cwd）をそのまま使う、
// worktree = タスク専用の Git worktree を作ってそこで作業する（他のタスクとファイル変更が衝突しない）。
export type NamedSessionIsolation = 'shared' | 'worktree';

// 【補足】ここから永続化 JSON の構造。StoredRegistry（ファイル全体）→ owners（所有者ごと）→ tasks（タスクごと）。
// タイムスタンプはミリ秒の整数で、nextTimestamp() により所有者内で単調増加するよう調整される。
interface StoredTask {
  name: string;
  sessionId: string;
  cwd: string;
  isolation: NamedSessionIsolation;
  status: 'open' | 'closed';
  target: SessionTarget;
  createdAt: number;
  updatedAt: number;
  lastSelectedAt: number;
}

interface StoredOwner {
  channelName: string;
  chatId: string;
  senderId: string;
  activeTaskName: string | null;
  tasks: StoredTask[];
}

interface StoredRegistry {
  version: 1;
  workspaceCwd: string;
  owners: StoredOwner[];
}

/**
 * A named-session failure that carries the task it happened to. The recovery
 * advice the channel derives from it depends on which task broke, and that is
 * not recoverable from the message text.
 *
 * 日本語
 * 失敗が起きたタスクを保持する、名前付きセッションの失敗。チャネルがここから導く復旧の案内は、
 * どのタスクが壊れたかに依存し、それはメッセージ本文からは復元できない。
 * 【補足】taskName を持たせることで、ChannelBase.sendNamedSessionError() などがタスク名に応じた案内を出せる。
 * Error の第 2 引数 `{ cause }` は ES2022 の「原因となった例外」の連鎖（Java の Throwable の cause に相当）。
 */
export class NamedSessionTaskError extends Error {
  readonly taskName: string;

  constructor(
    message: string,
    taskName: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.taskName = taskName;
  }
}

// 【補足】名前付きセッション管理の本体。状態は以下:
//   - registry: 永続化 JSON と同じ内容のメモリ上のコピー（commitOwner() でファイルとセットで更新する）
//   - taskBySessionId: セッション ID → タスクの逆引きインデックス（presentation() で高速に引くため）
//   - ownerOperations: 所有者ごとの直列化用 Promise チェーン（withOwnerLock() 参照）
//   - supersededSessionIds: 置き換えられた古いセッション ID → 新しいセッション ID
// 状態を変更する公開メソッドはすべて withOwnerLock() の中で実行されるため、同じ所有者への操作は
// 非同期でも 1 つずつ順番に処理される（Java の synchronized ブロックに相当するものを Promise で実現）。
export class NamedSessionManager {
  private readonly channelName: string;
  private readonly cwd: string;
  private readonly canonicalCwd: string;
  private readonly filePath: string;
  private readonly router: SessionRouter;
  private readonly isBusy: (sessionId: string) => boolean;
  private readonly onSessionRetiring?: (sessionId: string) => void;
  private readonly now: () => number;
  private registry: StoredRegistry;
  private taskBySessionId: Map<string, NamedSessionTaskReference>;
  private readonly ownerOperations = new Map<string, Promise<void>>();
  /**
   * Superseded session id → the replacement its task moved onto. A queued turn
   * stays bound to the id it reserved, so the reservation lookup has to follow
   * the task or every turn after the first one is stranded on the old id.
   *
   * 日本語
   * 置き換えられた（superseded）セッション ID → そのタスクの移行先となった代替セッション。キューに入った
   * ターンは予約したときの ID に結び付いたままなので、予約の参照はタスクの移動を追いかけなければならない。
   * そうしないと最初のターン以降のすべてのターンが古い ID に取り残されてしまう。
   */
  private readonly supersededSessionIds = new Map<string, string>();

  constructor(options: NamedSessionManagerOptions) {
    this.channelName = options.channelName;
    this.cwd = options.cwd;
    this.canonicalCwd = canonicalizeWorkspacePath(options.cwd);
    this.filePath = options.filePath;
    this.router = options.router;
    this.isBusy = options.isBusy;
    this.onSessionRetiring = options.onSessionRetiring;
    this.now = options.now ?? Date.now;
    // 【補足】コンストラクタで同期的にレジストリファイルを読み込む（壊れていれば例外でチャネル起動が失敗する）。
    this.registry = this.readRegistry();
    this.taskBySessionId = this.buildTaskIndex(this.registry);
  }

  // 【補足】セッション ID からタスク情報を同期的に引く（出力にタスク名を表示するときなどに使う）。
  // 内部状態を外部から書き換えられないよう、複製を返す。
  presentation(sessionId: string): NamedSessionTaskReference | undefined {
    const reference = this.taskBySessionId.get(sessionId);
    return reference ? this.cloneTaskReference(reference) : undefined;
  }

  // 【補足】presentation() で見つからない場合に、マルチセッション導入前から存在するルート（レガシーな単一セッション）を
  // 'default' タスクとしてレジストリに取り込んでから返す。条件:
  //   - ルーター上でそのセッションがこのチャネル・その送信者/チャットの現行セッションであること
  //   - 所有者がまだレジストリに居ないこと（既に居るなら取り込まない）
  //   - セッションの cwd が現在のチャネル cwd と同じであること
  // ロック取得の前後で 2 回確認しているのは、ロック待ちの間に他の操作で状態が変わりうるため（二重チェック）。
  async resolvePresentation(
    sessionId: string,
  ): Promise<NamedSessionTaskReference | undefined> {
    const existing = this.presentation(sessionId);
    if (existing) return existing;

    const target = this.router.getTarget(sessionId);
    if (
      target?.channelName !== this.channelName ||
      this.router.getSession(
        this.channelName,
        target.senderId,
        target.chatId,
      ) !== sessionId
    ) {
      return undefined;
    }

    return this.withOwnerLock(target, async () => {
      const concurrent = this.presentation(sessionId);
      if (concurrent) return concurrent;
      if (this.getOwner(target)) return undefined;

      const routedTarget = this.router.getTarget(sessionId);
      if (
        routedTarget?.channelName !== this.channelName ||
        routedTarget.chatId !== target.chatId ||
        routedTarget.senderId !== target.senderId ||
        this.router.getSession(
          this.channelName,
          target.senderId,
          target.chatId,
        ) !== sessionId
      ) {
        return undefined;
      }
      const routedCwd = this.router.getSessionCwd(sessionId);
      if (routedCwd !== undefined && !this.isCurrentCwd(routedCwd)) {
        return undefined;
      }

      const timestamp = this.nextTimestamp();
      const task: StoredTask = {
        name: 'default',
        sessionId,
        cwd: routedCwd ?? this.cwd,
        isolation: 'shared',
        status: 'open',
        target: routedTarget,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastSelectedAt: timestamp,
      };
      this.commitOwner(this.createOwner(routedTarget, task.name, [task]));
      return this.presentation(sessionId);
    });
  }

  // 【補足】通常メッセージの配送先となる、アクティブなタスクのセッション ID を返す（必要なら 'default' タスクを作る）。
  // reserve はセッションを予約する関数で、戻り値は予約解除関数。ChannelBase 側ではキュー投入済みターンの
  // 参照カウント（reserveQueuedTurn）を増やし、isBusy() が true になるため、ディスパッチ前に close されなくなる。
  resolve(
    input: NamedSessionOwnerInput,
    reserve?: (sessionId: string) => () => void,
  ): Promise<string | undefined> {
    return this.withOwnerLock(input, () => this.resolveLocked(input, reserve));
  }

  // 【補足】resolve() の拡張版。同じ所有者ロックの中で、まず prepare()（ChannelBase 側の前処理）を実行し、
  // false なら aborted、needsSession() が false なら（セッション不要として）bypassed、それ以外ならセッションを解決する。
  // 戻り値はステータスで分岐する判別共用体で、解決時のエラーも例外ではなく resolve_error として返す
  // （呼び出し元の ChannelBase が前処理の結果とエラーを区別して扱えるようにするため）。
  resolveAfterPreparation(
    input: NamedSessionOwnerInput,
    prepare: () => Promise<boolean | void>,
    needsSession: () => boolean,
    reserve: (sessionId: string) => () => void,
  ): Promise<
    | { status: 'aborted' | 'bypassed' }
    | { status: 'resolved'; sessionId?: string }
    | { status: 'resolve_error'; error: unknown }
  > {
    return this.withOwnerLock(input, async () => {
      if ((await prepare()) === false) return { status: 'aborted' };
      if (!needsSession()) return { status: 'bypassed' };
      try {
        return {
          status: 'resolved',
          sessionId: await this.resolveLocked(input, reserve),
        };
      } catch (error) {
        return { status: 'resolve_error', error };
      }
    });
  }

  // 【補足】`/sessions [all]` 用。オープンなタスク（includeClosed なら閉じたものも含む）の一覧を返す。
  // ensureOwner(..., false) なので、一覧表示だけではデフォルトタスクを新規作成しない（レガシールートの取り込みは行う）。
  list(
    input: NamedSessionOwnerInput,
    includeClosed: boolean,
  ): Promise<NamedSessionView[]> {
    return this.withOwnerLock(input, async () => {
      const owner = await this.ensureOwner(input, false);
      if (!owner) return [];
      return owner.tasks
        .filter((task) => includeClosed || task.status === 'open')
        .map((task) => this.view(owner, task));
    });
  }

  // 【補足】現在アクティブなタスク（`/session current`）。lookup() は名前を指定してタスクを探す。
  current(
    input: NamedSessionOwnerInput,
  ): Promise<NamedSessionSelection | undefined> {
    return this.withOwnerLock(input, async () => {
      const owner = await this.ensureOwner(input, false);
      if (!owner?.activeTaskName) return undefined;
      const task = this.findTask(owner, owner.activeTaskName);
      return task ? this.selection(owner, task) : undefined;
    });
  }

  lookup(
    input: NamedSessionOwnerInput,
    name: string,
  ): Promise<NamedSessionSelection | undefined> {
    return this.withOwnerLock(input, async () => {
      const owner = await this.ensureOwner(input, false);
      if (!owner) return undefined;
      const task = this.findTask(owner, name);
      return task ? this.selection(owner, task) : undefined;
    });
  }

  /**
   * Reload a task a queued turn is already bound to. Resolves to the session
   * id the caller must dispatch on — the healed replacement when a superseded
   * redirect fired — or undefined when the task is no longer reservable.
   *
   * 日本語
   * キューに入ったターンが既に結び付いているタスクを読み込み直す。呼び出し元がディスパッチに使うべき
   * セッション ID — 置き換えのリダイレクトが発生した場合は修復後の代替セッション — を返し、タスクが
   * もう予約できない（閉じられた等）場合は undefined を返す。
   * 【補足】ChannelBase.ts でキューから取り出したターンを実行する直前に呼ばれる。
   */
  resumeReserved(
    input: NamedSessionOwnerInput,
    sessionId: string,
  ): Promise<string | undefined> {
    return this.withOwnerLock(input, async () => {
      const owner = await this.ensureOwner(input, false);
      // The registry may already have healed this task onto its replacement;
      // the caller's binding still names the superseded id.
      // 日本語
      // レジストリは既にこのタスクを代替セッションへと修復済みかもしれないが、
      // 呼び出し元の結び付けはまだ置き換え前の ID を指している。
      const reservedSessionId =
        this.supersededSessionIds.get(sessionId) ?? sessionId;
      const task = owner?.tasks.find(
        (candidate) =>
          candidate.sessionId === reservedSessionId &&
          candidate.status === 'open',
      );
      if (!task) return undefined;
      const result = await this.loadTask(
        task,
        `Could not reload reserved task "${task.name}".`,
      );
      return result.sessionId;
    });
  }

  // 【補足】`/session new <name> [--worktree]` 用。新しいタスクとセッションを作り、アクティブにする。手順:
  //   1. 名前の検証、重複・オープン数上限のチェック
  //   2. SessionRouter でセッションを作成し、その cwd（worktree ならその場所）を取得
  //   3. レジストリに書き込む（commitOwner）。書き込みに失敗したら作成済みセッションを切り離して巻き戻す
  //   4. ルーターでそのセッションをアクティブ化（以降のメッセージがここへ流れる）
  // 「外部の副作用 → 永続化 → 失敗なら外部の副作用を取り消す」という補償処理（compensation）の形が、
  // このクラスの多くのメソッドで繰り返される。
  create(
    input: NamedSessionOwnerInput,
    name: string,
    isolation: NamedSessionIsolation = 'shared',
  ): Promise<NamedSessionSelection> {
    return this.withOwnerLock(input, async () => {
      this.validateName(name);
      const existingOwner = await this.ensureOwner(input, false);
      const owner = existingOwner ?? this.createOwner(input, null, []);
      if (this.findTask(owner, name)) {
        throw new Error(`Task "${name}" already exists.`);
      }
      if (this.openTaskCount(owner) >= MAX_OPEN_TASKS) {
        throw new Error(
          'You already have eight open tasks. Close one before creating another.',
        );
      }
      const timestamp = this.nextTimestamp(owner);

      const target = this.target(input);
      const sessionId = await this.createSession(
        target,
        isolation,
        `Could not create task "${name}".`,
      );
      const sessionCwd = this.router.getSessionCwd(sessionId);
      if (!sessionCwd) {
        await this.router
          .detachManagedSession(sessionId)
          .catch(() => undefined);
        throw new Error(`Could not determine task "${name}" workspace.`);
      }
      const task: StoredTask = {
        name,
        sessionId,
        cwd: sessionCwd,
        isolation,
        status: 'open',
        target,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastSelectedAt: timestamp,
      };
      const nextOwner: StoredOwner = {
        ...owner,
        activeTaskName: name,
        tasks: [...owner.tasks, task],
      };
      try {
        this.commitOwner(nextOwner);
      } catch (error) {
        await this.router
          .detachManagedSession(sessionId)
          .catch(() => undefined);
        throw error;
      }
      this.router.activateManagedSession(sessionId, target, task.cwd, {
        isolation: task.isolation,
        workspaceCwd: this.cwd,
      });
      return this.selection(nextOwner, task);
    });
  }

  // 【補足】`/session use <name>` 用。既存タスクに切り替える。閉じたタスクを選ぶと再オープンになる
  // （その場合もオープン数上限をチェック）。読み込みで置き換えリダイレクトが起きた場合は、新しいセッション ID を記録する。
  use(
    input: NamedSessionOwnerInput,
    name: string,
  ): Promise<NamedSessionSelection> {
    return this.withOwnerLock(input, async () => {
      const owner = await this.ensureOwner(input, false);
      if (!owner) throw new Error('No named tasks exist in this chat.');
      const task = this.findTask(owner, name);
      if (!task) throw new Error(`Task "${name}" was not found.`);
      if (
        task.status === 'closed' &&
        this.openTaskCount(owner) >= MAX_OPEN_TASKS
      ) {
        throw new Error(
          'You already have eight open tasks. Close one before reopening another.',
        );
      }
      const timestamp = this.nextTimestamp(owner);

      const loadResult = await this.loadTask(
        task,
        `Could not load task "${task.name}". The current task was not changed.`,
      );
      const updatedTask: StoredTask = {
        ...task,
        sessionId: loadResult.sessionId,
        status: 'open',
        updatedAt: timestamp,
        lastSelectedAt: timestamp,
      };
      const nextOwner = this.replaceTask(owner, updatedTask, task.name);
      try {
        this.commitOwner(nextOwner);
      } catch (error) {
        if (loadResult.loaded) {
          await this.router
            .detachManagedSession(loadResult.sessionId)
            .catch(() => undefined);
        }
        throw error;
      }
      this.router.activateManagedSession(
        loadResult.sessionId,
        updatedTask.target,
        updatedTask.cwd,
        { isolation: updatedTask.isolation, workspaceCwd: this.cwd },
      );
      return this.selection(nextOwner, updatedTask);
    });
  }

  // 【補足】`/session close <name>` 用。タスクを閉じる。手順:
  //   1. 実行中・権限待ちのタスクは閉じられない（isBusy）
  //   2. 閉じるのがアクティブなタスクなら、最近選択された他のオープンタスクを代わりのアクティブにする（先に読み込んでおく）
  //   3. レジストリを更新し、代替タスクをアクティブ化
  //   4. 閉じたタスクのセッションをルーターから切り離す。失敗した場合はレジストリを元に戻し、
  //      閉じようとしたタスクを読み込み直して（アクティブだったなら）再アクティブ化してからエラーにする
  close(
    input: NamedSessionOwnerInput,
    name: string,
  ): Promise<{ closed: NamedSessionView; active?: NamedSessionView }> {
    return this.withOwnerLock(input, async () => {
      const owner = await this.ensureOwner(input, false);
      if (!owner) throw new Error('No named tasks exist in this chat.');
      const task = this.findTask(owner, name);
      if (!task) throw new Error(`Task "${name}" was not found.`);
      if (task.status === 'closed') {
        throw new Error(`Task "${task.name}" is already closed.`);
      }
      if (this.isBusy(task.sessionId)) {
        throw new Error(
          `Task "${task.name}" is still running or waiting for permission.`,
        );
      }

      const wasActive = this.sameName(owner.activeTaskName, task.name);
      const timestamp = this.nextTimestamp(owner);
      const replacement = wasActive
        ? owner.tasks
            .filter(
              (candidate) =>
                candidate.status === 'open' &&
                !this.sameName(candidate.name, task.name),
            )
            .sort((a, b) => b.lastSelectedAt - a.lastSelectedAt)[0]
        : undefined;
      let replacementLoaded = false;
      let replacementSessionId: string | undefined;
      if (replacement) {
        const replacementLoad = await this.loadTask(
          replacement,
          `Could not load fallback task "${replacement.name}". Task "${task.name}" was not closed.`,
        );
        replacementLoaded = replacementLoad.loaded;
        replacementSessionId = replacementLoad.sessionId;
      }

      const closedTask: StoredTask = {
        ...task,
        status: 'closed',
        updatedAt: timestamp,
      };
      let nextOwner = this.replaceTask(
        owner,
        closedTask,
        wasActive ? (replacement?.name ?? null) : owner.activeTaskName,
      );
      const selectedReplacement = replacement
        ? {
            ...replacement,
            sessionId: replacementSessionId ?? replacement.sessionId,
            updatedAt: timestamp,
            lastSelectedAt: timestamp,
          }
        : undefined;
      if (selectedReplacement) {
        nextOwner = this.replaceTask(
          nextOwner,
          selectedReplacement,
          selectedReplacement.name,
        );
      }
      try {
        this.commitOwner(nextOwner);
      } catch (error) {
        if (replacement && replacementLoaded) {
          await this.router
            .detachManagedSession(replacementSessionId ?? replacement.sessionId)
            .catch(() => undefined);
        }
        throw error;
      }

      if (replacement) {
        this.router.activateManagedSession(
          replacementSessionId ?? replacement.sessionId,
          replacement.target,
          replacement.cwd,
          { isolation: replacement.isolation, workspaceCwd: this.cwd },
        );
      }
      try {
        await this.router.detachManagedSession(task.sessionId, () =>
          this.onSessionRetiring?.(task.sessionId),
        );
      } catch (error) {
        // The fallback's load may have healed its own superseded redirect
        // mid-close; restoring the raw snapshot would undo that heal.
        // 日本語
        // 代替タスクの読み込みが、close の途中でそのタスク自身の置き換えリダイレクトを修復しているかもしれない。
        // 生のスナップショットを復元すると、その修復を取り消してしまう。
        const healedReplacement =
          replacement !== undefined &&
          replacementSessionId !== undefined &&
          replacementSessionId !== replacement.sessionId
            ? { ...replacement, sessionId: replacementSessionId }
            : undefined;
        this.commitOwner(
          healedReplacement
            ? this.replaceTask(owner, healedReplacement, owner.activeTaskName)
            : owner,
        );
        this.router.forgetManagedSession(task.sessionId);
        const restored = await this.loadTask(
          task,
          `Task "${task.name}" could not be restored after close failed.`,
        );
        if (wasActive) {
          this.router.activateManagedSession(
            restored.sessionId,
            task.target,
            task.cwd,
            { isolation: task.isolation, workspaceCwd: this.cwd },
          );
        }
        throw new Error(`Failed to close task "${task.name}".`, {
          cause: error,
        });
      }
      const activeTask = nextOwner.activeTaskName
        ? this.findTask(nextOwner, nextOwner.activeTaskName)
        : undefined;
      return {
        closed: this.view(nextOwner, closedTask),
        ...(activeTask ? { active: this.view(nextOwner, activeTask) } : {}),
      };
    });
  }

  // 【補足】アクティブなタスクの会話をリセットする（新しいセッションに切り替える。ChannelBase.ts の /clear 等から呼ばれる）。
  //   - worktree タスク: デーモンが worktree を新しいセッションへ引き継ぐ（作業ファイルは残る、worktreeKept=true）
  //   - shared タスク: 新しいセッションを作り、古いセッションは手放す（worktreeKept=false）
  // どちらの場合も、古い ID に結び付いたキュー内のターンが迷子にならないよう supersededSessionIds を付け替える。
  reset(input: NamedSessionOwnerInput): Promise<
    | {
        name: string;
        previousSessionId: string;
        sessionId: string;
        worktreeKept: boolean;
      }
    | undefined
  > {
    return this.withOwnerLock(input, async () => {
      const owner = await this.ensureOwner(input, false);
      if (!owner?.activeTaskName) return undefined;
      const task = this.findTask(owner, owner.activeTaskName);
      if (!task || task.status !== 'open') return undefined;
      const timestamp = this.nextTimestamp(owner);

      if (task.isolation === 'worktree') {
        // Worktree reset is an ownership transfer, not a new conversation:
        // the daemon moves the checkout to a fresh session and supersedes
        // this one. Busy tasks fail before any daemon call, and the daemon
        // resumes an interrupted transfer itself, so one attempt is enough.
        // 日本語
        // worktree のリセットは所有権の移転であって、新しい会話ではない: デーモンがチェックアウトを新しいセッションに
        // 移し、このセッションを置き換え済み（superseded）にする。ビジーなタスクはデーモンを呼ぶ前に失敗させ、
        // 中断された移転はデーモン自身が再開するので、試行は 1 回で十分。
        if (this.isBusy(task.sessionId)) {
          throw new Error(
            `Task "${task.name}" is busy. Wait for the running prompt to finish (or cancel it), then try again.`,
          );
        }
        const sessionId = await this.resetWorktreeSession(task);
        const updatedTask: StoredTask = {
          ...task,
          sessionId,
          updatedAt: timestamp,
          lastSelectedAt: timestamp,
        };
        const nextOwner = this.replaceTask(owner, updatedTask, task.name);
        try {
          this.commitOwner(nextOwner);
        } catch (error) {
          await this.router
            .detachManagedSession(sessionId)
            .catch(() => undefined);
          throw error;
        }
        this.router.activateManagedSession(
          sessionId,
          updatedTask.target,
          updatedTask.cwd,
          { isolation: updatedTask.isolation, workspaceCwd: this.cwd },
        );
        this.router.forgetManagedSession(task.sessionId);
        this.repointSupersededSessionIds(task.sessionId, sessionId);
        this.supersededSessionIds.delete(task.sessionId);
        return {
          name: task.name,
          previousSessionId: task.sessionId,
          sessionId,
          worktreeKept: true,
        };
      }

      const sessionId = await this.createSession(
        task.target,
        task.isolation,
        `Could not reset task "${task.name}".`,
      );
      const updatedTask: StoredTask = {
        ...task,
        sessionId,
        updatedAt: timestamp,
        lastSelectedAt: timestamp,
      };
      const nextOwner = this.replaceTask(owner, updatedTask, task.name);
      try {
        this.commitOwner(nextOwner);
      } catch (error) {
        await this.router
          .detachManagedSession(sessionId)
          .catch(() => undefined);
        throw error;
      }
      this.router.activateManagedSession(
        sessionId,
        updatedTask.target,
        updatedTask.cwd,
        { isolation: updatedTask.isolation, workspaceCwd: this.cwd },
      );
      this.onSessionRetiring?.(task.sessionId);
      this.router.forgetManagedSession(task.sessionId);
      this.repointSupersededSessionIds(task.sessionId, sessionId);
      this.supersededSessionIds.delete(task.sessionId);
      return {
        name: task.name,
        previousSessionId: task.sessionId,
        sessionId,
        worktreeKept: false,
      };
    });
  }

  // 【補足】所有者のレジストリ項目を取得し、無ければ用意する。
  //   1. 既にレジストリに居ればそれを返す
  //   2. ルーター上に既存の（レガシーな）ルートがあれば:
  //      - 宛先が別の所有者を指していれば adoptForeignLegacyRoute() でそちらに取り込む
  //      - 自分宛てで cwd が一致すれば 'default' タスクとして取り込む。cwd が違えば切り離す
  //   3. createDefault が true なら、新しいセッションで 'default' タスクを作る
  private async ensureOwner(
    input: NamedSessionOwnerInput,
    createDefault: boolean,
  ): Promise<StoredOwner | undefined> {
    const existing = this.getOwner(input);
    if (existing) return existing;

    const sessionId = this.router.getSession(
      this.channelName,
      input.senderId,
      input.chatId,
    );
    const routedTarget = sessionId
      ? this.router.getTarget(sessionId)
      : undefined;
    if (
      sessionId &&
      routedTarget &&
      (routedTarget.channelName !== this.channelName ||
        routedTarget.chatId !== input.chatId ||
        routedTarget.senderId !== input.senderId)
    ) {
      this.adoptForeignLegacyRoute(sessionId, routedTarget);
    }
    if (
      sessionId &&
      routedTarget?.channelName === this.channelName &&
      routedTarget.chatId === input.chatId &&
      routedTarget.senderId === input.senderId
    ) {
      const routedCwd = this.router.getSessionCwd(sessionId);
      if (routedCwd !== undefined && !this.isCurrentCwd(routedCwd)) {
        await this.router
          .detachManagedSession(sessionId)
          .catch(() => undefined);
      } else {
        const timestamp = this.nextTimestamp();
        const task: StoredTask = {
          name: 'default',
          sessionId,
          cwd: routedCwd ?? this.cwd,
          isolation: 'shared',
          status: 'open',
          target: routedTarget,
          createdAt: timestamp,
          updatedAt: timestamp,
          lastSelectedAt: timestamp,
        };
        const adopted = this.createOwner(input, task.name, [task]);
        this.commitOwner(adopted);
        return adopted;
      }
    }
    if (!createDefault) return undefined;

    const target = this.target(input);
    const timestamp = this.nextTimestamp();
    const createdSessionId = await this.createSession(
      target,
      'shared',
      'Could not create the default task.',
    );
    const task: StoredTask = {
      name: 'default',
      sessionId: createdSessionId,
      cwd: this.cwd,
      isolation: 'shared',
      status: 'open',
      target,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastSelectedAt: timestamp,
    };
    const created = this.createOwner(input, task.name, [task]);
    try {
      this.commitOwner(created);
    } catch (error) {
      await this.router
        .detachManagedSession(createdSessionId)
        .catch(() => undefined);
      throw error;
    }
    this.router.activateManagedSession(createdSessionId, target, this.cwd);
    return created;
  }

  // 【補足】resolve() 系の本体（所有者ロック取得済みの前提）。アクティブなタスクを読み込み、セッションを予約し、
  // ルーターでアクティブ化してセッション ID を返す。途中で失敗したら予約を解除してから例外を再送出する。
  private async resolveLocked(
    input: NamedSessionOwnerInput,
    reserve?: (sessionId: string) => () => void,
  ): Promise<string | undefined> {
    const owner = await this.ensureOwner(input, true);
    if (!owner?.activeTaskName) return undefined;
    const task = this.findTask(owner, owner.activeTaskName);
    if (!task || task.status !== 'open') {
      throw new Error('The selected Channel task is unavailable.');
    }
    const release = reserve?.(task.sessionId);
    let activeRelease = release;
    try {
      const result = await this.loadTask(
        task,
        `Could not load task "${task.name}". No replacement session was created.`,
      );
      if (result.sessionId !== task.sessionId && reserve) {
        // The task moved to its replacement session; the reservation must
        // follow the id the caller will dispatch on.
        // 日本語
        // タスクが代替セッションに移ったので、予約も呼び出し元がディスパッチに使う ID に付け替えなければならない。
        release?.();
        activeRelease = reserve(result.sessionId);
      }
      this.router.activateManagedSession(
        result.sessionId,
        task.target,
        task.cwd,
        { isolation: task.isolation, workspaceCwd: this.cwd },
      );
      return result.sessionId;
    } catch (error) {
      activeRelease?.();
      throw error;
    }
  }

  // 【補足】ルーター上のレガシールートが、問い合わせた所有者とは別の所有者（同じチャネルの別チャット/送信者）を
  // 指していた場合の処理。cwd が一致し、その所有者がまだ未登録なら 'default' タスクとして取り込む。
  // それ以外（別チャネル・cwd 不一致・既に別タスクで登録済み）はルーターから忘れさせる。
  private adoptForeignLegacyRoute(
    sessionId: string,
    target: SessionTarget,
  ): void {
    const cwd = this.router.getSessionCwd(sessionId);
    if (
      target.channelName !== this.channelName ||
      cwd === undefined ||
      !this.isCurrentCwd(cwd)
    ) {
      this.router.forgetManagedSession(sessionId);
      return;
    }
    const existing = this.getOwner(target);
    if (existing) {
      if (existing.tasks.some((task) => task.sessionId === sessionId)) return;
      this.router.forgetManagedSession(sessionId);
      return;
    }
    const timestamp = this.nextTimestamp();
    const task: StoredTask = {
      name: 'default',
      sessionId,
      cwd,
      isolation: 'shared',
      status: 'open',
      target,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastSelectedAt: timestamp,
    };
    this.commitOwner(this.createOwner(target, task.name, [task]));
  }

  // 【補足】タスクのセッションを SessionRouter.loadManagedSession() で読み込む（デーモン上でセッションを再開する）。
  // デーモン側でそのセッションが置き換えられていれば redirectedFrom 付きで新しい ID が返るので、
  // healSupersededTask() でレジストリを新しい ID に修復する。失敗は NamedSessionTaskError に包む。
  private async loadTask(
    task: StoredTask,
    failureMessage: string,
  ): Promise<{ loaded: boolean; sessionId: string }> {
    try {
      const result = await this.router.loadManagedSession(
        task.sessionId,
        task.target,
        this.cwd,
        task.cwd,
        task.isolation,
      );
      if (
        result.redirectedFrom !== undefined &&
        result.sessionId !== task.sessionId
      ) {
        try {
          this.healSupersededTask(task, result.sessionId);
        } catch {
          // The load succeeded and the router already routes the replacement;
          // a registry still naming the superseded id is the state a failed
          // reset leaves behind, so the next load re-heals it. Callers that
          // commit a selection still fail closed on their own write.
          // 日本語
          // 読み込み自体は成功しており、ルーターは既に代替セッションへルーティングしている。レジストリが
          // まだ置き換え前の ID を指している状態は、リセットが失敗したときに残る状態と同じなので、次の読み込みで
          // 再び修復される。選択を確定する呼び出し元は、自分の書き込みで引き続きフェイルクローズする。
        }
      }
      // Callers must use the returned id for everything after this point:
      // when a superseded redirect fired, the caller's `task` snapshot still
      // names the old session, and building registry updates from it would
      // overwrite the heal.
      // 日本語
      // 呼び出し元はこれ以降すべてで、返された ID を使わなければならない: 置き換えリダイレクトが発生した場合、
      // 呼び出し元の `task` スナップショットはまだ古いセッションを指しており、それを基にレジストリの更新を
      // 組み立てると修復を上書きしてしまう。
      return result;
    } catch (error) {
      throw new NamedSessionTaskError(failureMessage, task.name, {
        cause: error,
      });
    }
  }

  /**
   * Point a task at its replacement session after a superseded redirect
   * healed the route. No-op when the registry entry already moved on (a
   * concurrent reset under the same owner lock cannot interleave, but a
   * stale in-memory snapshot could).
   *
   * 日本語
   * 置き換えリダイレクトがルートを修復した後、タスクを代替セッションに向け直す。レジストリ項目が既に
   * 先に進んでいる場合は何もしない（同じ所有者ロックの下で並行するリセットが割り込むことはないが、
   * 古いメモリ上のスナップショットではありうる）。
   */
  private healSupersededTask(task: StoredTask, sessionId: string): void {
    const owner = this.getOwner(task.target);
    if (!owner) return;
    const current = this.findTask(owner, task.name);
    if (!current || current.sessionId !== task.sessionId) return;
    const timestamp = this.nextTimestamp(owner);
    this.commitOwner(
      this.replaceTask(
        owner,
        { ...current, sessionId, updatedAt: timestamp },
        owner.activeTaskName,
      ),
    );
    this.repointSupersededSessionIds(task.sessionId, sessionId);
    this.supersededSessionIds.set(task.sessionId, sessionId);
  }

  /**
   * Follow every id that still resolves to `oldSessionId` onto its
   * replacement, so a task superseded more than once stays reachable from the
   * oldest id a turn is bound to and the map does not grow once per reset.
   *
   * 日本語
   * まだ `oldSessionId` に解決される ID をすべて代替セッションに付け替える。これにより、複数回置き換えられた
   * タスクでも、ターンが結び付いている最も古い ID から到達でき、リセットのたびにマップが伸びることもない。
   * 【補足】例: A→B と置き換え後に B→C と置き換えると、A の行き先も C に付け替えられる（A→B→C と辿る必要がない）。
   */
  private repointSupersededSessionIds(
    oldSessionId: string,
    newSessionId: string,
  ): void {
    for (const boundSessionId of [...this.supersededSessionIds.keys()]) {
      if (this.supersededSessionIds.get(boundSessionId) === oldSessionId) {
        this.supersededSessionIds.set(boundSessionId, newSessionId);
      }
    }
  }

  private async resetWorktreeSession(task: StoredTask): Promise<string> {
    try {
      return await this.router.replaceManagedWorktreeSession(
        task.sessionId,
        task.target,
        this.cwd,
        task.cwd,
        () => this.onSessionRetiring?.(task.sessionId),
      );
    } catch (error) {
      throw new NamedSessionTaskError(
        `Could not reset task "${task.name}".`,
        task.name,
        { cause: error },
      );
    }
  }

  private async createSession(
    target: SessionTarget,
    isolation: NamedSessionIsolation,
    failureMessage: string,
  ): Promise<string> {
    try {
      return await this.router.createManagedSession(
        target,
        this.cwd,
        isolation,
      );
    } catch (error) {
      throw new Error(failureMessage, { cause: error });
    }
  }

  // 【補足】所有者単位の非同期ロック（直列化）。所有者キーごとに「最後に登録された操作の Promise（tail）」を保持し、
  // 新しい操作はその完了（成功・失敗を問わない: previous.catch）を待ってから実行する。
  // 操作の結果（成功値または例外）は呼び出し元にそのまま返す一方、tail は常に成功で終わる Promise にして、
  // 前の操作の失敗が次の操作に伝播しないようにしている。最後の操作が終わったらマップから削除してメモリリークを防ぐ。
  // キーは JSON.stringify した配列なので、ID に区切り文字が含まれても衝突しない。
  private withOwnerLock<T>(
    input: NamedSessionOwnerInput,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([
      this.channelName,
      input.chatId,
      input.senderId,
    ]);
    const previous = this.ownerOperations.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.ownerOperations.set(key, tail);
    return result.finally(() => {
      if (this.ownerOperations.get(key) === tail) {
        this.ownerOperations.delete(key);
      }
    });
  }

  // 【補足】所有者を探して「複製」を返す。呼び出し側は複製を加工して新しい StoredOwner を作り、commitOwner() で
  // 置き換える（イミュータブルな更新）ので、書き込み失敗時に this.registry が中途半端に壊れない。
  private getOwner(input: NamedSessionOwnerInput): StoredOwner | undefined {
    const owner = this.registry.owners.find(
      (candidate) =>
        candidate.channelName === this.channelName &&
        candidate.chatId === input.chatId &&
        candidate.senderId === input.senderId,
    );
    return owner ? this.cloneOwner(owner) : undefined;
  }

  private createOwner(
    input: NamedSessionOwnerInput,
    activeTaskName: string | null,
    tasks: StoredTask[],
  ): StoredOwner {
    return {
      channelName: this.channelName,
      chatId: input.chatId,
      senderId: input.senderId,
      activeTaskName,
      tasks,
    };
  }

  // 【補足】`...(cond ? { key: value } : {})` はスプレッド構文で、値があるときだけプロパティを追加する書き方
  // （undefined のプロパティを作らないため。JSON 保存時や比較で差が出るのを避ける）。
  private target(input: NamedSessionOwnerInput): SessionTarget {
    return {
      channelName: this.channelName,
      senderId: input.senderId,
      chatId: input.chatId,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.isGroup !== undefined ? { isGroup: input.isGroup } : {}),
    };
  }

  private findTask(owner: StoredOwner, name: string): StoredTask | undefined {
    const normalized = this.normalizeName(name);
    return owner.tasks.find(
      (task) => this.normalizeName(task.name) === normalized,
    );
  }

  private replaceTask(
    owner: StoredOwner,
    task: StoredTask,
    activeTaskName: string | null,
  ): StoredOwner {
    return {
      ...owner,
      activeTaskName,
      tasks: owner.tasks.map((candidate) =>
        this.sameName(candidate.name, task.name) ? task : candidate,
      ),
    };
  }

  private view(owner: StoredOwner, task: StoredTask): NamedSessionView {
    return {
      name: task.name,
      status: task.status,
      isolation: task.isolation,
      active:
        task.status === 'open' &&
        this.sameName(owner.activeTaskName, task.name),
    };
  }

  private selection(
    owner: StoredOwner,
    task: StoredTask,
  ): NamedSessionSelection {
    return { ...this.view(owner, task), sessionId: task.sessionId };
  }

  private openTaskCount(owner: StoredOwner): number {
    return owner.tasks.filter((task) => task.status === 'open').length;
  }

  // 【補足】現在時刻を基に、所有者のどのタスクのタイムスタンプよりも大きい値を返す。時計が巻き戻ったり
  // 同じミリ秒に複数の操作があっても、lastSelectedAt による「最近選択された順」の並びが確定するようにするため。
  private nextTimestamp(owner?: StoredOwner): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error('Invalid named-session clock value.');
    }
    let timestamp = now;
    for (const task of owner?.tasks ?? []) {
      timestamp = Math.max(
        timestamp,
        task.createdAt + 1,
        task.updatedAt + 1,
        task.lastSelectedAt + 1,
      );
    }
    if (!Number.isSafeInteger(timestamp)) {
      throw new Error('Named-session timestamp limit reached.');
    }
    return timestamp;
  }

  private validateName(name: string): void {
    if (!TASK_NAME_PATTERN.test(name)) {
      throw new Error(
        'Task names must be 1-32 ASCII letters, numbers, underscores, or hyphens and start with a letter or number.',
      );
    }
  }

  private normalizeName(name: string): string {
    return name.toLowerCase();
  }

  private sameName(a: string | null, b: string): boolean {
    return a !== null && this.normalizeName(a) === this.normalizeName(b);
  }

  private cloneOwner(owner: StoredOwner): StoredOwner {
    return {
      ...owner,
      tasks: owner.tasks.map((task) => ({
        ...task,
        target: { ...task.target },
      })),
    };
  }

  private cloneTaskReference(
    reference: NamedSessionTaskReference,
  ): NamedSessionTaskReference {
    return { ...reference, target: { ...reference.target } };
  }

  private buildTaskIndex(
    registry: StoredRegistry,
  ): Map<string, NamedSessionTaskReference> {
    const index = new Map<string, NamedSessionTaskReference>();
    for (const owner of registry.owners) {
      for (const task of owner.tasks) {
        index.set(task.sessionId, {
          taskName: task.name,
          status: task.status,
          target: { ...task.target },
        });
      }
    }
    return index;
  }

  // 【補足】所有者の項目を置き換え（無ければ追加し）、レジストリ全体を検証してからファイルに書き込み、
  // 成功した場合だけメモリ上の registry と逆引きインデックスを差し替える（書き込み失敗時は例外でメモリは旧状態のまま）。
  private commitOwner(owner: StoredOwner): void {
    const owners = this.registry.owners.map((candidate) =>
      candidate.channelName === owner.channelName &&
      candidate.chatId === owner.chatId &&
      candidate.senderId === owner.senderId
        ? owner
        : candidate,
    );
    if (
      !owners.some(
        (candidate) =>
          candidate.channelName === owner.channelName &&
          candidate.chatId === owner.chatId &&
          candidate.senderId === owner.senderId,
      )
    ) {
      owners.push(owner);
    }
    const next: StoredRegistry = {
      version: REGISTRY_VERSION,
      workspaceCwd: this.canonicalCwd,
      owners,
    };
    if (!this.isRegistry(next)) {
      throw new Error('Invalid named-session registry update.');
    }
    const nextTaskBySessionId = this.buildTaskIndex(next);
    this.writeRegistry(next);
    this.registry = next;
    this.taskBySessionId = nextTaskBySessionId;
  }

  // 【補足】レジストリファイルを読み込む。分岐:
  //   - ファイルが無い: 空のレジストリ
  //   - JSON として読めない: 例外（チャネル起動失敗）
  //   - 現在の cwd 用として正しい: そのまま返す
  //   - workspaceCwd が欠けた旧形式: 現在の cwd を補って採用
  //   - 形式は正しいが別の cwd 用（チャネルの作業ディレクトリが変更された）: ファイルを `.stale-<uuid>` に退避し、空で始める
  //   - それ以外の不正な内容: 例外
  private readRegistry(): StoredRegistry {
    if (!existsSync(this.filePath)) {
      return {
        version: REGISTRY_VERSION,
        workspaceCwd: this.canonicalCwd,
        owners: [],
      };
    }
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      throw new Error(
        `Failed to read named-session registry: ${this.filePath}`,
        {
          cause: error,
        },
      );
    }
    if (!this.isRegistry(value)) {
      if (this.isRegistry(value, true, true)) {
        return { ...value, workspaceCwd: this.canonicalCwd };
      }
      if (
        this.isRegistry(value, false) ||
        this.isRegistry(value, false, true)
      ) {
        const stalePath = `${this.filePath}.stale-${randomUUID()}`;
        try {
          renameSync(this.filePath, stalePath);
        } catch (error) {
          throw new Error('Failed to archive stale named-session registry.', {
            cause: error,
          });
        }
        process.stderr.write(
          '[NamedSessionManager] Archived a stale registry after the channel working directory changed.\n',
        );
        return {
          version: REGISTRY_VERSION,
          workspaceCwd: this.canonicalCwd,
          owners: [],
        };
      }
      throw new Error(`Invalid named-session registry: ${this.filePath}`);
    }
    return value;
  }

  // 【補足】原子的な書き込み（atomic write）: 一時ファイルに書いてから rename で置き換えるので、書き込み途中で
  // プロセスが落ちても壊れた JSON が残らない。ディレクトリは 0o700、ファイルは 0o600（所有者のみ読み書き可）にする。
  // finally の rmSync は、rename 前に失敗したときの一時ファイルの後始末（rename 成功後は既に存在しないので無害）。
  private writeRegistry(registry: StoredRegistry): void {
    const dir = dirname(this.filePath);
    const tempPath = `${this.filePath}.${process.pid}-${randomUUID()}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Some filesystems do not implement POSIX modes.
        // 日本語
        // POSIX のパーミッションを実装していないファイルシステムもある。
      }
      writeFileSync(tempPath, JSON.stringify(registry, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(tempPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Some filesystems do not implement POSIX modes.
        // 日本語
        // POSIX のパーミッションを実装していないファイルシステムもある。
      }
    } catch (error) {
      throw new Error('Failed to persist named-session registry.', {
        cause: error,
      });
    } finally {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Best-effort temporary-file cleanup.
        // 日本語
        // 一時ファイルのベストエフォートでの後始末。
      }
    }
  }

  // 【補足】ファイルから読んだ値（unknown）が正しいレジストリかを検証する型ガード（戻り値 `value is StoredRegistry`）。
  // requireCurrentCwd=false なら別の cwd 用のレジストリも「形式としては正しい」と判定する（readRegistry の退避判定用）。
  // allowMissingWorkspaceCwd=true なら workspaceCwd が無い旧形式も許すが、その場合 worktree タスクを含むものは拒否する
  // （worktree の場所がどのワークスペース由来か確定できないため【推測】）。
  // 所有者キーの重複、セッション ID の重複、タスク名の重複、オープン数上限超過、存在しないアクティブタスクも不正とみなす。
  private isRegistry(
    value: unknown,
    requireCurrentCwd = true,
    allowMissingWorkspaceCwd = false,
  ): value is StoredRegistry {
    if (!this.isRecord(value) || value['version'] !== REGISTRY_VERSION) {
      return false;
    }
    const workspaceCwd = value['workspaceCwd'];
    if (
      workspaceCwd === undefined
        ? !allowMissingWorkspaceCwd
        : typeof workspaceCwd !== 'string' ||
          (requireCurrentCwd &&
            canonicalizeWorkspacePath(workspaceCwd) !== this.canonicalCwd)
    ) {
      return false;
    }
    const owners = value['owners'];
    if (!Array.isArray(owners)) return false;
    const ownerKeys = new Set<string>();
    const sessionIds = new Set<string>();
    for (const owner of owners) {
      if (!this.isOwner(owner, ownerKeys, sessionIds, requireCurrentCwd)) {
        return false;
      }
    }
    if (
      workspaceCwd === undefined &&
      owners.some(
        (owner) =>
          this.isRecord(owner) &&
          Array.isArray(owner['tasks']) &&
          owner['tasks'].some(
            (task) => this.isRecord(task) && task['isolation'] === 'worktree',
          ),
      )
    ) {
      return false;
    }
    return true;
  }

  private isOwner(
    value: unknown,
    ownerKeys: Set<string>,
    sessionIds: Set<string>,
    requireCurrentCwd: boolean,
  ): value is StoredOwner {
    if (!this.isRecord(value)) return false;
    const channelName = value['channelName'];
    const chatId = value['chatId'];
    const senderId = value['senderId'];
    const activeTaskName = value['activeTaskName'];
    const tasks = value['tasks'];
    if (
      channelName !== this.channelName ||
      typeof chatId !== 'string' ||
      typeof senderId !== 'string' ||
      (activeTaskName !== null && typeof activeTaskName !== 'string') ||
      !Array.isArray(tasks)
    ) {
      return false;
    }
    const ownerKey = JSON.stringify([channelName, chatId, senderId]);
    if (ownerKeys.has(ownerKey)) return false;
    ownerKeys.add(ownerKey);
    const names = new Set<string>();
    let openTasks = 0;
    let activeFound = activeTaskName === null;
    for (const task of tasks) {
      if (
        !this.isTask(task, channelName, chatId, senderId, requireCurrentCwd)
      ) {
        return false;
      }
      const normalized = this.normalizeName(task.name);
      if (names.has(normalized) || sessionIds.has(task.sessionId)) return false;
      names.add(normalized);
      sessionIds.add(task.sessionId);
      if (task.status === 'open') openTasks++;
      if (
        activeTaskName !== null &&
        task.status === 'open' &&
        this.sameName(activeTaskName, task.name)
      ) {
        activeFound = true;
      }
    }
    return openTasks <= MAX_OPEN_TASKS && activeFound;
  }

  // 【補足】タスク 1 件の検証。shared タスクの cwd は現在のチャネル cwd と一致し、worktree タスクの cwd は
  // それと「異なる」（専用の worktree ディレクトリである）ことを要求する。target が所有者と一致することも確認する。
  private isTask(
    value: unknown,
    channelName: string,
    chatId: string,
    senderId: string,
    requireCurrentCwd: boolean,
  ): value is StoredTask {
    if (!this.isRecord(value) || !this.isRecord(value['target'])) return false;
    const target = value['target'];
    return (
      typeof value['name'] === 'string' &&
      TASK_NAME_PATTERN.test(value['name']) &&
      typeof value['sessionId'] === 'string' &&
      value['sessionId'].length > 0 &&
      typeof value['cwd'] === 'string' &&
      isAbsolute(value['cwd']) &&
      (value['isolation'] === 'shared' || value['isolation'] === 'worktree') &&
      (!requireCurrentCwd ||
        (value['isolation'] === 'shared'
          ? this.isCurrentCwd(value['cwd'])
          : !this.isCurrentCwd(value['cwd']))) &&
      (value['status'] === 'open' || value['status'] === 'closed') &&
      this.isTimestamp(value['createdAt']) &&
      this.isTimestamp(value['updatedAt']) &&
      this.isTimestamp(value['lastSelectedAt']) &&
      target['channelName'] === channelName &&
      target['chatId'] === chatId &&
      target['senderId'] === senderId &&
      (target['threadId'] === undefined ||
        typeof target['threadId'] === 'string') &&
      (target['isGroup'] === undefined ||
        typeof target['isGroup'] === 'boolean')
    );
  }

  private isCurrentCwd(cwd: string): boolean {
    return canonicalizeWorkspacePath(cwd) === this.canonicalCwd;
  }

  private isTimestamp(value: unknown): value is number {
    return (
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    );
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}
