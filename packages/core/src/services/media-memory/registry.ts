/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション内だけで有効な「メディアハンドル（resourceId）」と
// 永続的な識別子（fileVersionId など）の対応表を管理する。モデルには内部 ID を見せず、
// 推測不能なハンドル（またはモデルが既に読んだローカルファイルの絶対パス）だけを渡すことで、
// 権限のないファイルを参照させないためのセキュリティ境界になる。
// インスタンスは CLI セッションごとに 1 つ（Config.getOmniMediaResourceRegistry()）。
// 主な利用箇所: packages/core/src/omni/recall-media-memory-tool.ts、omni/policy/model-access.ts、
// omni/gc.ts（activeFileRefs を GC のルートとして使う）、recall.ts（resolveBindings）。
import { randomBytes } from 'node:crypto';
import type { OmniModality } from '../../omni/recognition.js';
import type { MediaFileId, MediaFileVersionId } from './types.js';

/**
 * One session-scoped binding between a persistent memory identity and the
 * reference the model is allowed to see (M §5.2): recall rebinds a
 * persistent `fileVersionId` into the session registry and returns the
 * `resourceId`; the model passes that reference to media-policy tools, and
 * the harness resolves it back to a real locator at execution time. The
 * model-visible reference is the opaque handle for path-less media, or the
 * absolute path for a model-visible local file (see `formatResourcePathText`).
 *
 * 日本語
 * 永続的なメモリ識別子と、モデルが見てよい参照との、セッション単位の対応付け 1 件（M §5.2）。
 * リコールは永続 `fileVersionId` をセッションレジストリに再バインドして `resourceId` を返し、
 * モデルはその参照をメディアポリシーのツールに渡し、ハーネスは実行時にそれを実際のロケーターへ
 * 解決し直す。モデルから見える参照は、パスを持たないメディアなら不透明なハンドル、モデルから見える
 * ローカルファイルなら絶対パスとなる（`formatResourcePathText` を参照）。
 */
export interface MediaResourceBinding {
  /** Opaque session handle. For a path-less source (tool/URL/recall media)
   * this is the ONLY identity the model sees; for a model-visible LOCAL
   * source the annotation surfaces `fileRef` (the absolute path) instead,
   * and recall reverses that path back to this handle (see
   * `formatResourcePathText` / `resolveMediaReference`).
   * （不透明なセッションハンドル。パスを持たないソース（ツール/URL/リコールのメディア）では
   * モデルが見る唯一の識別子。モデルから見えるローカルソースでは注記に代わりに `fileRef`（絶対パス）を
   * 出し、リコールはそのパスからこのハンドルを逆引きする。） */
  resourceId: string;
  fileId: MediaFileId;
  fileVersionId: MediaFileVersionId;
  rootFileId: MediaFileId;
  /** Harness-side locator (absolute local path or promoted object path).
   * Consumed when a tool call resolves resourceId → inputPath. For a
   * model-visible LOCAL source the annotation surfaces this path in place
   * of the handle (see `formatResourcePathText`); for path-less sources
   * (tool/URL/recall media) it is an internal object-store path and stays
   * off the model-visible payload (M §5.2/§15).
   * （ハーネス側のロケーター（ローカルの絶対パス、または昇格されたオブジェクトのパス）。ツール呼び出しで
   * resourceId → inputPath を解決するときに使う。モデルから見えるローカルソースでは注記がハンドルの代わりに
   * このパスを出す。パスを持たないソースでは内部のオブジェクトストアのパスであり、モデルに見える
   * ペイロードには出さない。） */
  fileRef: string;
  mediaType: OmniModality;
}

/**
 * Session-lifetime bidirectional binder: fileVersionId ↔ resourceId.
 * One instance per CLI session (hung off Config); bindings never persist
 * — a resourceId is only meaningful inside the session that minted it, so a
 * handle can never be replayed across sessions. (A model-visible local
 * source is additionally addressable by its absolute path, which recall
 * reverses back to the session handle via `resolveByFileRef`.)
 *
 * Binding is idempotent per version: re-recalling the same derivative in
 * one session returns the handle already issued, so the model can
 * correlate results across recall calls.
 *
 * 日本語
 * セッションの寿命の間だけ有効な双方向の対応表: fileVersionId ↔ resourceId。
 * CLI セッションごとに 1 インスタンス（Config にぶら下がる）。バインドは永続化しない —
 * resourceId はそれを発行したセッション内でしか意味を持たず、ハンドルを別セッションで再利用
 * （リプレイ）されることはない。（モデルから見えるローカルソースは、加えて絶対パスでも参照でき、
 * リコールは `resolveByFileRef` でそれをセッションハンドルに逆引きする。）
 *
 * バインドはバージョン単位で冪等である。同じセッション内で同じ派生物を再リコールすると発行済みの
 * ハンドルが返るので、モデルは複数回のリコール結果を相互に対応付けられる。
 */
export class MediaResourceRegistry {
  private readonly byResourceId = new Map<string, MediaResourceBinding>();
  private readonly byVersionId = new Map<
    MediaFileVersionId,
    MediaResourceBinding
  >();
  private counter = 0;

  /** Bind (or return the existing binding of) one file version. （ファイルバージョン 1 つをバインドする（既にあればその既存バインドを返す）。） */
  // 【補足】`Omit<T, 'resourceId'>` は T から resourceId を除いた型を作るユーティリティ型。
  // resourceId はこのメソッドが発行するので、呼び出し側は渡さない。
  bind(input: Omit<MediaResourceBinding, 'resourceId'>): MediaResourceBinding {
    const existing = this.byVersionId.get(input.fileVersionId);
    if (existing) {
      // Re-delivery of a version already bound this session (idempotent per
      // version). Refresh its position so `byVersionId` iteration order is
      // DELIVERY order, not first-mint order: after bytes at a path change
      // and later revert to a previously-seen version (git checkout, undo, a
      // regenerator reproducing old bytes), that version is re-delivered and
      // must become the one `resolveByFileRef` returns for the path — it is
      // what the model is now looking at. A Map preserves insertion order and
      // does not move a key on overwrite, so delete-then-set to move it last.
      //
      // 日本語
      // このセッションで既にバインド済みのバージョンの再配信（バージョン単位で冪等）。その位置を
      // 更新して、`byVersionId` の反復順を「最初に発行した順」ではなく「配信順」にする。あるパスの
      // バイト列が変わり、その後以前見たバージョンに戻った場合（git checkout、undo、古いバイト列を
      // 再生成するツール等）、そのバージョンが再配信され、`resolveByFileRef` がそのパスに対して返すものに
      // ならなければならない — それがモデルが今見ているものだから。Map は挿入順を保持し、上書きでは
      // キーを移動しないので、削除してから set し直して末尾に移す。
      this.byVersionId.delete(input.fileVersionId);
      this.byVersionId.set(input.fileVersionId, existing);
      return existing;
    }
    // Sequential prefix keeps handles readable in transcripts; the random
    // suffix stops the model from guessing handles it was never given.
    // 連番の接頭辞でトランスクリプト上のハンドルを読みやすくし、ランダムな接尾辞で、
    // モデルが渡されていないハンドルを推測できないようにする。
    // 【補足】例: media-3-9f1c2a7b（randomBytes(4) で 8 桁の 16 進数）。
    const resourceId = `media-${++this.counter}-${randomBytes(4).toString('hex')}`;
    const binding: MediaResourceBinding = { resourceId, ...input };
    this.byResourceId.set(resourceId, binding);
    this.byVersionId.set(input.fileVersionId, binding);
    return binding;
  }

  /** Resolve a model-supplied handle. Undefined = never issued in this
   * session (an unauthorized or fabricated id — callers must reject).
   * （モデルが渡したハンドルを解決する。undefined はこのセッションで発行されていないこと
   * （権限のない、または捏造された id — 呼び出し側は拒否しなければならない）を意味する。） */
  resolve(resourceId: string): MediaResourceBinding | undefined {
    return this.byResourceId.get(resourceId);
  }

  /** Look up the binding already issued for a version, if any. （あるバージョンに対して発行済みのバインドがあれば返す。） */
  resolveVersion(
    fileVersionId: MediaFileVersionId,
  ): MediaResourceBinding | undefined {
    return this.byVersionId.get(fileVersionId);
  }

  /** Look up a binding by its harness-side locator. Lets collection paths
   * that only hold a resolved `inputPath` (a gated model call, where the
   * gate already turned the handle back into a path) recover the memory
   * identity without re-hashing the file, and lets recall reverse a
   * path-form annotation back to its handle.
   *
   * When the same locator has been bound more than once this session (the
   * same file re-read after its bytes changed, minting a distinct version),
   * the LATEST-DELIVERED binding wins: a path names "the file at this path",
   * and the most recently delivered version is the one the model is
   * currently looking at — including after a revert to previously-seen bytes,
   * because `bind` refreshes a re-delivered version's position. A path cannot
   * name an older version — that ambiguity is the price of showing the path
   * instead of the version-specific handle, and two path annotations for two
   * versions in ONE request collapse to the latest.
   *
   * 日本語
   * ハーネス側のロケーターでバインドを検索する。解決済みの `inputPath` しか持たない収集経路
   * （ゲートが既にハンドルをパスに戻した、ゲート付きモデル呼び出し）がファイルを再ハッシュせずに
   * メモリ上の識別子を取り戻せるようにし、またリコールがパス形式の注記をハンドルに逆引きできるようにする。
   *
   * 同じロケーターがこのセッションで複数回バインドされた場合（バイト列が変わった後に同じファイルを
   * 再読込し、別バージョンが発行された場合）は「最後に配信された」バインドが勝つ。パスは
   * 「そのパスにあるファイル」を指し、最も新しく配信されたバージョンがモデルが現在見ているものだから
   * である — 以前見たバイト列に戻った場合も、`bind` が再配信バージョンの位置を更新するので同様。
   * パスで古いバージョンを指すことはできない。これはバージョン固有のハンドルの代わりにパスを見せる
   * ことの代償であり、1 回のリクエスト内の 2 バージョン分のパス注記は最新のものに集約される。 */
  resolveByFileRef(fileRef: string): MediaResourceBinding | undefined {
    let latest: MediaResourceBinding | undefined;
    // `bind` keeps byVersionId in delivery order (re-delivery moves a version
    // last), so the last match is the most recently delivered.
    // `bind` は byVersionId を配信順に保つ（再配信でバージョンを末尾に移す）ので、
    // 最後に一致したものが最も新しく配信されたものになる。
    for (const binding of this.byVersionId.values()) {
      if (binding.fileRef === fileRef) latest = binding;
    }
    return latest;
  }

  /** Every locator this session currently has a handle for. GC treats
   * these as roots alongside the memory snapshot: a resource delivered
   * THIS turn may be bound here before its memory commit lands, and the
   * sweep must not win that race.
   * （このセッションが現在ハンドルを持っているすべてのロケーター。GC はメモリのスナップショットと
   * 並んでこれらをルートとして扱う。このターンで配信されたリソースは、メモリへのコミットが完了する前に
   * ここでバインドされていることがあり、掃除処理がその競合に勝って削除してはならない。） */
  activeFileRefs(): string[] {
    const refs = new Set<string>();
    for (const binding of this.byVersionId.values()) {
      refs.add(binding.fileRef);
    }
    return [...refs];
  }
}

/** Structural view of the Config accessor (same pattern as
 * `OmniMemoryConfigView`): a config without the accessor — stub configs,
 * embedders skipping initialize — reads as "no session registry".
 * （Config のアクセサーの構造的なビュー（`OmniMemoryConfigView` と同じパターン）。アクセサーを持たない
 * Config — スタブ設定や initialize を省略する組み込み利用者 — は「セッションレジストリなし」として扱う。） */
export interface OmniMediaRegistryView {
  getOmniMediaResourceRegistry?: () => MediaResourceRegistry;
}

/**
 * Resolve one model-supplied media reference to its session binding, or
 * undefined when it matches nothing this session issued. Accepts either
 * annotation form the model may echo back (M §5.2):
 *
 *  - the opaque `media-<n>-<hex>` HANDLE (path-less media), matched verbatim;
 *  - the absolute PATH shown for a model-visible local file. The path form
 *    rides VERBATIM under its own `【媒体路径】` marker (never escaped), so the
 *    string the model echoes is byte-for-byte the `fileRef` the registry
 *    stores — an exact match, with no unescaping step to reorder or collide
 *    (a `\`- or `：`-bearing POSIX name resolves to its own binding, never a
 *    de-escaped sibling's).
 *
 * Shared by the active recall gate (`resolveBindings`) and the media-policy
 * call gate so both surfaces accept whichever form the annotation displayed.
 *
 * 日本語
 * モデルが渡したメディア参照 1 つをセッションのバインドに解決する。このセッションで発行したものに
 * 一致しなければ undefined。モデルが送り返しうる注記の 2 つの形式のどちらも受け付ける（M §5.2）:
 *
 *  - 不透明な `media-<n>-<hex>` ハンドル（パスを持たないメディア）。そのまま完全一致で照合する。
 *  - モデルから見えるローカルファイルに表示した絶対パス。パス形式は専用の `【媒体路径】` マーカーの
 *    下にそのまま（エスケープせずに）載るので、モデルが送り返す文字列はレジストリが保持する `fileRef`
 *    とバイト単位で同一になる — 完全一致であり、順序を乱したり衝突したりするアンエスケープ処理は無い
 *    （`\` や `：` を含む POSIX のファイル名も、エスケープを外した別名ではなく自分自身のバインドに解決される）。
 *
 * アクティブリコールのゲート（`resolveBindings`）とメディアポリシー呼び出しのゲートで共有し、
 * どちらの入口も注記が表示した形式を受け付けられるようにする。
 * 【補足】`Pick<T, 'a' | 'b'>` は T から指定メソッドだけを抜き出した型。テストで簡易なスタブを渡しやすくなる。
 */
export function resolveMediaReference(
  registry: Pick<MediaResourceRegistry, 'resolve' | 'resolveByFileRef'>,
  reference: string,
): MediaResourceBinding | undefined {
  return registry.resolve(reference) ?? registry.resolveByFileRef(reference);
}
