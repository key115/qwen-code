/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK クライアント（デーモン経由で qwen を操作するプログラム）に通知する
// 「利用可能なスラッシュコマンド / スキルの一覧（スナップショット）」を作り、変化があったときだけ再通知する。
// 主な呼び出し元:
//   - src/thread-manager/thread-session/initialize/sessionInitializeSnapshot.ts（初期化応答に含める一覧の作成）
//   - src/thread-manager/thread-session/turn/sessionBroadcast.ts（SdkCommandCatalogPublisher で変更を配信）
//   - src/thread-manager/thread-session/handlers/configurationHandlers.ts（スキル一覧の再読み込み）
// コマンド一覧の構築自体は nonInteractiveCliCommands.ts の CommandService 生成関数に委譲している。
import {
  type Config,
  type SlashCommand as SDKSlashCommand,
  isAbortError,
  runLogger,
} from '@qwen-code/core';
import {
  createBestEffortNonInteractiveCommandService,
  createNonInteractiveCommandService,
} from './nonInteractiveCliCommands.js';

// 【補足】起動直後にコマンドカタログ（スキル・プラグイン等の読み込み）を待つ上限時間（5 秒）。
const COMMAND_CATALOG_STARTUP_WAIT_MS = 5000;

// 【補足】呼び出し元の中断シグナルと 5 秒のタイムアウトを合成した AbortSignal を返す。
// AbortSignal.any() はどれか 1 つが中断されたら中断される合成シグナルを作る（Node.js 20.3+ の標準 API）。
function commandCatalogStartupSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(COMMAND_CATALOG_STARTUP_WAIT_MS);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

// 【補足】カタログ準備完了を待って CommandService を作る。待機が失敗した場合の扱い:
//   - 呼び出し元自身が中断した（signal.aborted）→ 例外をそのまま投げ直す
//   - タイムアウト（AbortError）またはその他の失敗 → 警告ログを出し、その時点で読めるコマンドだけで作り直す
// つまり SDK への一覧通知は「遅くとも 5 秒で、欠けがあっても返す」ベストエフォート方針。
async function createCommandServiceForProtocolMetadata(
  config: Config,
  signal?: AbortSignal,
) {
  try {
    return await createNonInteractiveCommandService(
      config,
      commandCatalogStartupSignal(signal),
    );
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    if (isAbortError(error)) {
      runLogger.warn(
        `[sdk-commands] Command catalog startup wait timed out after ${COMMAND_CATALOG_STARTUP_WAIT_MS}ms; using currently available commands.`,
      );
    } else {
      runLogger.warn(
        '[sdk-commands] Command catalog startup readiness failed; using currently available commands:',
        error,
      );
    }
    return createBestEffortNonInteractiveCommandService(
      config,
      signal ?? new AbortController().signal,
    );
  }
}

// 【補足】SDK に渡すコマンド一覧を作る。hidden なコマンドは除き、名前・説明・引数ヒントだけに絞る。
export async function buildSdkCommandSnapshot(
  config: Config,
  signal?: AbortSignal,
): Promise<SDKSlashCommand[]> {
  const service = await createCommandServiceForProtocolMetadata(config, signal);
  return service
    .getCommands()
    .filter((command) => command.hidden !== true)
    .map((command) => ({
      name: command.name,
      description: command.description,
      argumentHint: command.argumentHint ?? '',
    }));
}

// 【補足】SDK に渡すスキル一覧を作る。スキル機能が無効、または管理者により無効化されていれば空配列。
// 除外するもの: プラグイン提供のコマンド型スキル（コマンド一覧側に出るため【推測】）、
// 表示設定で 'off' にされたスキル、メインセッションでの使用が許可されていないスキル。
export function buildSdkSkillSnapshot(config: Config): SDKSlashCommand[] {
  if (!config.isSkillsSupportEnabled()) return [];
  const manager = config.getSkillManager();
  if (!manager.isAdminEnabled()) return [];

  return manager
    .getDisplayableSkills()
    .filter(
      (skill) =>
        skill.kind !== 'plugin-command' &&
        manager.getSkillVisibilityOverride(skill.name) !== 'off' &&
        manager.isSkillAllowedForMainSession(skill.name),
    )
    .map((skill) => ({
      name: skill.name,
      description: skill.description || `Activate the ${skill.name} skill`,
      argumentHint: skill.argumentHint ?? '',
    }));
}

// 【補足】一覧の「指紋」。JSON 文字列化して比較するだけの単純な方式で、並び順が変わっても「変化あり」と判定される。
export function fingerprintSdkCommands(
  commands: readonly SDKSlashCommand[],
): string {
  return JSON.stringify(commands);
}

// 【補足】コマンド一覧の変更を SDK クライアントへ配信するクラス。
//   - load: 最新の一覧を取得する関数、publish: クライアントへ送信する関数（どちらもコンストラクタで注入）
//   - notify() が呼ばれるたびに再取得し、指紋が前回と違うときだけ publish する
//   - chain（Promise の連鎖）で処理を直列化し、notify が連続しても load/publish が並行実行されないようにする
//     （Java なら単一スレッドの Executor にタスクを積むイメージ）
//   - dispose() 後は何もしない。drain() は積まれた処理がすべて終わるまで待つ（テストや終了処理用）
export class SdkCommandCatalogPublisher {
  private started = false;
  private disposed = false;
  private lastFingerprint: string | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly load: () => Promise<SDKSlashCommand[]>,
    private readonly publish: (commands: SDKSlashCommand[]) => void,
  ) {}

  start(initialCommands: readonly SDKSlashCommand[]): void {
    this.lastFingerprint = fingerprintSdkCommands(initialCommands);
    this.started = true;
    // Reconcile once after the initialize response has seeded the snapshot.
    // This closes the race where a runtime change lands while initialization
    // is constructing its command catalog, without emitting when unchanged.
    // 初期化応答でスナップショットが用意されてから、一度だけ最新状態と照合する。
    // 初期化中にコマンド一覧を作成している間に実行時の変更が
    // 届いても取りこぼさず、変化がない場合には通知を出さない。
    this.notify();
  }

  notify(): void {
    if (!this.started || this.disposed) return;
    this.chain = this.chain
      .then(async () => {
        if (this.disposed) return;
        const commands = await this.load();
        if (this.disposed) return;
        const fingerprint = fingerprintSdkCommands(commands);
        if (fingerprint === this.lastFingerprint) return;
        this.publish(commands);
        this.lastFingerprint = fingerprint;
      })
      .catch((error: unknown) => {
        runLogger.warn(
          '[sdk-commands] command snapshot publication failed:',
          error,
        );
      });
  }

  async drain(): Promise<void> {
    await this.chain;
  }

  dispose(): void {
    this.disposed = true;
  }
}
