// 【補足】このファイルの役割: チャネル（外部チャット）で「観測した連絡先」（発言したユーザー、
// そのグループ・トピック）を JSON ファイルに記録し、最近観測したものを一覧にするストア。
// - 書き込み: daemon-worker.ts が ObservedChannelContactStore を作り、チャネルがメッセージを受信するたびに observe() する。
// - 読み出し: daemon-worker.ts と serve/routes/workspace-channel-observed-contacts.ts（HTTP ルート）が list() を呼ぶ。
// - 保存形式: { version: 1, observations: [...] }。最大 500 件・最長 365 日で古いものから捨てる。
// - 安全性: 読み込み時に形式を厳格に検証し、壊れていれば例外。書き込みは原子的（atomic）かつ権限 0600。
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  ObservedChannelContactGraph,
  ObservedChannelContactObservation,
  ObservedChannelGroup,
  ObservedChannelIdentity,
  ObservedChannelRelatedContact,
  ObservedChannelTopic,
} from '@qwen-code/channel-base';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';

// 【補足】ファイル形式のバージョン、保持件数の上限、各文字列の最大長、鮮度の上限（365 日を秒で表したもの）。
const REGISTRY_VERSION = 1;
const MAX_OBSERVATIONS = 500;
const MAX_CHANNEL_NAME_LENGTH = 256;
const MAX_LABEL_LENGTH = 256;
const MAX_ID_LENGTH = 4096;
export const OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS = 365 * 24 * 60 * 60;

// 【補足】ファイルに保存する 1 件の観測。group/topic は任意で、topic があるなら group も必須
// （トピックはグループ内のスレッドを表す）。lastObservedAt は ISO 8601 形式の日時文字列。
interface PersistedObservedContact {
  channelName: string;
  user: ObservedChannelIdentity;
  group?: ObservedChannelIdentity;
  topic?: ObservedChannelIdentity;
  lastObservedAt: string;
}

interface ObservedContactRegistryFile {
  version: typeof REGISTRY_VERSION;
  observations: PersistedObservedContact[];
}

interface ObservedChannelContactStoreOptions {
  now?: () => Date;
  maxObservations?: number;
}

interface ListObservedContactsOptions {
  freshWithinSeconds: number;
}

// 【補足】list() で集計中だけ使う作業用の型。ユーザー/トピックの重複排除用に Map を持たせ、
// 最後に配列（users/topics）へ変換して返す。
interface MutableObservedGroup extends ObservedChannelGroup {
  userMap: Map<string, ObservedChannelRelatedContact>;
  topicMap: Map<string, MutableObservedTopic>;
}

interface MutableObservedTopic extends ObservedChannelTopic {
  userMap: Map<string, ObservedChannelRelatedContact>;
}

// 【補足】now をオプションで差し替えられるのはテストで時刻を固定するため（依存性注入、DI）。
export class ObservedChannelContactStore {
  private readonly now: () => Date;
  private readonly maxObservations: number;

  constructor(
    private readonly filePath: string,
    options: ObservedChannelContactStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxObservations = options.maxObservations ?? MAX_OBSERVATIONS;
  }

  // 【補足】観測を 1 件記録する。処理の流れ:
  // 1. 入力検証（不正なら例外）とラベルの切り詰め。
  // 2. 既存の観測を読み込み、365 日より古いものと同じキー（チャネル + ユーザー + グループ + トピック）のものを除外。
  // 3. 新しい観測を追加し、新しい順に並べて上限件数で切り、ファイルへ保存（読み込み→書き換え→保存の全体置換）。
  // ...(cond ? { group } : {}) は条件付きでプロパティを足すイディオム（undefined のキーを作らない）。
  observe(
    channelName: string,
    observation: ObservedChannelContactObservation,
  ): void {
    this.validateObservation(channelName, observation);
    const observedAt = this.now();
    const next: PersistedObservedContact = {
      channelName,
      user: this.normalizeIdentity(observation.user),
      ...(observation.group
        ? { group: this.normalizeIdentity(observation.group) }
        : {}),
      ...(observation.topic
        ? { topic: this.normalizeIdentity(observation.topic) }
        : {}),
      lastObservedAt: observedAt.toISOString(),
    };
    const key = this.observationKey(next);
    const retentionCutoff =
      observedAt.getTime() - OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS * 1000;
    const observations = this.readObservations()
      .filter(
        (candidate) =>
          Date.parse(candidate.lastObservedAt) >= retentionCutoff &&
          this.observationKey(candidate) !== key,
      )
      .concat(next)
      .sort((a, b) => b.lastObservedAt.localeCompare(a.lastObservedAt))
      .slice(0, this.maxObservations);
    this.persist(observations);
  }

  // 【補足】freshWithinSeconds 秒以内に観測された連絡先を「グラフ」形式で返す。
  // - グループに属さない観測（DM 等）→ users に直接並べる。
  // - グループ内の観測 → groups[].users と groups[].topics[].users に階層化する。
  // 新しい順に処理し「まだ無ければ追加」するので、各要素の lastObservedAt は最新の観測日時になる。
  list(options: ListObservedContactsOptions): ObservedChannelContactGraph {
    const { freshWithinSeconds } = options;
    if (
      !Number.isInteger(freshWithinSeconds) ||
      freshWithinSeconds < 1 ||
      freshWithinSeconds > OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS
    ) {
      throw new Error('Invalid observed contact freshness.');
    }
    const cutoff = this.now().getTime() - freshWithinSeconds * 1000;
    const observations = this.readObservations()
      .filter((observation) => Date.parse(observation.lastObservedAt) >= cutoff)
      .sort((a, b) => b.lastObservedAt.localeCompare(a.lastObservedAt));
    const users = new Map<
      string,
      ObservedChannelContactGraph['users'][number]
    >();
    const groups = new Map<string, MutableObservedGroup>();

    for (const observation of observations) {
      if (!observation.group) {
        const key = this.identityKey(
          observation.channelName,
          observation.user.id,
        );
        if (!users.has(key)) {
          users.set(key, {
            channelName: observation.channelName,
            ...observation.user,
            lastObservedAt: observation.lastObservedAt,
          });
        }
        continue;
      }

      const groupKey = this.identityKey(
        observation.channelName,
        observation.group.id,
      );
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          channelName: observation.channelName,
          ...observation.group,
          lastObservedAt: observation.lastObservedAt,
          users: [],
          topics: [],
          userMap: new Map(),
          topicMap: new Map(),
        };
        groups.set(groupKey, group);
      }

      if (!group.userMap.has(observation.user.id)) {
        group.userMap.set(observation.user.id, {
          ...observation.user,
          lastObservedAt: observation.lastObservedAt,
        });
      }

      if (observation.topic) {
        let topic = group.topicMap.get(observation.topic.id);
        if (!topic) {
          topic = {
            ...observation.topic,
            lastObservedAt: observation.lastObservedAt,
            users: [],
            userMap: new Map(),
          };
          group.topicMap.set(observation.topic.id, topic);
        }
        if (!topic.userMap.has(observation.user.id)) {
          topic.userMap.set(observation.user.id, {
            ...observation.user,
            lastObservedAt: observation.lastObservedAt,
          });
        }
      }
    }

    return {
      users: [...users.values()],
      groups: [...groups.values()].map((group) => ({
        channelName: group.channelName,
        id: group.id,
        label: group.label,
        lastObservedAt: group.lastObservedAt,
        users: [...group.userMap.values()],
        topics: [...group.topicMap.values()].map((topic) => ({
          id: topic.id,
          label: topic.label,
          lastObservedAt: topic.lastObservedAt,
          users: [...topic.userMap.values()],
        })),
      })),
    };
  }

  // 【補足】ファイルが無ければ空配列。壊れた JSON、未知のバージョン、件数超過、重複キーは
  // すべて例外にする（黙って修復しない）。ファイルが改ざんされた場合に気付けるようにする設計【推測】。
  private readObservations(): PersistedObservedContact[] {
    if (!existsSync(this.filePath)) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
    } catch {
      throw new Error('Invalid observed contact registry.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid observed contact registry.');
    }
    const record = parsed as Record<string, unknown>;
    if (record['version'] !== REGISTRY_VERSION) {
      throw new Error('Unsupported observed contact registry version.');
    }
    if (
      !Array.isArray(record['observations']) ||
      record['observations'].length > this.maxObservations
    ) {
      throw new Error('Invalid observed contact registry.');
    }

    const observations = record['observations'].map((raw) =>
      this.parseObservation(raw),
    );
    const keys = new Set(observations.map((item) => this.observationKey(item)));
    if (keys.size !== observations.length) {
      throw new Error('Invalid observed contact registry.');
    }
    return observations;
  }

  private parseObservation(raw: unknown): PersistedObservedContact {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid observed contact registry.');
    }
    const record = raw as Record<string, unknown>;
    const channelName = record['channelName'];
    const lastObservedAt = record['lastObservedAt'];
    const user = this.parseIdentity(record['user']);
    const group =
      record['group'] === undefined
        ? undefined
        : this.parseIdentity(record['group']);
    const topic =
      record['topic'] === undefined
        ? undefined
        : this.parseIdentity(record['topic']);
    if (
      !this.isBoundedString(channelName, MAX_CHANNEL_NAME_LENGTH) ||
      typeof lastObservedAt !== 'string' ||
      !this.isCanonicalTimestamp(lastObservedAt) ||
      (topic !== undefined && group === undefined)
    ) {
      throw new Error('Invalid observed contact registry.');
    }
    return {
      channelName,
      user,
      ...(group ? { group } : {}),
      ...(topic ? { topic } : {}),
      lastObservedAt,
    };
  }

  private parseIdentity(raw: unknown): ObservedChannelIdentity {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid observed contact registry.');
    }
    const record = raw as Record<string, unknown>;
    const id = record['id'];
    const label = record['label'];
    if (
      !this.isBoundedString(id, MAX_ID_LENGTH) ||
      !this.isBoundedString(label, MAX_LABEL_LENGTH)
    ) {
      throw new Error('Invalid observed contact registry.');
    }
    return { id, label };
  }

  private validateObservation(
    channelName: string,
    observation: ObservedChannelContactObservation,
  ): void {
    if (
      !this.isBoundedString(channelName, MAX_CHANNEL_NAME_LENGTH) ||
      !this.isIdentity(observation.user) ||
      (observation.group !== undefined &&
        !this.isIdentity(observation.group)) ||
      (observation.topic !== undefined &&
        !this.isIdentity(observation.topic)) ||
      (observation.topic !== undefined && observation.group === undefined)
    ) {
      throw new Error('Invalid observed contact observation.');
    }
  }

  // 【補足】observe() 側ではラベルを MAX_ID_LENGTH まで受け付け、normalizeIdentity() で
  // MAX_LABEL_LENGTH に切り詰めてから保存する（読み込み時の parseIdentity() は MAX_LABEL_LENGTH で検証）。
  private isIdentity(value: ObservedChannelIdentity): boolean {
    return (
      this.isBoundedString(value.id, MAX_ID_LENGTH) &&
      this.isBoundedString(value.label, MAX_ID_LENGTH)
    );
  }

  private normalizeIdentity(
    value: ObservedChannelIdentity,
  ): ObservedChannelIdentity {
    return {
      id: value.id,
      label: this.truncateLabel(value.label),
    };
  }

  // 【補足】for...of は文字列をコードポイント単位で回すので、サロゲートペア（絵文字等）を途中で切らない。
  // 長さの判定は UTF-16 コード単位（length）で行う。
  private truncateLabel(value: string): string {
    let result = '';
    for (const character of value) {
      if (result.length + character.length > MAX_LABEL_LENGTH) break;
      result += character;
    }
    return result;
  }

  // 【補足】複合キーを JSON 配列の文字列にする。区切り文字を使った連結と違い、ID に区切り文字が
  // 含まれていても衝突しない。
  private observationKey(observation: PersistedObservedContact): string {
    return JSON.stringify([
      observation.channelName,
      observation.user.id,
      observation.group?.id ?? '',
      observation.topic?.id ?? '',
    ]);
  }

  private identityKey(channelName: string, id: string): string {
    return JSON.stringify([channelName, id]);
  }

  // 【補足】保存処理。ディレクトリを 0700、ファイルを 0600（所有者のみ読み書き）にする。
  // atomicWriteFileSync（packages/core）は一時ファイルに書いてからリネームするので、途中で落ちても
  // 壊れたファイルが残らない。noFollow はシンボリックリンク経由の書き込み（リンク攻撃）を防ぐ指定【推測】。
  private persist(observations: PersistedObservedContact[]): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Windows and some filesystems do not implement POSIX modes.
      // Windows や一部のファイルシステムは POSIX のアクセス権を実装していない。
    }
    const data: ObservedContactRegistryFile = {
      version: REGISTRY_VERSION,
      observations,
    };
    atomicWriteFileSync(this.filePath, JSON.stringify(data, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  }

  // 【補足】戻り値型 `value is string` は型ガード。true を返した後の呼び出し元では value が string として扱える。
  private isBoundedString(value: unknown, maxLength: number): value is string {
    return (
      typeof value === 'string' && value.length > 0 && value.length <= maxLength
    );
  }

  // 【補足】toISOString() で往復させて同じ文字列に戻るか確認し、正規の ISO 形式
  // （例: 2026-01-01T00:00:00.000Z）だけを受け付ける。文字列比較による並べ替えが正しく働く前提にもなる。
  private isCanonicalTimestamp(value: string): boolean {
    const timestamp = Date.parse(value);
    return (
      Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
    );
  }
}
