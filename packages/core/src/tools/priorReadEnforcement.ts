/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { FileReadCache } from '../services/fileReadCache.js';
import { ToolErrorType } from './tool-error.js';
import { ToolNames } from './tool-names.js';

// 【補足】このファイルの役割:
// - 既存ファイルを書き換えるツール（Edit / WriteFile など）が「そのファイルをこのセッションで読んだか、
//   読んだ後に変更されていないか」をセッションの FileReadCache（services/fileReadCache.ts）で判定する。
//   モデルが中身を見ずに上書き（ブラインド書き込み）したり、古い内容を前提に編集したりするのを防ぐ安全装置。
// - 主な呼び出し元: packages/core/src/tools/edit.ts、packages/core/src/tools/write-file.ts、
//   packages/core/src/tools/shell.ts が checkPriorRead() を呼ぶ。notebook-edit.ts は類似の独自チェックを持ち、
//   ここから StructuredToolError を再 export 経由で使う。
// - 判定は例外ではなく構造化された結果（PriorReadDecision）で返し、呼び出し側がそれぞれの形に変換する。

// 【補足】tool-error.ts の StructuredToolError をこのモジュールからも import できるよう再 export している。
export { StructuredToolError } from './tool-error.js';

// 【補足】【注意: 実装との差異】直下の JSDoc は内容的には後述の `PriorReadDecision` 型の説明だが、
// 位置としては `StaleFileSnapshot` インターフェースに付いている。
/**
 * Result of checking whether a tool that mutates an existing file is
 * cleared to proceed based on the session FileReadCache.
 *
 *  - `ok: true` — the path is absent (creation), or prior-read evidence
 *    permits mutation. Normally the fingerprint still matches; an explicit
 *    stale recovery grant instead returns a snapshot and rejection for the
 *    caller to enforce its recovery contract before writing.
 *  - `ok: false` — the call must be rejected. `type` selects the
 *    error code; `rawMessage` is the model-facing prose; `displayMessage`
 *    is the short user-facing form.
 *
 * The decision is structured (rather than a `ToolResult` or thrown
 * error) so each caller can route it into the shape its surrounding
 * code expects — a `CalculatedEdit.error` from EditTool's
 * `calculateEdit`, a thrown error from `getConfirmationDetails`, or a
 * `ToolResult` from `execute`.
 *
 * 日本語
 * 既存ファイルを変更するツールが、セッションの FileReadCache に基づいて処理を進めてよいかを
 * 確認した結果。
 *
 *  - `ok: true` — パスが存在しない（新規作成）、または事前読み取りの証拠により変更が許される。
 *    通常はフィンガープリントがまだ一致している。明示的な stale 回復許可（stale recovery grant）の
 *    場合は代わりにスナップショットと拒否情報を返し、呼び出し元が書き込み前に自身の回復契約を
 *    強制できるようにする。
 *  - `ok: false` — 呼び出しを拒否しなければならない。`type` がエラーコードを選び、`rawMessage` は
 *    モデル向けの文章、`displayMessage` はユーザー向けの短い表示である。
 *
 * 判定を（`ToolResult` や throw されるエラーではなく）構造化して返すのは、各呼び出し元が周囲の
 * コードが期待する形 — EditTool の `calculateEdit` の `CalculatedEdit.error`、`getConfirmationDetails`
 * からの throw、`execute` からの `ToolResult` — に振り分けられるようにするためである。
 * 【補足】StaleFileSnapshot 自体は、stale 回復時に記録するディスク上ファイルの指紋
 * （デバイス番号・inode・更新時刻・サイズ）。後続の TOCTOU チェックでこれと一致するかを確かめる。
 */
export interface StaleFileSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
}

export interface PriorReadFailure {
  type: ToolErrorType;
  rawMessage: string;
  displayMessage: string;
}

// 【補足】以下 3 つは拒否メッセージを作るファクトリ関数:
// - makeStaleRejection: 読んだ後にファイルが変更された（mtime/サイズが変化）
// - makeReadBaselineRejection: stale 回復で書いた後、未読の内容が残っているので再読み込みが必要
// - makeSnapshotRejection: 準備時に記録したスナップショットとディスク上の状態が一致しない
function makeStaleRejection(
  filePath: string,
  verb: PriorReadVerb,
): PriorReadFailure {
  return {
    type: ToolErrorType.FILE_CHANGED_SINCE_READ,
    rawMessage:
      `File ${filePath} has been modified since you last read it ` +
      `(mtime or size changed). Re-read it with the ${ToolNames.READ_FILE} ` +
      `tool before ${verb} it to ensure your changes are based on current ` +
      `content.`,
    displayMessage: `file changed since last read; re-run ${ToolNames.READ_FILE} first.`,
  };
}

function makeReadBaselineRejection(
  filePath: string,
  verb: PriorReadVerb,
): PriorReadFailure {
  return {
    type: ToolErrorType.FILE_CHANGED_SINCE_READ,
    rawMessage:
      `A recovered edit preserved content in ${filePath} that has not been read. ` +
      `Refresh the Read baseline with the ${ToolNames.READ_FILE} tool ` +
      `before ${verb} it.`,
    displayMessage: `Read baseline needs refreshing after recovery; re-run ${ToolNames.READ_FILE} first.`,
  };
}

function makeSnapshotRejection(
  filePath: string,
  verb: PriorReadVerb,
): PriorReadFailure {
  return {
    type: ToolErrorType.FILE_CHANGED_SINCE_READ,
    rawMessage:
      `File ${filePath} no longer matches the snapshot captured when this ` +
      `change was prepared. Re-read it with the ${ToolNames.READ_FILE} tool ` +
      `before ${verb} it.`,
    displayMessage: `file changed since preparation; re-run ${ToolNames.READ_FILE} first.`,
  };
}

function matchesStaleSnapshot(
  stats: fs.Stats,
  snapshot: StaleFileSnapshot,
): boolean {
  return (
    stats.dev === snapshot.dev &&
    stats.ino === snapshot.ino &&
    stats.mtimeMs === snapshot.mtimeMs &&
    stats.size === snapshot.sizeBytes
  );
}

// 【補足】`ok` で判別するユニオン型。失敗側は `{ ok: false } & PriorReadFailure` という交差型
// （intersection type: 両方のプロパティを併せ持つ型）で表現している。
// 成功側の recoveredFromStale 等は stale 回復時のみ設定される。
export type PriorReadDecision =
  | {
      ok: true;
      recoveredFromStale?: true;
      staleSnapshot?: StaleFileSnapshot;
      staleRejection?: PriorReadFailure;
    }
  | ({ ok: false } & PriorReadFailure);

/**
 * Verb used in the user-facing prose ("editing" / "overwriting").
 * Kept as a parameter rather than baked into the tool because EditTool
 * and WriteFileTool word their messages slightly differently and we
 * do not want a future divergence to silently weaken the boundary.
 *
 * 日本語
 * ユーザー向け文章に使う動詞（"editing" / "overwriting"）。ツール側に埋め込まずパラメータにしているのは、
 * EditTool と WriteFileTool でメッセージの言い回しが少し異なり、将来の食い違いによって境界（安全チェック）が
 * 気付かぬうちに弱まるのを避けたいからである。
 */
export type PriorReadVerb = 'editing' | 'overwriting';

/**
 * Options for {@link checkPriorRead}.
 *
 *  - `expectExisting`: when true, an `ENOENT` from the stat call
 *    rejects with `FILE_CHANGED_SINCE_READ` instead of returning
 *    `ok: true`. Use this for the post-read and pre-write recheck
 *    calls — at those points the model has already committed to
 *    mutating an existing path, so a disappeared file is a stale-read
 *    drift, not a "the file genuinely never existed" disappearance
 *    race. The default (`expectExisting: false`) is the pre-read
 *    behaviour: ENOENT means "go ahead and create".
 *
 * **Do not re-introduce a `requireFullRead` option here.** PR #3932 added one
 * with the rationale that WriteFile's overwrite path needs more evidence than
 * Edit's `old_string`-matched in-place change; PR #4002 removed it
 * because the truncate-tool-output limit makes "fully read" an
 * impossible precondition on files larger than the limit, producing
 * the deadlock issue #3945 reported. The contract now matches Claude
 * Code's `readFileState`: any prior text read clears enforcement for both
 * tools while fresh. Edit may explicitly request stale recovery under its
 * separate authorization/matching contract; WriteFile never requests it.
 *
 * There is no built-in "stricter than this" mode. `fileReadCacheDisabled:
 * true` is the OPPOSITE — it bypasses the cache (and thus prior-read
 * enforcement) entirely, ceding the safety net to whatever
 * application-level overwrite-protection the operator wires up
 * (lockfiles, content hashing, atomic temp-file rename, etc.). Users
 * who want STRICTER built-in enforcement than the residual #2499 risk
 * accepts have no flag here today; file a feature request.
 *
 * See the docstring on {@link checkPriorRead} for the full rationale
 * and the residual #2499 risk it accepts.
 *
 * 日本語
 * {@link checkPriorRead} のオプション。
 *
 *  - `expectExisting`: true のとき、stat 呼び出しが `ENOENT` を返したら `ok: true` を返す代わりに
 *    `FILE_CHANGED_SINCE_READ` で拒否する。読み込み後・書き込み前の再チェックで使う — その時点では
 *    モデルは既存パスの変更を決めているので、ファイルが消えたのは「読み取りが古くなった」ずれであり、
 *    「そもそも存在しなかった」消失競合ではない。既定値（`expectExisting: false`）は読み込み前の挙動で、
 *    ENOENT は「新規作成してよい」を意味する。
 *
 * **ここに `requireFullRead` オプションを再導入しないこと。** PR #3932 は、WriteFile の上書き経路は
 * Edit の `old_string` 一致による部分変更より多くの証拠が必要だという理由でこれを追加したが、
 * PR #4002 で削除された。ツール出力の切り詰め上限があるため、上限より大きいファイルでは
 * 「全文を読んだ」は満たせない前提条件となり、issue #3945 で報告されたデッドロックを生んだからである。
 * 現在の契約は Claude Code の `readFileState` と一致する: 鮮度が保たれている間は、事前のテキスト読み取りが
 * 1 回でもあれば両ツールとも強制チェックを通過する。Edit は別個の認可/一致契約のもとで明示的に
 * stale 回復を要求できる。WriteFile は決して要求しない。
 *
 * 組み込みの「これより厳しい」モードは無い。`fileReadCacheDisabled: true` はその「逆」で、
 * キャッシュ（ひいては事前読み取り強制）を完全にバイパスし、安全網を運用者が用意する
 * アプリケーションレベルの上書き保護（ロックファイル、内容ハッシュ、一時ファイルのアトミックな rename など）
 * に委ねる。残存する #2499 のリスクを許容するより「厳しい」組み込み強制を望むユーザー向けのフラグは
 * 現時点では無いので、機能要望を出してほしい。
 *
 * 完全な根拠と、許容している残存リスク #2499 については {@link checkPriorRead} のドキュメントを参照。
 */
export interface CheckPriorReadOptions {
  expectExisting?: boolean;
  /**
   * When true, allow a previously read cacheable file whose on-disk
   * fingerprint has drifted (`stale`), or whose Read baseline still needs
   * refresh after a recovered write, to return `ok: true` with
   * `recoveredFromStale: true` and the captured `staleSnapshot`. Callers
   * (such as `EditTool`) must still verify read authorization and exact
   * unique literal matching, and recheck `expectedStaleSnapshot` on later
   * TOCTOU guards.
   *
   * 日本語
   * true のとき、以前に読んだキャッシュ可能なファイルで、ディスク上のフィンガープリントがずれた（`stale`）
   * もの、または回復書き込み後に Read ベースラインの更新がまだ必要なものについて、`ok: true` に
   * `recoveredFromStale: true` と取得した `staleSnapshot` を付けて返すことを許す。呼び出し元
   * （`EditTool` など）は、読み取り認可と、一意なリテラルの完全一致を引き続き検証し、後続の
   * TOCTOU（チェック時と使用時の競合）ガードで `expectedStaleSnapshot` を再確認しなければならない。
   */
  allowStaleRecovery?: boolean;
  /**
   * Pin post-read / pre-write TOCTOU checks on a stale-recovered edit to
   * the exact disk snapshot seen at calculate/confirm time. This grants
   * permission for a matching stale fingerprint without allowStaleRecovery;
   * it is not a verification-only option. Pass only a snapshot obtained from
   * an authorized recovery decision, and retain it even if another Read
   * refreshes the cache while confirmation is pending.
   *
   * 日本語
   * stale 回復した編集について、読み込み後・書き込み前の TOCTOU チェックを、計算/確認時に見た
   * ディスクのスナップショットに固定する。これは allowStaleRecovery 無しでも、一致する stale な
   * フィンガープリントに対して許可を与える（検証専用のオプションではない）。認可済みの回復判定から
   * 得たスナップショットだけを渡し、確認待ちの間に別の Read がキャッシュを更新しても保持し続けること。
   */
  expectedStaleSnapshot?: StaleFileSnapshot;
}

/**
 * Test whether a mutating tool is cleared to proceed against
 * `filePath` based on the session FileReadCache.
 *
 * Approval requires more than `cache.check === 'fresh'`: the recorded
 * read must also have been (a) stamped with `lastReadAt` and
 * (b) `lastReadCacheable` (i.e. plain text, not binary / image /
 * audio / video / PDF / notebook — those return a structured payload
 * the Edit / WriteFile tools cannot mutate as text).
 *
 * `lastReadCacheable` is purely about content type, not completeness.
 * A truncated or partial text read still records `lastReadCacheable:
 * true` because the bytes the model saw were text. Whether the model
 * has seen *every* byte is recorded on `lastReadWasFull` for the
 * Read fast-path; we do NOT consult it for enforcement, because the
 * truncate-tool-output limit makes "fully read" an impossible
 * precondition on files larger than the limit (issue #3945).
 * Aligning with Claude Code's `readFileState`: any prior read clears
 * enforcement for both Edit and WriteFile; the mtime/size drift
 * check distinguishes current from older evidence. WriteFile rejects drift;
 * Edit can request the explicit stale recovery exception and must enforce
 * its additional authorization, matching and frozen-snapshot checks.
 * Issue #2499 (model hallucinates unread bytes on overwrite) is the residual
 * risk this stance accepts, mitigated by the drift check. There is no built-in
 * stricter mode — `fileReadCacheDisabled: true` is an OPT-OUT (it
 * bypasses enforcement entirely so application-level locking can
 * take over), not an opt-in to anything stricter.
 *
 * Stat policy: `ENOENT` means the path disappeared between the
 * caller's `fileExists` check and now — a disappearance race that is
 * harmless for our purposes (the downstream write will resurface the
 * absence as its own error). Any other stat error (`EACCES`, `EBUSY`,
 * NFS hiccup, …) is fail-closed: returning `ok: true` would re-open
 * the blind-write path the helper exists to block, since a transient
 * stat failure does not imply the subsequent read/write will fail.
 *
 * Note on `recordWrite` interaction: when a tool *creates* a file via
 * Edit (`old_string === ''`) or WriteFile (new path), the FileReadCache
 * `recordWrite` call seeds `lastReadAt` / `lastReadCacheable` on the
 * brand-new entry, so a subsequent edit on that same file passes here
 * without an intervening explicit Read. The model authored those bytes;
 * for the purposes of prior-read enforcement that counts as having
 * seen them. A stale-recovered Edit is different: recordWrite must retain
 * readBaselineNeedsRefresh, so further Edits use recovery guards and
 * WriteFile requires an actual text Read even when the fingerprint is fresh.
 *
 * 日本語
 * 変更系ツールが、セッションの FileReadCache に基づいて `filePath` に対して処理を進めてよいかを判定する。
 *
 * 承認には `cache.check === 'fresh'` 以上のものが必要: 記録された読み取りが (a) `lastReadAt` で
 * 時刻を刻まれており、かつ (b) `lastReadCacheable`（つまりプレーンテキストであり、バイナリ / 画像 /
 * 音声 / 動画 / PDF / ノートブックではない — それらは Edit / WriteFile がテキストとして変更できない
 * 構造化データを返す）であること。
 *
 * `lastReadCacheable` は内容の種類だけを表し、完全性は表さない。切り詰められた・部分的なテキスト読み取りでも、
 * モデルが見たバイトはテキストなので `lastReadCacheable: true` が記録される。モデルが「全」バイトを見たかは
 * Read の高速経路用に `lastReadWasFull` に記録されるが、強制チェックでは参照しない。ツール出力の切り詰め上限が
 * あるため、上限より大きいファイルでは「全文を読んだ」は満たせない前提条件になるからである（issue #3945）。
 * Claude Code の `readFileState` に合わせ、事前読み取りが 1 回でもあれば Edit と WriteFile の両方で強制チェックを
 * 通過し、mtime/サイズのずれ検査で現在の証拠と古い証拠を区別する。WriteFile はずれを拒否する。Edit は明示的な
 * stale 回復の例外を要求でき、その場合は追加の認可・一致・凍結スナップショットの検査を自ら強制しなければならない。
 * issue #2499（上書き時にモデルが未読のバイトを幻覚する）は、この方針が許容する残存リスクであり、ずれ検査で
 * 緩和される。より厳しい組み込みモードは無い — `fileReadCacheDisabled: true` はオプトアウト（強制を完全に
 * バイパスしてアプリケーションレベルのロックに任せる）であり、何かを厳しくするオプトインではない。
 *
 * stat の方針: `ENOENT` は呼び出し元の `fileExists` チェックから現在までの間にパスが消えたことを意味する —
 * この消失競合はここでの目的上は無害である（後段の書き込みが自身のエラーとして不在を明らかにする）。
 * それ以外の stat エラー（`EACCES`、`EBUSY`、NFS の一時的な不調など）はフェイルクローズ（拒否側に倒す）:
 * `ok: true` を返すと、このヘルパーが塞ぐために存在するブラインド書き込みの経路を再び開いてしまう。
 * 一時的な stat の失敗は、後続の読み書きが失敗することを意味しないからである。
 *
 * `recordWrite` との相互作用について: ツールが Edit（`old_string === ''`）や WriteFile（新規パス）で
 * ファイルを「作成」した場合、FileReadCache の `recordWrite` が新規エントリに `lastReadAt` /
 * `lastReadCacheable` を設定するので、同じファイルへの次の編集は明示的な Read を挟まずにここを通過する。
 * そのバイトはモデル自身が書いたものであり、事前読み取り強制の目的上は「見た」とみなす。stale 回復した
 * Edit は事情が異なる: recordWrite は readBaselineNeedsRefresh を保持しなければならず、以降の Edit は
 * 回復ガードを使い、WriteFile はフィンガープリントが新しくても実際のテキスト Read を要求する。
 *
 * 【補足】判定フロー（概要）:
 *   1. stat 失敗 → ENOENT なら（expectExisting/スナップショット指定時は拒否、それ以外は OK）、その他は拒否
 *   2. ディレクトリ・特殊ファイル → 拒否
 *   3. fresh かつ再読込不要かつテキスト読み取り済み → OK（スナップショット指定時はその一致を確認）
 *   4. stale、または fresh だがベースライン再読込が必要 → スナップショット一致か allowStaleRecovery で回復 OK、さもなくば拒否
 *   5. unverifiable（inode=0）→ 拒否
 *   6. fresh だが非テキスト読み取り → 拒否（再読み込みしても解決しないので別の案内）
 *   7. 未読 → 拒否（Edit なら部分読み取りで可、WriteFile なら全文読み取りを案内）
 */
export async function checkPriorRead(
  cache: FileReadCache,
  filePath: string,
  verb: PriorReadVerb,
  options: CheckPriorReadOptions = {},
): Promise<PriorReadDecision> {
  let stats: fs.Stats;
  try {
    stats = await fs.promises.stat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      if (
        options.expectExisting ||
        options.expectedStaleSnapshot !== undefined
      ) {
        // Post-read or pre-write: the file existed at planning time
        // but disappeared before this recheck. That is not a benign
        // disappearance race — it is the original target going away
        // from under the model. Reject so the caller does not
        // silently fall through to the new-file path with stale
        // bytes.
        // 読み込み後または書き込み前: 計画時点ではファイルが存在したが、この再チェックの前に消えた。
        // これは無害な消失競合ではなく、元の対象がモデルの足元から消えたということ。拒否して、
        // 呼び出し元が古い内容のまま黙って新規ファイル作成経路に落ちないようにする。
        const raw =
          `File ${filePath} disappeared after the model read it ` +
          `(stat now returns ENOENT). Re-read with the ${ToolNames.READ_FILE} ` +
          `tool — the path may have been deleted or moved — before ` +
          `retrying ${verb} it.`;
        return {
          ok: false,
          type: ToolErrorType.FILE_CHANGED_SINCE_READ,
          rawMessage: raw,
          displayMessage: `file disappeared after last read; re-run ${ToolNames.READ_FILE} first.`,
        };
      }
      // Pre-read disappearance race vs the caller's fileExists check.
      // Let the downstream write path surface the absence — synthesising
      // a "you must read first" message here would be misleading.
      // 呼び出し元の fileExists チェックとの間で起きた、読み込み前の消失競合。
      // 不在は後段の書き込み経路に明らかにさせる — ここで「先に読め」というメッセージを作ると誤解を招く。
      return { ok: true };
    }
    // Any other stat failure: fail closed. We cannot prove the file
    // has been read; treating that as approval would silently bypass
    // enforcement on transient metadata errors that don't prevent
    // the subsequent write from succeeding. Use a distinct
    // PRIOR_READ_VERIFICATION_FAILED code (rather than
    // EDIT_REQUIRES_PRIOR_READ) because the model may have
    // legitimately read this file — we just cannot verify it.
    // Operators monitoring on error codes can route the two
    // populations separately.
    // それ以外の stat 失敗: フェイルクローズ。ファイルが読まれたことを証明できない。それを承認とみなすと、
    // 後続の書き込みの成功を妨げない一時的なメタデータエラーで強制チェックを黙ってすり抜けてしまう。
    // EDIT_REQUIRES_PRIOR_READ ではなく専用の PRIOR_READ_VERIFICATION_FAILED コードを使うのは、
    // モデルは正当にこのファイルを読んでいたかもしれず、単に検証できないだけだからである。
    // エラーコードで監視している運用者は、この 2 つの集団を別々に扱える。
    const raw =
      `Could not stat ${filePath} to verify prior read (${code ?? 'unknown error'}). ` +
      `Re-read with the ${ToolNames.READ_FILE} tool, then retry ${verb} it.`;
    const verbDisplay =
      verb === 'editing' ? 'editing this file' : 'overwriting this file';
    return {
      ok: false,
      type: ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
      rawMessage: raw,
      displayMessage: `cannot verify prior read of ${filePath}; re-run ${ToolNames.READ_FILE} before ${verbDisplay}.`,
    };
  }
  // Directory and other non-regular paths get dedicated rejections
  // with structured ToolErrorType codes — never `ok: true`. Falling
  // through to readTextFile would either block (FIFO),
  // over-allocate (/dev/urandom), or throw a plain Error that the
  // confirmation path collapses into UNHANDLED_EXCEPTION (e.g.
  // EISDIR on WriteFile.getConfirmationDetails, which never reaches
  // execute()'s explicit EISDIR mapping).
  // ディレクトリやその他の通常ファイルでないパスには、構造化された ToolErrorType コード付きの専用の
  // 拒否を返す — 決して `ok: true` にしない。readTextFile まで進むと、ブロックする（FIFO）、
  // 過剰にメモリを確保する（/dev/urandom）、あるいは確認経路が UNHANDLED_EXCEPTION に潰してしまう
  // ただの Error を throw する（例: WriteFile.getConfirmationDetails での EISDIR は、execute() の
  // 明示的な EISDIR 変換まで到達しない）。
  if (stats.isDirectory()) {
    const verbBare = verb === 'editing' ? 'edit' : 'overwrite';
    const raw =
      `${filePath} is a directory. The Edit / WriteFile tools only ` +
      `operate on regular files. Use a different mechanism (e.g. ` +
      `the shell tool) if you need to ${verbBare} the contents of ` +
      `this directory.`;
    return {
      ok: false,
      type: ToolErrorType.TARGET_IS_DIRECTORY,
      rawMessage: raw,
      displayMessage: `path is a directory; cannot ${verbBare} via this tool.`,
    };
  }
  if (!stats.isFile()) {
    const verbBare = verb === 'editing' ? 'edit' : 'overwrite';
    const raw =
      `${filePath} is a FIFO / socket / character or block device. ` +
      `The Edit / WriteFile tools only operate on regular files; ` +
      `the ${ToolNames.READ_FILE} tool also rejects these targets. ` +
      `Use a different mechanism (e.g. shell tool with the appropriate ` +
      `command) if you need to ${verbBare} this path.`;
    return {
      ok: false,
      type: ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
      rawMessage: raw,
      displayMessage: `special file; cannot ${verbBare} via this tool.`,
    };
  }
  // 【補足】cache.check(stats) は stat 結果と記録済みの指紋を比較し、
  // 'fresh'（一致）/ 'stale'（変更あり）/ 'unverifiable'（inode=0）/ それ以外（未記録）を返す。
  const status = cache.check(stats);
  if (
    status.state === 'fresh' &&
    !status.entry.readBaselineNeedsRefresh &&
    status.entry.lastReadAt !== undefined &&
    status.entry.lastReadCacheable
  ) {
    if (options.expectedStaleSnapshot !== undefined) {
      const rejection = makeStaleRejection(filePath, verb);
      if (!matchesStaleSnapshot(stats, options.expectedStaleSnapshot)) {
        return { ok: false, ...makeSnapshotRejection(filePath, verb) };
      }
      return {
        ok: true,
        recoveredFromStale: true,
        staleSnapshot: options.expectedStaleSnapshot,
        staleRejection: rejection,
      };
    }
    return { ok: true };
  }
  if (
    status.state === 'stale' ||
    (status.state === 'fresh' &&
      status.entry.readBaselineNeedsRefresh &&
      status.entry.lastReadCacheable)
  ) {
    const rejection =
      status.state === 'fresh'
        ? makeReadBaselineRejection(filePath, verb)
        : makeStaleRejection(filePath, verb);
    if (options.expectedStaleSnapshot !== undefined) {
      if (!matchesStaleSnapshot(stats, options.expectedStaleSnapshot)) {
        return { ok: false, ...makeSnapshotRejection(filePath, verb) };
      }
      if (
        status.entry.lastReadAt !== undefined &&
        status.entry.lastReadCacheable
      ) {
        return {
          ok: true,
          recoveredFromStale: true,
          staleSnapshot: options.expectedStaleSnapshot,
          staleRejection: rejection,
        };
      }
      return { ok: false, ...rejection };
    }
    if (
      options.allowStaleRecovery &&
      status.entry.lastReadAt !== undefined &&
      status.entry.lastReadCacheable
    ) {
      return {
        ok: true,
        recoveredFromStale: true,
        staleSnapshot: {
          dev: stats.dev,
          ino: stats.ino,
          mtimeMs: stats.mtimeMs,
          sizeBytes: stats.size,
        },
        staleRejection: rejection,
      };
    }
    return { ok: false, ...rejection };
  }
  if (status.state === 'unverifiable') {
    const verbBare = verb === 'editing' ? 'edit' : 'overwrite';
    const raw =
      `File ${filePath} is on a filesystem that does not provide a ` +
      `verifiable inode identity (ino=0), so the ${verbBare} tool cannot ` +
      `safely confirm a prior read. Use a different mechanism (for example, ` +
      `the shell tool) to ${verbBare} this file.`;
    return {
      ok: false,
      type: ToolErrorType.PRIOR_READ_VERIFICATION_FAILED,
      rawMessage: raw,
      displayMessage: `cannot verify prior read of ${filePath}; use a different mechanism to ${verbBare} it.`,
    };
  }
  // Differentiate "fresh but the recorded read was non-cacheable"
  // (binary / image / audio / video / PDF / notebook) from "never
  // read at all". Telling the model to "re-read with read_file" for
  // a binary file would loop forever because that read would also
  // leave `lastReadCacheable === false`.
  // 「fresh だが記録された読み取りがキャッシュ不可（バイナリ / 画像 / 音声 / 動画 / PDF / ノートブック）」を
  // 「一度も読んでいない」と区別する。バイナリファイルに対して「read_file で読み直せ」と伝えると、
  // その読み取りもまた `lastReadCacheable === false` を残すので永久にループしてしまう。
  if (
    status.state === 'fresh' &&
    status.entry.lastReadAt !== undefined &&
    !status.entry.lastReadCacheable
  ) {
    // Both raw and displayMessage use the bare verb (`edit` /
    // `overwrite`) rather than the gerund — the noun phrase
    // "cannot editing via this tool" would be ungrammatical, and
    // both strings need to read correctly on the EditTool path
    // (where "overwrite" would be the wrong verb for an in-place
    // edit) and the WriteFileTool path (where "overwrite" is
    // correct).
    // raw と displayMessage の両方で、動名詞ではなく原形の動詞（`edit` / `overwrite`）を使う —
    // "cannot editing via this tool" という名詞句は文法的に誤りであり、両方の文字列が EditTool 経路
    // （その場の編集に "overwrite" は不適切な動詞）と WriteFileTool 経路（"overwrite" が正しい）の
    // どちらでも正しく読める必要がある。
    const verbBare = verb === 'editing' ? 'edit' : 'overwrite';
    const raw =
      `File ${filePath} is a binary / image / audio / video / PDF / ` +
      `notebook payload that the ${ToolNames.READ_FILE} tool returns ` +
      `as a structured value rather than as plain text. The Edit / ` +
      `WriteFile tools cannot mutate that payload safely — re-reading ` +
      `it would not change this. If this is a Jupyter notebook (.ipynb), ` +
      `use the ${ToolNames.NOTEBOOK_EDIT} tool for cell-level edits after ` +
      `reading it. For other non-text files, use a different mechanism ` +
      `(e.g. shell tool with an appropriate writer) if you need to ` +
      `${verbBare} it.`;
    return {
      ok: false,
      type: ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
      rawMessage: raw,
      displayMessage: `non-text payload; cannot ${verbBare} via this tool.`,
    };
  }
  // unknown: the model has never read this file in this session.
  // 不明（unknown）: モデルはこのセッションでこのファイルを一度も読んでいない。
  const verbBare = verb === 'editing' ? 'edit' : 'overwrite';
  const verbDisplay =
    verb === 'editing' ? 'editing this file' : 'overwriting this file';
  // Tool-specific guidance on partial reads. Edit can use a partial
  // read (the model only needs to have seen `old_string`-bearing
  // bytes; the rest of the file passes through untouched). WriteFile
  // OVERWRITES — the model is replacing the entire file, so a
  // partial read leaves any unseen bytes as collateral damage. The
  // mtime/size drift check still catches the worst case (#2499
  // hallucinated-bytes risk), but recommending a partial read here
  // would actively encourage the foot-gun.
  // 部分読み取りについてのツール別の案内。Edit は部分読み取りで足りる（モデルは `old_string` を含む
  // バイトさえ見ていればよく、残りは手付かずで通過する）。WriteFile は「上書き」する — モデルは
  // ファイル全体を置き換えるので、部分読み取りだと見ていないバイトが巻き添えで失われる。
  // mtime/サイズのずれ検査は最悪のケース（#2499 の幻覚バイトのリスク）を引き続き捕まえるが、
  // ここで部分読み取りを勧めると、自分の足を撃つような使い方を積極的に促すことになる。
  const partialReadGuidance =
    verb === 'editing'
      ? `(a partial read with offset / limit is fine — you only need to have seen the bytes you intend to ${verbBare})`
      : `(read the full file — overwriting replaces every byte, so any unseen bytes would be discarded)`;
  const raw =
    `File ${filePath} has not been read in this session. ` +
    `Use the ${ToolNames.READ_FILE} tool first to load the current ` +
    `content ${partialReadGuidance} before ${verb} it.`;
  return {
    ok: false,
    type: ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
    rawMessage: raw,
    displayMessage: `${ToolNames.READ_FILE} required before ${verbDisplay}.`,
  };
}
