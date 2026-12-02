/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Serve-side adapter that satisfies `@qwen-code/acp-bridge`'s
 * `BridgeFileSystem` interface by routing delegated ACP `writeTextFile` /
 * `readTextFile` requests through the `WorkspaceFileSystem`. Production
 * `qwen serve` keeps text reads in the same-host child and delegates final ACP
 * `writeTextFile` content writes through this adapter. A daemon-owned adapter
 * may opt into the narrow same-host built-in-tool write route; the default
 * remains workspace-scoped. The read path remains a fail-closed boundary for
 * unexpected or capability-violating delegated reads.
 *
 * The adapter is a thin translation layer:
 *   - ACP request → `WorkspaceFileSystem.resolve(path, intent)` to
 *     materialize the `ResolvedPath` brand
 *   - For writes: `wfs.writeTextOverwrite(resolved, content)` — the
 *     primitive that does atomic temp+rename with target-mode
 *     preservation (existing `0o600` survives the edit; new files
 *     default to `0o600`, or follow the daemon umask under the
 *     factory's `'system'` new-file mode policy — see
 *     `QWEN_SERVE_NEW_FILE_MODE`). Picked over `wfs.writeText` (no
 *     mode handling, non-atomic) and over `wfs.writeTextAtomic` (whose
 *     `expectedHash` CAS gate doesn't map to ACP's hash-less
 *     `WriteTextFileRequest` wire shape).
 *   - For reads: `wfs.readText(resolved, { line, limit })` (the read
 *     path enforces size caps + line/limit windowing + audit)
 *   - Error propagation is by reference — `FsError` (the boundary-error
 *     type, carrying a discriminator on `.kind`:
 *     `untrusted_workspace` / `symlink_escape` / `file_too_large` /
 *     etc.) is thrown unchanged through `BridgeClient`'s ACP
 *     `writeTextFile` / `readTextFile` handlers and serialized to the
 *     agent via the existing ACP error envelope. The classifier in
 *     `@qwen-code/acp-bridge`'s `mapDomainErrorToErrorKind` does NOT
 *     translate `FsError.kind` to `ServeErrorKind` — it only checks
 *     `instanceof` / `.name` / `.code`. The `.kind` field rides
 *     through on the error object itself; downstream consumers
 *     reading the ACP error payload pick it up directly. HTTP route
 *     errors take the same shape (`sendFsError` in `cli/src/serve/fs/
 *     errors.ts` serializes the same `.kind`), so an SDK consumer
 *     handling either surface keys on `.kind` either way.
 *     Future: if `mapDomainErrorToErrorKind` should also map
 *     `FsError.kind`, it'd need cross-package imports (FsError lives
 *     in `cli/src/serve/fs`, classifier in `acp-bridge`) — handled
 *     as a separate scope.
 *
 * Tests for this adapter live alongside the bridge integration
 * suite — they verify both the happy path (ACP write/read hits
 * disk under the workspace) and the trust gate (`trustedWorkspace:
 * false` fsFactory makes ACP writes reject with the same posture
 * as HTTP `POST /file`).
 *
 * 日本語
 * `@qwen-code/acp-bridge` の `BridgeFileSystem` インターフェースを満たす serve 側の
 * アダプター。エージェントから委譲された ACP の `writeTextFile` / `readTextFile`
 * リクエストを `WorkspaceFileSystem` 経由で処理する。本番の `qwen serve` では、
 * テキストの読み込みは同一ホストの子プロセス内で行い、最終的な ACP `writeTextFile`
 * の内容書き込みをこのアダプター経由で委譲する。デーモンが所有するアダプターは、
 * 同一ホストの組み込みツール用の限定的な書き込み経路を明示的に有効にできるが、
 * 既定はワークスペース内に限定される。読み込み経路は、想定外のものや能力
 * （capability）に違反する委譲された読み込みに対して「失敗時は閉じる（fail-closed）」
 * 境界として残している。
 *
 * このアダプターは薄い変換層:
 *   - ACP リクエスト → `WorkspaceFileSystem.resolve(path, intent)` で
 *     `ResolvedPath` ブランド（検証済みパス）を得る
 *   - 書き込み: `wfs.writeTextOverwrite(resolved, content)` — 一時ファイル + rename による
 *     原子的な書き込みで、対象のパーミッションを保持する（既存の `0o600` は編集後も保たれ、
 *     新規ファイルは既定で `0o600`。ファクトリの新規ファイルモード方針が `'system'` なら
 *     デーモンの umask に従う。`QWEN_SERVE_NEW_FILE_MODE` 参照）。`wfs.writeText`
 *     （モード処理なし・非原子的）や `wfs.writeTextAtomic`（その `expectedHash` による
 *     CAS（比較交換）チェックが、ハッシュを持たない ACP の `WriteTextFileRequest` の
 *     形式に対応しない）ではなくこれを選んでいる。
 *   - 読み込み: `wfs.readText(resolved, { line, limit })`（読み込み経路がサイズ上限・
 *     行範囲の切り出し・監査を強制する）
 *   - エラーは参照のまま伝播する — `FsError`（境界エラーの型。`.kind` に識別子を持つ:
 *     `untrusted_workspace` / `symlink_escape` / `file_too_large` など）は
 *     `BridgeClient` の ACP `writeTextFile` / `readTextFile` ハンドラをそのまま通過し、
 *     既存の ACP エラーエンベロープでエージェントにシリアライズされる。
 *     `@qwen-code/acp-bridge` の分類器 `mapDomainErrorToErrorKind` は `FsError.kind` を
 *     `ServeErrorKind` に変換「しない」（`instanceof` / `.name` / `.code` だけを見る）。
 *     `.kind` フィールドはエラーオブジェクト自体に乗って運ばれ、ACP エラーペイロードを
 *     読む下流の利用者が直接拾う。HTTP ルートのエラーも同じ形（`cli/src/serve/fs/errors.ts`
 *     の `sendFsError` が同じ `.kind` をシリアライズする）なので、SDK 利用者はどちらの
 *     経路でも `.kind` をキーに処理できる。
 *     今後: `mapDomainErrorToErrorKind` でも `FsError.kind` を写像すべきなら、パッケージを
 *     またぐ import が必要になる（FsError は `cli/src/serve/fs`、分類器は `acp-bridge`）
 *     ため、別のスコープで扱う。
 *
 * このアダプターのテストはブリッジ統合テストのスイートと一緒にあり、正常系
 * （ACP の書き込み・読み込みがワークスペース配下のディスクに届く）と信頼ゲート
 * （`trustedWorkspace: false` の fsFactory では、ACP の書き込みが HTTP `POST /file`
 * と同じ方針で拒否される）の両方を検証している。
 */

// 【補足】このファイルの役割: エージェント（ACP 子プロセス）からのファイル読み書き要求を、
// デーモンの WorkspaceFileSystem（パス検証・信頼チェック・監査付きの FS 層、
// ./fs/workspace-file-system.ts）に橋渡しする。
// 呼び出し元: run-qwen-serve.ts / server.ts でブリッジ生成時に
// `fileSystem: createBridgeFileSystemAdapter(fsFactory, {...})` として渡される。
// Java でいえば、外部インターフェースを内部サービスに合わせる Adapter パターン。

import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import type { BridgeFileSystem } from '@qwen-code/acp-bridge';
import { parseToolWriteOriginMeta } from '@qwen-code/qwen-code-core/toolWriteOrigin';
import type {
  WorkspaceFileSystemFactory,
  RequestContext,
  SameHostToolTextWriteRequest,
} from './fs/workspace-file-system.js';

/** Route label used in audit events for ACP-triggered fs operations. （ACP 起因の fs 操作に対し、監査イベントで使うルート名ラベル） */
const ACP_WRITE_ROUTE = 'ACP writeTextFile';
const ACP_READ_ROUTE = 'ACP readTextFile';

interface BridgeFileSystemAdapterOptions {
  /** Same-host daemon wiring only; generic adapters must leave this disabled. （同一ホストのデーモン配線専用。汎用アダプターでは無効のままにすること） */
  // 【補足】true にすると、組み込みツール由来の書き込み（_meta に tool write origin が
  // あるもの）に限り、ワークスペース外への書き込みを writeSameHostToolText 経由で許す。
  allowSameHostToolWritesOutsideWorkspace?: boolean;
}

/**
 * Build the per-tick `RequestContext` the `WorkspaceFileSystemFactory`
 * needs. ACP fs calls always carry a `sessionId`; `originatorClientId`
 * is intentionally NOT set here because the agent (not an HTTP
 * client) initiated the call — the audit record's `route` field is
 * what marks it as agent-sourced. SDK consumers reading the audit
 * stream can `switch` on `route` to distinguish HTTP route fs from
 * agent fs.
 *
 * 日本語
 * `WorkspaceFileSystemFactory` が必要とする呼び出しごとの `RequestContext` を組み立てる。
 * ACP の fs 呼び出しは常に `sessionId` を持つ。`originatorClientId` は意図的に
 * 設定しない。呼び出しを開始したのは HTTP クライアントではなくエージェントであり、
 * 監査レコードの `route` フィールドがエージェント由来であることを示すため。
 * 監査ストリームを読む SDK 利用者は `route` で `switch` すれば、HTTP ルート経由の fs と
 * エージェントの fs を区別できる。
 */
function buildAuditContext(
  params: { sessionId?: string },
  route: string,
): RequestContext {
  return {
    route,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  };
}

/**
 * Adapter factory. Pass the existing `WorkspaceFileSystemFactory`
 * (the same instance `createServeApp` / `runQwenServe` build for
 * HTTP fs routes) — delegated operations share the same `fsAuditEmit` channel
 * + trust gate snapshot.
 *
 * 日本語
 * アダプターのファクトリ関数。既存の `WorkspaceFileSystemFactory`（`createServeApp` /
 * `runQwenServe` が HTTP の fs ルート用に作るのと同じインスタンス）を渡すこと。
 * 委譲された操作も同じ `fsAuditEmit` チャネルと信頼ゲートのスナップショットを共有する。
 */
export function createBridgeFileSystemAdapter(
  factory: WorkspaceFileSystemFactory,
  options: BridgeFileSystemAdapterOptions = {},
): BridgeFileSystem {
  // 【補足】クラスではなくオブジェクトリテラルでインターフェースを実装して返す
  // （TypeScript は構造的型付けなので、メソッドの形が合えば BridgeFileSystem として扱える）。
  return {
    async writeText(
      params: WriteTextFileRequest,
    ): Promise<WriteTextFileResponse> {
      const ctx = buildAuditContext(params, ACP_WRITE_ROUTE);
      // 【補足】3 条件がすべて揃ったときだけ同一ホスト用の特別な書き込み経路を使う:
      // オプションで許可済み・リクエストが組み込みツール由来・ファクトリが対応している。
      // それ以外は通常どおりワークスペース内に限定した resolve → 上書き書き込み。
      if (
        options.allowSameHostToolWritesOutsideWorkspace === true &&
        parseToolWriteOriginMeta(params._meta) !== undefined &&
        factory.writeSameHostToolText !== undefined
      ) {
        await factory.writeSameHostToolText(ctx, {
          path: params.path,
          content: params.content,
          ...sanitizeWriteMeta(params._meta),
        });
        return {};
      }
      const wfs = factory.forRequest(ctx);
      const resolved = await wfs.resolve(params.path, 'write');
      await wfs.writeTextOverwrite(resolved, params.content);
      return {};
    },

    async readText(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
      const wfs = factory.forRequest(buildAuditContext(params, ACP_READ_ROUTE));
      const resolved = await wfs.resolve(params.path, 'read');
      // ACP `line` / `limit` are `number | null | undefined`; the
      // `readText` opts expect `number | undefined`. Drop nulls AND
      // undefineds so we only forward concrete numeric windows.
      //
      // Also drop non-positive `limit` (e.g. `-1`, `0`): the previous
      // inline `BridgeClient.readTextFile` proxy returned `{ content:
      // '' }` for `limit <= 0`, but the `readText` boundary applies
      // `slice(0, limit)` which returns "all lines except the last
      // |limit|" for negative limits — wrong content. Same for non-
      // positive `line` (1-based; <= 0 is meaningless and currently
      // rejected with parse_error). Drop both so the boundary falls back to
      // its `undefined` defaults (no windowing) — closest match to the
      // pre-PR empty-content posture without smuggling a `parse_error`
      // to agents that previously got `''`.
      //
      // 日本語
      // ACP の `line` / `limit` は `number | null | undefined` だが、`readText` のオプションは
      // `number | undefined` を期待する。null も undefined も落とし、具体的な数値の範囲指定
      // だけを転送する。
      //
      // 正でない `limit`（例: `-1`, `0`）も落とす。以前のインラインの
      // `BridgeClient.readTextFile` プロキシは `limit <= 0` に対して `{ content: '' }` を
      // 返していたが、`readText` の境界は `slice(0, limit)` を適用するので、負の limit では
      // 「最後の |limit| 行以外のすべて」が返り、内容が誤る。正でない `line`（1 始まりなので
      // 0 以下は無意味で、現状 parse_error で拒否される）も同様。両方を落とすことで境界は
      // `undefined` の既定値（範囲指定なし）にフォールバックする。これは、以前 `''` を
      // 受け取っていたエージェントに `parse_error` を持ち込まずに、PR 以前の空内容の
      // 振る舞いに最も近づける選択。
      const opts: { line?: number; limit?: number } = {};
      if (typeof params.line === 'number' && params.line > 0) {
        opts.line = params.line;
      }
      if (typeof params.limit === 'number' && params.limit > 0) {
        opts.limit = params.limit;
      }
      const { content } = await wfs.readText(resolved, opts);
      return { content };
    },
  };
}

// 【補足】ACP リクエストの `_meta`（任意の JSON）から、同一ホスト書き込みで使う
// 既知のフィールド（bom: boolean, encoding: string, lineEnding: 'lf' | 'crlf'）だけを
// 型を確認して取り出す。未知のキーや型違いは捨てる（信頼できない入力のホワイトリスト化）。
// 何も残らなければ meta 自体を付けない。
function sanitizeWriteMeta(
  meta: WriteTextFileRequest['_meta'],
): Pick<SameHostToolTextWriteRequest, 'meta'> {
  const sanitized: NonNullable<SameHostToolTextWriteRequest['meta']> = {};
  if (typeof meta?.['bom'] === 'boolean') {
    sanitized.bom = meta['bom'];
  }
  if (typeof meta?.['encoding'] === 'string') {
    sanitized.encoding = meta['encoding'];
  }
  if (meta?.['lineEnding'] === 'lf' || meta?.['lineEnding'] === 'crlf') {
    sanitized.lineEnding = meta['lineEnding'];
  }
  return Object.keys(sanitized).length > 0 ? { meta: sanitized } : {};
}
