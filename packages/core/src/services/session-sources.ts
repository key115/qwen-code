/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションに紐づく「参照ソース」（ワークスペース内ファイル・
// 添付ファイル・URL）の一覧を検証・保持・永続化する。
// - 入力検証: validateSessionSourceInput()（外部から来た unknown 値を厳格にチェック）
// - 永続化形式: SessionSourcesSnapshot（トランスクリプト JSONL に system レコード
//   `session_sources_snapshot` として追記される。chatRecordingService.ts の
//   recordSessionSourcesSnapshot() を参照）
// - 復元: restoreSessionSources()（sessionService.ts / session-transcript-reader.ts から呼ばれ、
//   最後のスナップショットを読み戻す）
// - 操作: SessionSourceService（packages/cli/src/acp-integration/acpAgent.ts の
//   bindSessionSourceService() で生成され、Config.getSessionSourceService() 経由で使われる）
// 変更のたびに revision を 1 ずつ増やし、スナップショット全体を丸ごと書き出す方式。

import { createHash } from 'node:crypto';
import path from 'node:path';

// 【補足】ソースの所在を表す判別可能ユニオン型（discriminated union）。`type` プロパティの値で
// どの形かが決まり、switch (locator.type) で分岐すると TypeScript が各分岐内の型を自動で絞り込む。
// Java なら sealed interface + record 群に近い。
// - workspace_file: ワークスペースルートからの相対パス
// - attachment: 添付ファイル ID
// - url: HTTP(S) の URL
export type SessionSourceLocator =
  | { type: 'workspace_file'; workspacePath: string }
  | { type: 'attachment'; attachmentId: string }
  | { type: 'url'; url: string };

// 【補足】クライアントから受け取る入力（検証後の形）。
export interface SessionSourceInput {
  title: string;
  locator: SessionSourceLocator;
  description?: string;
}

// 【補足】保存されるソース 1 件。id は sessionSourceId() で (セッション ID, locator, workspaceCwd)
// から決定的に算出されるため、同じ対象を再登録すると同じ id になり「更新」扱いになる。
// kind は locator から導出（url → 'link'、それ以外 → 'file'）。workspaceCwd は
// workspace_file のときだけ持つ（相対パスの基準となる絶対パス）。日時は ISO 8601 文字列。
export interface SessionSource extends SessionSourceInput {
  id: string;
  kind: 'file' | 'link';
  workspaceCwd?: string;
  createdAt: string;
  updatedAt: string;
}

// 【補足】永続化されるスナップショット全体。revision は変更ごとに +1 される世代番号で、
// クライアントへの変更通知（notify）にも使われる。
export interface SessionSourcesSnapshot {
  version: 1;
  revision: number;
  sources: SessionSource[];
}

export interface SessionSourcesResult {
  revision: number;
  sources: SessionSource[];
}

export interface SessionSourceUpsertResult {
  revision: number;
  source: SessionSource;
  change: 'created' | 'updated' | 'unchanged';
}

export interface SessionSourceRemoveResult {
  revision: number;
  removed: boolean;
}

// 【補足】このモジュール固有のエラー。code で種類を区別する:
// - invalid_source: 入力や保存データの検証失敗
// - source_limit_reached: 1 セッションあたり 200 件の上限超過
// - source_persistence_unavailable: 読み込み/書き込みができない
// コンストラクタ引数の `readonly code` はパラメータプロパティ（宣言と代入を兼ねる TS 構文）。
export class SessionSourceError extends Error {
  constructor(
    readonly code:
      | 'invalid_source'
      | 'source_limit_reached'
      | 'source_persistence_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'SessionSourceError';
  }
}

// 【補足】常に例外を投げるヘルパー。戻り値型 `never` は「正常に戻らない」ことを表すので、
// `return invalid(...)` と書けば任意の戻り値型の関数内で型エラーにならない。
const invalid = (message: string): never => {
  throw new SessionSourceError('invalid_source', message);
};

// 【補足】value がプレーンなオブジェクトであり、かつ fields 以外のキーを持たないことを検証する
// （未知フィールドは拒否する厳格なホワイトリスト方式）。
function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalid('Source must be an object');
  }
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    return invalid('Unknown source field');
  }
  return value as Record<string, unknown>;
}

// 【補足】文字列フィールドの検証。制御文字（\p{Cc}）と書式文字（\p{Cf}、ゼロ幅文字や
// 双方向制御文字など）を含むものは拒否する。empty=true なら空文字を許可、trim=false なら
// 前後空白を除去しない（パスや ID はそのまま比較するため）。limit は UTF-16 単位の長さ。
function text(
  value: unknown,
  field: string,
  limit: number,
  empty = false,
  trim = true,
): string {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value)) {
    return invalid(`Invalid ${field}`);
  }
  const normalized = trim ? value.trim() : value;
  if ((!empty && !normalized) || normalized.length > limit) {
    return invalid(`Invalid ${field} length (maximum ${limit})`);
  }
  return normalized;
}

// 【補足】外部入力（ACP 経由のクライアント要求や保存済みデータ）を SessionSourceInput に
// 検証・正規化する。不正なら SessionSourceError('invalid_source') を投げる。
// locator 種別ごとの処理:
// 1. workspace_file: `\` を `/` に統一 → 絶対パス・ドライブレター（C: 等）を拒否 →
//    `.` と空要素を除去し `..` を解決（ルートより上に出たら拒否）→ 正規化した相対パスにする。
//    パストラバーサル（../ でワークスペース外を指す攻撃）を防ぐためのもの。
// 2. attachment: ID 文字列をそのまま（trim せず）検証。
// 3. url: URL として解析し、http/https のみ・ホスト名必須・認証情報（user:pass@）なしに限定。
//    正規化後（parsed.href）の長さも再チェックする。
// 呼び出し元: SessionSourceService.upsert() と parseSessionSourcesSnapshot()。
export function validateSessionSourceInput(value: unknown): SessionSourceInput {
  const input = object(value, ['title', 'description', 'locator']);
  const title = text(input['title'], 'title', 200);
  const description =
    input['description'] === undefined
      ? undefined
      : text(input['description'], 'description', 1000, true);
  const raw = object(input['locator'], [
    'type',
    'workspacePath',
    'attachmentId',
    'url',
  ]);
  let locator: SessionSourceLocator;
  switch (raw['type']) {
    case 'workspace_file': {
      object(raw, ['type', 'workspacePath']);
      const sourcePath = text(
        raw['workspacePath'],
        'workspacePath',
        500,
        false,
        false,
      ).replaceAll('\\', '/');
      if (sourcePath.startsWith('/') || /^[a-z]:/iu.test(sourcePath)) {
        return invalid('Workspace path must be relative');
      }
      const segments: string[] = [];
      for (const segment of sourcePath.split('/')) {
        if (!segment || segment === '.') continue;
        if (segment === '..') {
          if (!segments.length)
            return invalid('Workspace path escapes its root');
          segments.pop();
        } else {
          segments.push(segment);
        }
      }
      if (!segments.length)
        return invalid('Workspace path must identify a file');
      locator = { type: 'workspace_file', workspacePath: segments.join('/') };
      break;
    }
    case 'attachment':
      object(raw, ['type', 'attachmentId']);
      locator = {
        type: 'attachment',
        attachmentId: text(
          raw['attachmentId'],
          'attachmentId',
          200,
          false,
          false,
        ),
      };
      break;
    case 'url': {
      object(raw, ['type', 'url']);
      const maxUrlLength = 2048;
      const url = text(raw['url'], 'url', maxUrlLength);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return invalid('Invalid source URL');
      }
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        !parsed.hostname ||
        parsed.username ||
        parsed.password
      ) {
        return invalid('Source URL must be HTTP(S) without credentials');
      }
      if (parsed.href.length > maxUrlLength) {
        return invalid(
          `Source URL is too long (maximum ${maxUrlLength} characters after normalization)`,
        );
      }
      locator = { type: 'url', url: parsed.href };
      break;
    }
    default:
      return invalid('Unknown source locator type');
  }
  return {
    title,
    locator,
    ...(description !== undefined ? { description } : {}),
  };
}

// 【補足】ソース ID を (セッション ID, locator, workspaceCwd) の SHA-256 ハッシュとして決定的に作る。
// 同じセッションで同じ対象を登録し直すと同じ ID になる（重複登録の防止・更新判定に使う）。
// セッション ID を含むので、フォーク先セッションにコピーした際は別 ID になる（copyFrom 参照）。
export function sessionSourceId(
  sessionId: string,
  locator: SessionSourceLocator,
  workspaceCwd?: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([sessionId, locator, workspaceCwd ?? null]))
    .digest('hex');
}

// 【補足】作成日時の新しい順、同時刻なら id 昇順に並べる（sort は配列をその場で書き換える）。
function ordered(sources: SessionSource[]): SessionSource[] {
  return sources.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
  );
}

// 【補足】保存済みスナップショット（unknown）を厳格に検証して SessionSourcesSnapshot に戻す。
// 各ソースについて次をすべて満たさなければ invalid_source を投げる:
// - 入力として妥当（validateSessionSourceInput を再実行）
// - workspace_file なら workspaceCwd が正規化済みの絶対パス、それ以外なら workspaceCwd なし
// - 保存された id が再計算した id と一致し、重複しない（改ざん・別セッションのデータ混入の検出）
// - kind が locator と整合、日時が正規の ISO 8601 で updatedAt >= createdAt
// - title/description が正規化後の値と一致（trim 等が済んだ値しか保存されていないはず）
// 呼び出し元: restoreSessionSources() と SessionSourceService.commit()（書き込み前の自己検証）。
export function parseSessionSourcesSnapshot(
  value: unknown,
  sessionId: string,
): SessionSourcesSnapshot {
  const raw = object(value, ['version', 'revision', 'sources']);
  if (
    raw['version'] !== 1 ||
    !Number.isSafeInteger(raw['revision']) ||
    (raw['revision'] as number) < 0 ||
    !Array.isArray(raw['sources']) ||
    raw['sources'].length > 200
  ) {
    return invalid('Unsupported or malformed sources snapshot');
  }
  const ids = new Set<string>();
  const sources = raw['sources'].map((value: unknown) => {
    const source = object(value, [
      'id',
      'kind',
      'workspaceCwd',
      'createdAt',
      'updatedAt',
      'title',
      'description',
      'locator',
    ]);
    const input = validateSessionSourceInput({
      title: source['title'],
      locator: source['locator'],
      ...(source['description'] !== undefined
        ? { description: source['description'] }
        : {}),
    });
    const workspaceCwd = source['workspaceCwd'];
    if (
      input.locator.type === 'workspace_file'
        ? typeof workspaceCwd !== 'string' ||
          !path.isAbsolute(workspaceCwd) ||
          path.normalize(workspaceCwd) !== workspaceCwd
        : workspaceCwd !== undefined
    ) {
      return invalid('Invalid source workspace binding');
    }
    const id = sessionSourceId(
      sessionId,
      input.locator,
      workspaceCwd as string | undefined,
    );
    const kind = input.locator.type === 'url' ? 'link' : 'file';
    const createdAt = source['createdAt'];
    const updatedAt = source['updatedAt'];
    // 【補足】`value is string` はユーザー定義型ガード。true を返した後の分岐では value が
    // string 型として扱われる。toISOString() で往復して同一になる文字列だけを正規の日時とみなす。
    const isTimestamp = (value: unknown): value is string =>
      typeof value === 'string' &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value;
    if (
      source['id'] !== id ||
      ids.has(id) ||
      source['kind'] !== kind ||
      !isTimestamp(createdAt) ||
      !isTimestamp(updatedAt) ||
      updatedAt < createdAt ||
      source['title'] !== input.title ||
      source['description'] !== input.description
    ) {
      return invalid('Invalid stored source');
    }
    ids.add(id);
    return {
      ...input,
      id,
      kind,
      ...(typeof workspaceCwd === 'string' ? { workspaceCwd } : {}),
      createdAt,
      updatedAt,
    } satisfies SessionSource;
  });
  return {
    version: 1,
    revision: raw['revision'] as number,
    sources: ordered(sources),
  };
}

// 【補足】復元結果。スナップショットが無ければ空オブジェクト、壊れていれば
// sourcesUnavailable: true（このときサービスは操作を拒否する）。`true` はリテラル型。
export interface SessionSourcesRestoreState {
  sourcesSnapshot?: SessionSourcesSnapshot;
  sourcesUnavailable?: true;
}

// 【補足】トランスクリプトのレコード列から最後の `session_sources_snapshot` を探して復元する。
// 毎回スナップショット全体を追記する方式なので、最後の 1 件だけが現在の状態を表す。
// findLast は配列を末尾から検索する（ES2023）。
// 呼び出し元: sessionService.ts（readSessionSources 等）、session-transcript-reader.ts。
export function restoreSessionSources(
  records: ReadonlyArray<{
    type?: unknown;
    subtype?: unknown;
    systemPayload?: unknown;
  }>,
  sessionId: string,
): SessionSourcesRestoreState {
  const latest = records.findLast(
    (record) =>
      record.type === 'system' && record.subtype === 'session_sources_snapshot',
  );
  if (!latest) return {};
  try {
    return {
      sourcesSnapshot: parseSessionSourcesSnapshot(
        latest.systemPayload,
        sessionId,
      ),
    };
  } catch {
    return { sourcesUnavailable: true };
  }
}

// 【補足】1 セッション分のソース一覧を操作するサービス。永続化の詳細は options で注入される
// （依存性注入。packages/cli/src/acp-integration/acpAgent.ts の bindSessionSourceService() が
// load=トランスクリプトから復元、persist=スナップショット追記、notify=クライアントへの
// `qwen/notify/session/sources-changed` 通知、として配線している）。
// 初回操作時に遅延ロード（lazy load）し、すべての操作を serial() で直列化する。
export class SessionSourceService {
  private snapshot: SessionSourcesSnapshot = {
    version: 1,
    revision: 0,
    sources: [],
  };
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      sessionId: string;
      workspaceCwd: () => string;
      load: () => Promise<SessionSourcesRestoreState>;
      persist: (snapshot: SessionSourcesSnapshot) => Promise<void>;
      notify?: (revision: number) => Promise<void>;
    },
  ) {}

  // 【補足】Promise チェーンによる直列化（簡易な非同期ミューテックス）。
  // 1. 前の操作（this.queue）の完了を待ってから実行する。
  // 2. 未ロードならまず load() で復元。失敗・破損時は source_persistence_unavailable を投げる。
  // 3. operation() を実行し、その結果を呼び出し元へ返す。
  // 4. queue には失敗を握りつぶした Promise を入れるので、1 つの失敗が後続操作を巻き込まない。
  // JS はシングルスレッドだが await をまたぐと操作が交互に進みうるため、この直列化が必要。
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      if (!this.loaded) {
        let restored: SessionSourcesRestoreState;
        try {
          restored = await this.options.load();
        } catch {
          throw new SessionSourceError(
            'source_persistence_unavailable',
            'Stored sources could not be loaded',
          );
        }
        if (restored.sourcesUnavailable)
          throw new SessionSourceError(
            'source_persistence_unavailable',
            'Stored sources are unavailable',
          );
        this.snapshot = restored.sourcesSnapshot ?? {
          version: 1,
          revision: 0,
          sources: [],
        };
        this.loaded = true;
      }
      return operation();
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  // 【補足】新しいソース一覧を revision+1 のスナップショットとして確定する。
  // 書き込み前に parseSessionSourcesSnapshot で自己検証し、persist() 失敗時は loaded=false に
  // 戻して次回操作で再ロードさせる（メモリ上の状態とディスクがずれないように）。
  // 成功後の notify は `void` で待たずに投げっぱなしにし、失敗も無視する（通知は補助的なため）。
  private async commit(sources: SessionSource[]): Promise<void> {
    const next = parseSessionSourcesSnapshot(
      { version: 1, revision: this.snapshot.revision + 1, sources },
      this.options.sessionId,
    );
    try {
      await this.options.persist(next);
    } catch {
      this.loaded = false;
      throw new SessionSourceError(
        'source_persistence_unavailable',
        'Source metadata could not be persisted',
      );
    }
    this.snapshot = next;
    void Promise.resolve()
      .then(() => this.options.notify?.(next.revision))
      .catch(() => undefined);
  }

  // 【補足】現在の一覧を返す。structuredClone で深いコピーを返し、呼び出し側が内部状態を
  // 書き換えられないようにしている。
  list(): Promise<SessionSourcesResult> {
    return this.serial(async () =>
      structuredClone({
        revision: this.snapshot.revision,
        sources: this.snapshot.sources,
      }),
    );
  }

  // 【補足】ソースを追加または更新する（upsert = update or insert）。
  // 1. 入力を検証し、workspace_file なら現在のワークスペースルートを workspaceCwd として束縛。
  // 2. id を算出し既存を検索。description 省略時は既存の description を引き継ぐ。
  // 3. title/description が同じなら書き込まず 'unchanged' を返す。
  // 4. 新規かつ既に 200 件なら source_limit_reached。
  // 5. createdAt は既存値を維持、updatedAt は現在時刻にして commit。
  upsert(value: unknown): Promise<SessionSourceUpsertResult> {
    return this.serial(async () => {
      const input = validateSessionSourceInput(value);
      const workspaceCwd =
        input.locator.type === 'workspace_file'
          ? path.resolve(this.options.workspaceCwd())
          : undefined;
      const id = sessionSourceId(
        this.options.sessionId,
        input.locator,
        workspaceCwd,
      );
      const previous = this.snapshot.sources.find((source) => source.id === id);
      const description = input.description ?? previous?.description;
      if (
        previous &&
        previous.title === input.title &&
        previous.description === description
      ) {
        return {
          revision: this.snapshot.revision,
          source: structuredClone(previous),
          change: 'unchanged',
        };
      }
      if (!previous && this.snapshot.sources.length >= 200)
        throw new SessionSourceError(
          'source_limit_reached',
          'A session can contain at most 200 sources',
        );
      const now = new Date().toISOString();
      const source: SessionSource = {
        ...input,
        ...(description !== undefined ? { description } : {}),
        id,
        kind: input.locator.type === 'url' ? 'link' : 'file',
        ...(workspaceCwd ? { workspaceCwd } : {}),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
      };
      await this.commit([
        ...this.snapshot.sources.filter((item) => item.id !== id),
        source,
      ]);
      return {
        revision: this.snapshot.revision,
        source: structuredClone(source),
        change: previous ? 'updated' : 'created',
      };
    });
  }

  // 【補足】id で削除する。該当が無ければ書き込まずに removed: false を返す。
  remove(sourceId: string): Promise<SessionSourceRemoveResult> {
    return this.serial(async () => {
      const sources = this.snapshot.sources.filter(
        (source) => source.id !== sourceId,
      );
      const removed = sources.length !== this.snapshot.sources.length;
      if (removed) await this.commit(sources);
      return { revision: this.snapshot.revision, removed };
    });
  }

  // 【補足】別セッション（フォーク元）のソースをこのセッションへコピーする。
  // 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（フォーク先へのソースコピー処理）。
  // 添付 ID が attachmentIds に含まれない添付ソースと、workspaceCwd が現在のワークスペースと
  // 異なるファイルソースはコピーできないので警告に回す。コピーするものは id をこのセッション用に
  // 再計算する。commit には copied だけを渡すため、既存ソースは置き換えられる
  // （【推測】コピー先は新しいフォークで、ソースが空である前提）。
  copyFrom(
    sources: SessionSource[],
    attachmentIds: string[],
  ): Promise<{ warnings: string[] }> {
    return this.serial(async () => {
      const warnings: string[] = [];
      const cwd = path.resolve(this.options.workspaceCwd());
      const copied = sources.flatMap((source) => {
        if (
          (source.locator.type === 'attachment' &&
            !attachmentIds.includes(source.locator.attachmentId)) ||
          (source.locator.type === 'workspace_file' &&
            source.workspaceCwd !== cwd)
        ) {
          warnings.push(
            `Source ${source.id} was not copied because its resource could not be mapped`,
          );
          return [];
        }
        return [
          {
            ...source,
            id: sessionSourceId(
              this.options.sessionId,
              source.locator,
              source.workspaceCwd,
            ),
          },
        ];
      });
      if (copied.length) await this.commit(copied);
      return { warnings };
    });
  }
}
