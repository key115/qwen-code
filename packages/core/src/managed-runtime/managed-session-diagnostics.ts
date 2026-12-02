/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed Session ごとのモデル利用統計（トークン数・
// 呼び出し回数・カバレッジの欠落（gap）など）を集計し、ジャーナルの永続リソースとして
// 公開（publish）する診断機能。
// - enableManagedSessionDiagnostics は packages/cli/src/serve/hosted-harness-session/session-open.ts
//   から Session を開く際に呼ばれ、ジャーナルを走査して統計を復元（restore）する。
// - getManagedSessionDiagnostics は managed-session-record-sink.ts（turn.settled 時の
//   統計公開）、managed-hook-activation.ts、packages/cli/src/serve/hosted-context-compression.ts から使われる。
// - 集計ロジック自体は managed-model-statistics.ts、観測（observation）の発火は
//   ../telemetry/model-observation.js の withModelObservationScope が担う。
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import {
  withModelObservationScope,
  type ModelObservationSource,
} from '../telemetry/model-observation.js';
import type { ManagedSession } from './managed-session-assembly.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import {
  ManagedSessionRecordError,
  managedSessionJsonDigest,
  parseManagedSessionRecordJson,
  assertManagedSessionDurableRef,
} from './managed-session-records.js';
import { parseHistoryMaintenance } from './managed-history-maintenance-record.js';
import { readManagedMessageBody } from './managed-message-chunks.js';
import {
  addModelStatisticsGap,
  boundManagedCommittedContext,
  boundManagedModelStatistics,
  createManagedModelStatistics,
  MANAGED_MODEL_STATISTICS_KINDS,
  parseManagedStatisticsEnvelope,
  recordManagedModelObservation,
  type ManagedCommittedContext,
  type ManagedStatisticsBudget,
} from './managed-model-statistics.js';

// 【補足】authority（Session の書き手）→ 診断インスタンスの対応表。WeakMap なので
// authority が GC されれば診断も自動的に解放される（Java の WeakHashMap に相当）。
// `ManagedSession['authority']` はインデックスアクセス型で、ManagedSession の
// authority プロパティの型を取り出している。
const sessions = new WeakMap<
  ManagedSession['authority'],
  ManagedSessionDiagnostics
>();
// 【補足】新形式の統計リソースの kind 一覧。これに含まれない usageRef は旧形式（legacy）とみなす。
const kinds = new Set<string>(Object.values(MANAGED_MODEL_STATISTICS_KINDS));

// 【補足】診断が有効化されていなければ undefined を返す。呼び出し側は `?.` で無効時を許容する。
export function getManagedSessionDiagnostics(
  authority: ManagedSession['authority'],
) {
  return sessions.get(authority);
}

// 【補足】冪等な有効化。restore 完了後に登録するので、復元中の Session に対して
// getManagedSessionDiagnostics が未完成のインスタンスを返すことはない。
export async function enableManagedSessionDiagnostics(
  session: ManagedSession,
): Promise<void> {
  if (sessions.has(session.authority)) return;
  const diagnostics = new ManagedSessionDiagnostics(session);
  await diagnostics.restore();
  sessions.set(session.authority, diagnostics);
}

// 【補足】1 Session 分のモデル統計の状態保持クラス。主なフィールド:
// - statistics: 現在の累積統計、revision: 公開済みスナップショットの版番号
// - budget: ターン単位のトークン予算情報（ターン開始時の出力トークン数など）
// - queue: serialCommit 用の直列化キュー（Promise チェーン）
// - dirty: 未公開の変更があるか、observations: 観測イベント数（publish 中の競合検出用）
// - mainContext: メインモデル呼び出しの直近コンテキスト（入力・キャッシュトークン数）
export class ManagedSessionDiagnostics {
  private statistics = createManagedModelStatistics();
  private revision = 0;
  private budget: ManagedStatisticsBudget | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private dirty = false;
  private observations = 0;
  private mainContext: ManagedCommittedContext | null = null;

  constructor(private readonly session: ManagedSession) {}

  // 【補足】コミット済みジャーナル全体から統計を復元する。手順:
  //   1. history_maintenance ドメインのレコードを読み、v2 なら modelStatsRef を集める
  //      （リソース読み込みは 8 件ずつ並列 = 同時 I/O 数の上限）
  //   2. イベントを走査し、未完了のモデル試行（attempts）・未完了のターン（turns）・
  //      統計リソース参照（refs）・旧形式の usageRef（legacy）を検出
  //   3. 統計参照が無く旧形式も見つからない場合、assistant メッセージに
  //      clientInitiatedSkills フラグが無ければ旧履歴（legacy）とみなす
  //   4. 統計リソースを 8 件ずつ読み、最大の snapshotRevision のものを採用。
  //      同じ revision で内容が異なれば矛盾として例外
  //   5. 旧形式の usage から出力トークン総数を拾い、より大きい方を採用
  //   6. 欠落（gap）を記録し、uiTelemetryService に出力トークンの基準値を戻す
  async restore(): Promise<void> {
    const events = this.session.authority.eventsInSequenceRange(
      1,
      this.session.authority.committedSequence,
    );
    const maintenance = new Map<
      string,
      {
        ref: ManagedSessionDurableRef;
        modelStatsRef: ManagedSessionDurableRef | null;
      }
    >();
    for (const event of events) {
      if (
        event.kind !== 'domain.committed' ||
        event.payload['domain'] !== 'history_maintenance'
      )
        continue;
      const ref = assertManagedSessionDurableRef(
        event.payload['recordRef'],
        'maintenance recordRef',
      );
      maintenance.set(managedSessionJsonDigest(ref), {
        ref,
        modelStatsRef: null,
      });
    }
    const maintenanceRefs = [...maintenance.values()];
    for (let index = 0; index < maintenanceRefs.length; index += 8) {
      await Promise.all(
        maintenanceRefs.slice(index, index + 8).map(async (entry) => {
          const record = parseHistoryMaintenance(
            JSON.parse(
              (await this.session.resources.read(entry.ref)).toString('utf8'),
            ),
          );
          entry.modelStatsRef =
            record.schemaVersion === 2 ? record.modelStatsRef : null;
        }),
      );
    }
    const refs = new Map<string, ManagedSessionDurableRef>();
    const attempts = new Set<string>();
    const turns = new Set<string>();
    let legacy = false;
    let legacyOutputTokens = 0;
    for (const event of events) {
      if (event.kind === 'model.attempt') {
        const id = event.payload['attemptId'] as string;
        const usageRef = event.payload[
          'usageRef'
        ] as ManagedSessionDurableRef | null;
        if (event.payload['state'] === 'started') attempts.add(id);
        else attempts.delete(id);
        if (
          event.payload['state'] !== 'started' &&
          usageRef &&
          !kinds.has(usageRef.kind)
        )
          legacy = true;
      }
      if (event.kind === 'input.accepted')
        turns.add(event.payload['turnId'] as string);
      if (event.kind === 'turn.settled')
        turns.delete(event.payload['turnId'] as string);
      const ref = event.payload['usageRef'] as
        | ManagedSessionDurableRef
        | null
        | undefined;
      if (ref && kinds.has(ref.kind)) refs.set(ref.resourceId, ref);
      if (
        event.kind === 'domain.committed' &&
        event.payload['domain'] === 'history_maintenance'
      ) {
        const recordRef = assertManagedSessionDurableRef(
          event.payload['recordRef'],
          'maintenance recordRef',
        );
        const modelStatsRef = maintenance.get(
          managedSessionJsonDigest(recordRef),
        )!.modelStatsRef;
        if (modelStatsRef) refs.set(modelStatsRef.resourceId, modelStatsRef);
      }
    }
    for (const entry of this.session.authority.extensionRecordsInDomain(
      'history_maintenance',
    )) {
      const maintenance = parseHistoryMaintenance(entry.record);
      if (maintenance.schemaVersion === 2 && maintenance.modelStatsRef)
        refs.set(
          maintenance.modelStatsRef.resourceId,
          maintenance.modelStatsRef,
        );
      if (maintenance.phase !== 'settled' && maintenance.attempt > 0) {
        addModelStatisticsGap(this.statistics, 'unclosed_maintenance');
      }
    }
    // 【補足】ここまでに記録した gap（unclosed_maintenance）を退避する。後で
    // スナップショットに置き換えられた statistics にも再付与するため。
    const recoveryGaps = this.statistics.coverage.gaps;
    if (!legacy && refs.size === 0) {
      for (const event of events) {
        if (
          event.kind !== 'message.committed' ||
          event.payload['role'] !== 'assistant'
        )
          continue;
        const record = JSON.parse(
          (
            await readManagedMessageBody(
              (ref) => this.session.resources.read(ref),
              assertManagedSessionDurableRef(
                event.payload['contentRef'],
                'message contentRef',
              ),
            )
          ).toString('utf8'),
        ) as { clientInitiatedSkills?: boolean };
        if (record.clientInitiatedSkills !== true) {
          legacy = true;
          break;
        }
      }
    }
    const revisionDigests = new Map<number, string>();
    const statisticsRefs = [...refs.values()];
    for (let index = 0; index < statisticsRefs.length; index += 8) {
      const envelopes = await Promise.all(
        statisticsRefs.slice(index, index + 8).map(async (ref) => {
          if (ref.schemaVersion !== 1)
            throw new ManagedSessionRecordError(
              'Unsupported model statistics resource version.',
            );
          return parseManagedStatisticsEnvelope(
            ref.kind,
            parseManagedSessionRecordJson(
              (await this.session.resources.read(ref)).toString('utf8'),
              64 * 1024,
            ),
          );
        }),
      );
      for (const envelope of envelopes) {
        const statistics = envelope.statistics;
        const digest = managedSessionJsonDigest(statistics);
        if (
          revisionDigests.has(statistics.snapshotRevision) &&
          revisionDigests.get(statistics.snapshotRevision) !== digest
        )
          throw new ManagedSessionRecordError(
            'Conflicting model statistics revision.',
          );
        revisionDigests.set(statistics.snapshotRevision, digest);
        if (statistics.snapshotRevision > this.revision) {
          this.statistics = statistics;
          this.revision = statistics.snapshotRevision;
          this.budget = envelope.budget;
        }
      }
    }
    // 【補足】末尾から最新の旧形式 usage（hosted/hook のモデル使用量）を 1 件だけ探し、
    // 各モデルの candidates（出力）トークンを合計する。不正値は無視し、
    // Number.MAX_SAFE_INTEGER で上限をかける（JS の number は倍精度浮動小数のため）。
    for (const event of [...events].reverse()) {
      if (event.kind !== 'model.attempt') continue;
      const ref = event.payload['usageRef'] as ManagedSessionDurableRef | null;
      if (
        !ref ||
        !['managed-hosted-model-usage', 'managed-hook-model-usage'].includes(
          ref.kind,
        )
      )
        continue;
      const saved = JSON.parse(
        (await this.session.resources.read(ref)).toString('utf8'),
      ) as { models?: Record<string, { tokens?: { candidates?: unknown } }> };
      const total = Object.values(saved.models ?? {}).reduce((sum, model) => {
        const count = model.tokens?.candidates;
        return typeof count === 'number' &&
          Number.isFinite(count) &&
          count >= 0 &&
          count <= Number.MAX_SAFE_INTEGER
          ? Math.min(Number.MAX_SAFE_INTEGER, sum + count)
          : sum;
      }, 0);
      legacyOutputTokens = Math.max(legacyOutputTokens, total);
      break;
    }
    this.statistics.rawOutputTokensTotal = Math.max(
      this.statistics.rawOutputTokensTotal,
      legacyOutputTokens,
    );
    recoveryGaps.forEach((gap) => addModelStatisticsGap(this.statistics, gap));
    if (legacy) addModelStatisticsGap(this.statistics, 'legacy_history');
    if (turns.size) addModelStatisticsGap(this.statistics, 'unclosed_turn');
    if (attempts.size)
      addModelStatisticsGap(this.statistics, 'unclosed_model_attempt');
    this.dirty = this.statistics.coverage.gaps.length > 0;
    uiTelemetryService.restoreSessionOutputTokensBaseline(
      this.session.authority.sessionHeader.sessionKey.sessionId,
      this.statistics.rawOutputTokensTotal,
    );
  }

  // 【補足】予算情報を防御的コピーして保持する（呼び出し側の後続変更の影響を受けない）。
  setBudget(budget: ManagedStatisticsBudget | null): void {
    this.budget = budget
      ? {
          sessionId: budget.sessionId,
          promptId: budget.promptId,
          budget: budget.budget,
          outputTokensAtTurnStart: budget.outputTokensAtTurnStart,
        }
      : null;
  }

  getBudget(): ManagedStatisticsBudget | null {
    return this.budget;
  }

  // 【補足】operation の実行中に発生したモデル呼び出しの観測をこの Session の統計に
  // 記録する。withModelObservationScope は AsyncLocalStorage（Node.js の非同期コンテキスト）で
  // スコープを伝播させるので、operation が返す Promise 内の呼び出しも捕捉される。
  // source が 'main' のときはメインのコンテキスト（入力/キャッシュトークン数）も更新する。
  // 観測自体が失敗した場合は 'observation_error' の gap を記録する。
  run<T>(source: ModelObservationSource, operation: () => T): T {
    return withModelObservationScope(
      {
        sessionId: this.session.authority.sessionHeader.sessionKey.sessionId,
        source,
        observe: (event) => {
          this.observations++;
          recordManagedModelObservation(this.statistics, event);
          this.dirty = true;
          if (event.source === 'main' && this.mainContext) {
            this.mainContext.inputTokens =
              event.usage?.promptTokenCount ?? null;
            this.mainContext.cachedTokens =
              event.usage?.cachedContentTokenCount ?? null;
          }
        },
        observationFailed: () => {
          this.observations++;
          addModelStatisticsGap(this.statistics, 'observation_error');
          this.dirty = true;
        },
      },
      operation,
    );
  }

  setMainContext(context: ManagedCommittedContext | null): void {
    this.mainContext = context;
  }

  // 【補足】コミット処理を 1 本の Promise チェーンに並べて直列実行する（Java の
  // 単一スレッド Executor に近い）。失敗しても queue 自体は catch で継続させ、
  // 未公開扱い（dirty）にして次回公開させる。呼び出し元には失敗をそのまま返す。
  // managed-session-record-sink.ts の commitTurnSettled から使われる。
  serialCommit<T>(commit: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(commit);
    this.queue = pending.catch(() => {
      this.dirty = true;
    });
    return pending;
  }

  // 【補足】現在の統計を新しい revision のスナップショットとしてリソースストアへ
  // 公開し、その永続参照（DurableRef）を返す。出力トークン総数は uiTelemetryService
  // の値で上書きし、boundManagedModelStatistics でサイズを制限する。
  // 公開中（await 中）に新しい観測があれば observations の差で検出し dirty を維持する。
  async publish(
    kind: string,
    route: object = {},
    context: ManagedCommittedContext | null = null,
    budget: ManagedStatisticsBudget | null = this.budget,
  ): Promise<ManagedSessionDurableRef> {
    const observations = this.observations;
    this.statistics.snapshotRevision = ++this.revision;
    this.statistics.rawOutputTokensTotal =
      uiTelemetryService.getTotalOutputTokens(
        this.session.authority.sessionHeader.sessionKey.sessionId,
      );
    this.statistics = boundManagedModelStatistics(this.statistics);
    const envelope = parseManagedStatisticsEnvelope(kind, {
      version: kind === MANAGED_MODEL_STATISTICS_KINDS.snapshot ? 1 : 2,
      ...route,
      budget,
      statistics: this.statistics,
      context: context ? boundManagedCommittedContext(context) : null,
    });
    const ref = await this.session.resources.publish(
      kind,
      Buffer.from(JSON.stringify(envelope)),
    );
    this.dirty = observations !== this.observations;
    return ref;
  }

  // 【補足】ターン完了時の代替公開: 未公開の変更（dirty）があるときだけスナップショットを
  // 公開し、無ければ null。予算はこのターン（promptId=turnId）かつこの Session のもの
  // だけを添付する。managed-session-record-sink.ts の commitTurnSettledOwned が
  // turn.settled イベントの usageRef に使う。
  publishTurnFallback(
    turnId: string,
  ): Promise<ManagedSessionDurableRef | null> {
    const budget =
      this.budget?.promptId === turnId &&
      this.budget.sessionId ===
        this.session.authority.sessionHeader.sessionKey.sessionId
        ? this.budget
        : null;
    return this.dirty
      ? this.publish(MANAGED_MODEL_STATISTICS_KINDS.snapshot, {}, null, budget)
      : Promise.resolve(null);
  }
}
