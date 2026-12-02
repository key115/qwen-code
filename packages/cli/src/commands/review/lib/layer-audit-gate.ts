/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The deterministic layer-coverage cap for the reverse audit.
//
// A modeled executable system — a shell/git guard, a sandbox, a permission
// interpreter — has defect LAYERS a "two dry rounds" stop is silent about (see
// audit-layers.ts). This gate turns that silence into a disclosed cap: when a
// maintainer has declared a diff a modeled system (the repository-context
// `domains` sentinel), it reads the reverse-audit auditors' returns, and for
// every layer none of them RECEIPTED (`Layer walked: <id>`), it emits one
// `unreviewedDimensions` entry. compose-review already caps a would-be Approve
// to Comment on any such entry and renders it in the "Not reviewed" section, so
// this reuses the existing cap — model out of the loop, like scriptLintGate.
//
// Coverage is CORROBORATED, not taken from prose alone. A receipt is text an
// auditor writes, and the reverse-audit brief hands every auditor the receipt
// form and all six layer ids — so a return that read its brief and nothing else
// holds the material to parrot all six receipts without walking a single layer.
// Counting those would release Approve on a diff whose layers went unwalked, the
// exact incident this feature exists to catch. So a transcript's receipts count
// only when it is (a) genuinely a reverse-audit auditor — matched on its launch
// IDENTITY line, not a free-text mention of the role — and (b) shown by the
// harness's tool-call record to have READ ITS TERRITORY: it made a diff read
// (`diffToolCalls > 0`) AND, when its launch prompt baked specific diff ranges,
// one of those reads overlapped them (`openedTheTerritory`, retirement's full
// bar — `diffToolCalls > 0` alone is range-blind, and an auditor that read a far
// chunk then parroted its receipts would otherwise pass). A whole-diff auditor
// bakes no ranges, so the overlap check passes and the diff-read floor stands.
//
// Two properties make it safe to land:
//
//  - **Opt-in, inert by default.** Without the `modeled-executable-system`
//    domain (which only a `.qwen/review-context.json` matching rule, read from
//    the trusted base branch, can set) the gate returns nothing. Every ordinary
//    review is untouched.
//  - **Only ever WITHHOLDS an Approve.** It appends to `unreviewedDimensions`,
//    which caps — it never ends the reverse-audit loop, never blocks a Request
//    changes, never touches the convergence rule. The corroboration errs the
//    same way: an auditor that walked a layer but whose territory read we cannot
//    see is dropped, which can only OVER-owe a layer (withhold), never release
//    one.
//
// Fail-open only where it cannot MEASURE: an unreadable plan, an invalid context,
// or a transcript read that throws yields no cap (a gate that cannot read must
// not cap a verdict on a coverage it could not measure). But a read that
// SUCCEEDS and finds reverse auditors that ran yet none corroborated is a
// measurement, not a blind spot — and the reverse-audit-ran floor does not cover
// it (compose-review's `deliveryOf` requires a verbatim launch, an opened brief
// and a read findings file, with no diff-read requirement), so this owes every
// layer rather than deferring. Only "no reverse auditor ran at all" defers to the
// floor.
//
// 日本語
// 逆監査（reverse audit）のための、決定的なレイヤー網羅の上限（cap）。
// シェル/git のガード、サンドボックス、権限インタープリターのような「モデル化された実行可能システム」には、
// 「2 ラウンド続けて指摘なし」という停止条件では何も分からない欠陥のレイヤー（層）がある（audit-layers.ts を参照）。
// このゲートはその沈黙を、明示された上限に変える。
// メンテナーが差分をモデル化されたシステムと宣言している（repository-context の domains の目印）とき、逆監査担当の返答を読み、
// どの担当も受領証（`Layer walked: <id>`）を出さなかったレイヤーごとに unreviewedDimensions の項目を 1 つ出す。
// compose-review はそうした項目があれば Approve になるはずの判定を Comment に抑え、「Not reviewed」欄に表示するので、
// ここでは既存の上限の仕組みを再利用する。scriptLintGate と同じく、モデルを判断の輪から外す。
//
// 網羅は文章だけでなく裏付けて判断する。受領証は担当が書くテキストであり、逆監査の指示書はすべての担当に受領証の書式と 6 つのレイヤー ID をすべて渡す。
// つまり指示書だけを読んだ返答でも、1 つのレイヤーも検証せずに 6 つの受領証をすべて復唱する材料を持っている。
// それを数えると、レイヤーが検証されていない差分に Approve を許してしまい、まさにこの機能が捕らえるべき事故になる。
// そこで、トランスクリプトの受領証を数えるのは次の場合に限る:
// (a) 本当に逆監査担当である（役割の自由記述ではなく、起動時の識別行で照合する）、かつ
// (b) ハーネスのツール呼び出し記録から、自分の担当範囲を読んだと示されている。
//     差分を読んでおり（`diffToolCalls > 0`）、起動プロンプトに特定の差分範囲が埋め込まれていれば、その読み取りのどれかが範囲と重なっている
//     （openedTheTerritory。retirement の完全な基準。`diffToolCalls > 0` だけでは範囲を見ず、遠くの区画を読んで受領証を復唱した担当も通ってしまう）。
// 差分全体の担当は範囲を埋め込まないので、重なりの確認は通り、差分を読んだという最低条件が残る。
//
// 導入しても安全である理由は 2 つある:
//  - オプトインで、既定では何もしない。`modeled-executable-system` ドメイン（信頼できるベースブランチから読む
//    `.qwen/review-context.json` の一致ルールだけが設定できる）がなければ、ゲートは何も返さない。通常のレビューにはまったく影響しない。
//  - Approve を保留することしかしない。unreviewedDimensions に追加して上限をかけるだけで、逆監査のループを終わらせたり、
//    Request changes を妨げたり、収束規則に触れたりはしない。裏付けの判定も同じ方向に倒れる。
//    レイヤーを検証したが担当範囲の読み取りが見えない担当は除外され、それはレイヤーを過大に未検証扱い（保留）にするだけで、誤って解放することはない。
//
// 安全側に倒れない（fail open）のは測定できない場合だけである。計画が読めない、コンテキストが不正、トランスクリプトの読み取りが例外を投げる場合は上限をかけない
// （読めないゲートが、測定できなかった網羅を理由に判定を抑えてはならない）。
// しかし読み取りに成功し、実行された逆監査担当がいたのに誰も裏付けられなかったのは、死角ではなく測定結果である。
// 「逆監査が実行された」という最低条件はそれを扱わない（compose-review の deliveryOf は原文どおりの起動、指示書の読み取り、
// 指摘ファイルの読み取りを求めるが、差分の読み取りは求めない）ので、ここで判断を委ねず全レイヤーを未検証とする。
// 「逆監査担当がまったく実行されなかった」場合だけ最低条件に委ねる。

// 【補足】このファイルの役割: compose-review（最終レビューの組み立て）が呼ぶ layerAuditGate() を提供する。
// - 呼び出し元: packages/cli/src/commands/review/compose-review.ts（`unreviewed.push(...layerAuditGate(input.planPath, input.env).unreviewed)`）
// - 依存先: lib/transcripts.ts（サブエージェントのトランスクリプト読み取り）、lib/retirement.ts（担当範囲の重なり判定）、
//   lib/prompt-record.ts（CLI が生成した起動プロンプトの記録）、lib/certification.ts（指示書を読んだか）、
//   lib/repository-context.ts（domains の取得）、lib/audit-layers.ts（未検証レイヤーの項目文字列を作る owedLayerDimensions）
// - 戻り値 `{ unreviewed: string[] }` の各要素が「未レビュー項目」として PR レビュー本文に載り、Approve を Comment に格下げする。

import { statSync, readFileSync } from 'node:fs';
import { readRunTranscripts } from './transcripts.js';
import { bakedRanges, openedTheTerritory } from './retirement.js';
import { readRecordedPrompts, wasDeliveredVerbatim } from './prompt-record.js';
import { readBrief } from './certification.js';
import {
  repositoryContextOf,
  type RepositoryContext,
} from './repository-context.js';
import { MODELED_SYSTEM_DOMAIN, owedLayerDimensions } from './audit-layers.js';

/**
 * The launch-prompt IDENTITY line of a reverse-audit auditor. `agent-prompt`
 * builds every role's header as `` You are review agent `<role>` — <label> ``,
 * so this anchors on the reverse auditor's own identity rather than a bare
 * `includes('reverse-audit')` substring, which counted any transcript whose
 * prompt merely MENTIONED the role — a verifier inlining reverse-audit findings,
 * a nested subagent writing the same session dir.
 */
// 逆監査担当の起動プロンプトの識別行。
// agent-prompt はすべての役割の見出しを `` You are review agent `<role>` — <label> `` の形で作るので、
// 単なる `includes('reverse-audit')` の部分一致ではなく、逆監査担当自身の識別行を基準にする。
// 部分一致では、プロンプトでその役割に言及しただけのトランスクリプト（逆監査の指摘を埋め込んだ検証担当、
// 同じセッションディレクトリに書き込む入れ子のサブエージェント）まで数えてしまっていた。
export const REVERSE_AUDIT_IDENTITY = 'You are review agent `reverse-audit`';

/** What the reader found: the corroborated auditors' final returns, and how many
 *  identity-matched reverse auditors ran at all (corroborated or not). */
// 読み取り結果: 裏付けの取れた担当の最終返答と、識別行が一致した逆監査担当が（裏付けの有無にかかわらず）何人実行されたか。
interface AuditorReturns {
  corroborated: string[];
  identityMatched: number;
}

/**
 * The reverse-audit auditors' returns for this run — identity-anchored and
 * corroborated by a territory-overlapping diff read. `diffPath` is the plan's
 * `diffPathAbsolute`: `readTranscripts` populates `diffToolCalls`/`diffReads`
 * only when given it, and `bakedRanges` reads the launch prompt's baked
 * `read_file` ranges against it. The run-epoch fence (records older than the plan
 * belong to a previous review of the same PR) is `readTranscripts`'s own.
 */
// この実行における逆監査担当の返答。識別行で特定し、担当範囲と重なる差分の読み取りで裏付ける。
// diffPath は計画の diffPathAbsolute。readTranscripts はこれが渡されたときだけ diffToolCalls / diffReads を埋め、
// bakedRanges は起動プロンプトに埋め込まれた read_file の範囲をこれと照合する。
// 実行時期による区切り（計画より古い記録は同じ PR の以前のレビューのもの）は readTranscripts 自身が行う。
function readReverseAuditReturns(
  planPath: string,
  env: NodeJS.ProcessEnv,
  diffPath: string | undefined,
): AuditorReturns {
  try {
    const since = statSync(planPath).mtimeMs;
    // Run-scoped: a resumed run's earlier auditors ran in a different session.
    // `currentDirOptional`: without it a zero-launch resumed continuation
    // throws here, the catch below reports `identityMatched: 0`, and the
    // gate DEFERS to the reverse-audit-ran floor — failing open on exactly
    // the layers the prior attempt never walked.
    // 実行単位で読む。再開した実行の以前の担当は別のセッションで動いている。
    // currentDirOptional を付けないと、起動のない再開継続ではここで例外になり、下の catch が `identityMatched: 0` を報告し、
    // ゲートは「逆監査が実行された」最低条件に判断を委ねてしまう。それは以前の試行が検証しなかったレイヤーに対して、まさに安全側に倒れないことになる。
    const auditors = readRunTranscripts(planPath, since, env, diffPath, {
      currentDirOptional: true,
    }).filter((t) => t.launchPrompt.includes(REVERSE_AUDIT_IDENTITY));
    // A receipt only counts from an auditor that got the CLI's own prompt
    // and opened the brief it points at. Territory alone let a compliant
    // sibling satisfy the floor while a hand-written auditor supplied the
    // receipt — the launch is exactly what the built record proves.
    // Fenced: this reads the records as HISTORY, pairing them against the
    // run's transcripts, and `readRecordedPrompts` documents the fence as
    // mandatory for exactly that shape — without it a dead attempt's records
    // survive beside the stable plan path, and an orchestrator that hand
    // launches a stale record's prompt verbatim gets `corroborated`
    // non-empty on a run whose builder never emitted an auditor. The failure
    // direction of a dropped corroboration is withhold, never release.
    // 受領証を数えるのは、CLI 自身のプロンプトを受け取り、そこが指す指示書を開いた担当からだけである。
    // 担当範囲だけで判断すると、規則に従った兄弟担当が最低条件を満たす一方で、手書きの担当が受領証を出すことを許していた。
    // 起動こそが、組み立てた記録が証明するものである。
    // 区切りを付けて読む。ここでは記録を履歴として読み、実行のトランスクリプトと突き合わせるので、
    // readRecordedPrompts はまさにこの形では区切りが必須だと説明している。
    // それがないと、失敗した試行の記録が固定の計画パスの横に残り、古い記録のプロンプトを手で原文どおり起動したオーケストレーターが、
    // 組み立て側が担当を一度も出していない実行で corroborated を空でなくできてしまう。
    // 裏付けを落とした場合の失敗の方向は保留であり、解放ではない。
    const built = readRecordedPrompts(planPath, since);
    const delivered = (t: (typeof auditors)[number]): boolean => {
      // Only reverse-audit records can deliver a reverse-audit receipt:
      // `wasDeliveredVerbatim` allows additions, so a CONCATENATED launch
      // (this role's block plus a sibling role's) verbatim-matches the
      // sibling's record too — and the brief bar was then satisfiable by
      // the sibling's brief, never this role's instructions. The SAME
      // concatenation axis exists within the role: a launch carrying two
      // reverse-audit blocks matches both records, and the territory check
      // below ranges over the launch-wide UNION of baked ranges — so a walk
      // of one chunk's territory corroborated both chunks' layers. A
      // transcript matching more than one record names no territory
      // specifically and delivers none (retirement's injectivity rule).
      // 逆監査の受領証を届けられるのは逆監査の記録だけである。
      // wasDeliveredVerbatim は追加を許すので、連結された起動（この役割のブロックと兄弟の役割のブロック）は兄弟の記録とも原文どおり一致し、
      // 指示書の基準をこの役割の指示ではなく兄弟の指示書で満たせてしまっていた。
      // 同じ連結の問題は役割の内部にもある。逆監査のブロックを 2 つ含む起動は両方の記録と一致し、
      // 下の担当範囲の確認は起動全体の埋め込み範囲の和集合を対象にするので、1 つの区画の範囲を検証しただけで両方の区画のレイヤーが裏付けられてしまった。
      // 2 つ以上の記録と一致するトランスクリプトは特定の担当範囲を示しておらず、何も届けない（retirement の単射性の規則）。
      let matched: string | null = null;
      for (const [key, prompt] of built) {
        if (!key.startsWith('reverse-audit')) continue;
        if (prompt.trim() === '') continue;
        if (!wasDeliveredVerbatim(t.launchPrompt, prompt)) continue;
        if (matched !== null) return false;
        matched = key;
      }
      if (matched === null) return false;
      // READ, not named — the `readBrief` atom: only a successful
      // `read_file` of the exact brief is opening it.
      // 名前を出したかではなく読んだか（readBrief の基本判定）。正確な指示書への read_file が成功して初めて、開いたことになる。
      return readBrief(t, planPath, matched);
    };
    const corroborated = auditors
      .filter(
        (t) =>
          // RETURNED, like every certification consumer: a died-mid-flight
          // auditor's narration can carry receipt forms followed by tool
          // traffic, and corroborating layers from it is the RELEASE
          // direction — the one direction this gate's header rules out.
          // 返答を返したこと。他のすべての認定の利用者と同じ条件である。
          // 途中で終了した担当の語りには、受領証の書式の後にツール呼び出しが続くことがあり、そこからレイヤーを裏付けるのは解放の方向であり、
          // このゲートの冒頭の説明が除外している唯一の方向である。
          t.returned &&
          t.diffToolCalls > 0 &&
          delivered(t) &&
          openedTheTerritory(
            t.diffReads,
            bakedRanges(t.launchPrompt, diffPath),
          ),
      )
      .map((t) => t.finalText);
    return { corroborated, identityMatched: auditors.length };
  } catch {
    // Could not MEASURE — a missing transcript dir (readTranscripts throws
    // TranscriptsUnavailableError), an unstat-able plan, any read failure. Yield
    // nothing and no cap: without this the throw took compose down on a
    // manifest-marked diff in a transcript-less environment (a sandbox, a
    // read-only HOME, a re-compose on a clean machine). The reverse-audit-ran
    // floor owns "the auditor never ran".
    // 測定できなかった場合（トランスクリプトのディレクトリがない［readTranscripts が TranscriptsUnavailableError を投げる］、
    // 計画を stat できない、何らかの読み取り失敗）。何も返さず上限もかけない。
    // これがないと、トランスクリプトのない環境（サンドボックス、読み取り専用の HOME、クリーンなマシンでの再組み立て）で、
    // マニフェストで印を付けた差分に対して例外が compose を停止させた。「担当が一度も実行されなかった」場合は逆監査実行の最低条件が扱う。
    return { corroborated: [], identityMatched: 0 };
  }
}

/**
 * The `unreviewedDimensions` entries a modeled-system diff owes for defect
 * layers its reverse audit never walked. `readReturns` is injectable so the gate
 * logic — the domain sentinel, the owed computation — is testable without a
 * transcript dir; the default is the real reader above.
 */
// モデル化されたシステムの差分が、逆監査で検証されなかった欠陥レイヤーについて負う unreviewedDimensions の項目。
// readReturns は差し替え可能で、ゲートのロジック（ドメインの目印、未検証分の計算）をトランスクリプトのディレクトリなしでテストできる。
// 既定値は上の実際の読み取り関数。
// 【補足】判定の流れ:
//   1. planPath がない / 計画 JSON が読めない → 空（上限なし）
//   2. repositoryContext が不正 / domains に MODELED_SYSTEM_DOMAIN がない → 空（オプトインしていない）
//   3. 裏付けの取れた担当がいる → その返答から未検証レイヤーを計算（owedLayerDimensions）
//   4. 識別一致の担当はいたが誰も裏付けられない → 全レイヤーを未検証
//   5. 担当が誰も実行されていない → 空（別の最低条件に委ねる）
// 第 3 引数に関数型のデフォルト値を与えるのは、Java でいう依存性注入（DI）をコンストラクタなしで行う TypeScript の常套手段。
export function layerAuditGate(
  planPath: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  readReturns: (
    planPath: string,
    env: NodeJS.ProcessEnv,
    diffPath: string | undefined,
  ) => AuditorReturns = readReverseAuditReturns,
): { unreviewed: string[] } {
  if (!planPath) return { unreviewed: [] };

  let plan: unknown;
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    return { unreviewed: [] };
  }

  // Typed, not inferred: the annotation pins the declared type regardless of how
  // the assignment's control flow is later restructured (or if
  // `repositoryContextOf` starts returning `any`), so `context.domains` stays
  // checked against `RepositoryContext` at compile time. (An evolving `let`
  // already narrows to the return type today, so this is belt-and-braces, not the
  // sole guard.)
  // 推論に任せず型を明示する。代入部分の制御フローが後で組み替えられても（あるいは repositoryContextOf が any を返すようになっても）、
  // 注釈が宣言型を固定するので、context.domains はコンパイル時に RepositoryContext と照合され続ける。
  // （変化する let は現時点でもすでに戻り値の型に絞り込まれるので、これは唯一の防御ではなく念のための保険である。）
  let context: RepositoryContext | null;
  try {
    context = repositoryContextOf(plan as { repositoryContext?: unknown });
  } catch {
    // An invalid context is the manifest provider's problem, surfaced elsewhere;
    // here it is simply "not a declared modeled system", fail-open.
    // 不正なコンテキストはマニフェスト提供側の問題で、別の場所で報告される。
    // ここでは単に「モデル化されたシステムとして宣言されていない」として扱い、上限をかけない（fail open）。
    return { unreviewed: [] };
  }
  if (context === null || !context.domains.includes(MODELED_SYSTEM_DOMAIN)) {
    return { unreviewed: [] };
  }

  // Corroboration needs the diff path: `readTranscripts` populates
  // `diffToolCalls`/`diffReads` only when given it, so a plan WITHOUT
  // `diffPathAbsolute` fails every auditor's corroboration and owes all six
  // layers. That is fail-safe (over-caps, never releases), and the gate arms only
  // on a manifest read from a pr-worktree base where the path is present — but the
  // dependency is real, not incidental: a plan shape that dropped it would defeat
  // corroboration silently, so it is stated here.
  // 裏付けには差分のパスが必要である。readTranscripts はそれが渡されたときだけ diffToolCalls / diffReads を埋めるので、
  // diffPathAbsolute のない計画ではすべての担当の裏付けが失敗し、6 つのレイヤーすべてが未検証になる。
  // それは安全側（上限をかけすぎるだけで解放はしない）であり、ゲートはパスが存在する PR ワークツリーのベースから読んだマニフェストでだけ有効になる。
  // ただしこの依存は偶然ではなく本質的なものである。それを落とした計画の形は黙って裏付けを無効にしてしまうので、ここに明記する。
  const diffPathValue = (plan as { diffPathAbsolute?: unknown })
    ?.diffPathAbsolute;
  const diffPath =
    typeof diffPathValue === 'string' && diffPathValue.length > 0
      ? diffPathValue
      : undefined;

  const { corroborated, identityMatched } = readReturns(
    planPath,
    env,
    diffPath,
  );
  if (corroborated.length > 0) {
    return { unreviewed: owedLayerDimensions(corroborated) };
  }
  // No corroborated auditor. If identity-matched auditors ran but none read their
  // territory, the reverse-audit-ran floor does NOT cap it (no diff-read
  // requirement), so owe every layer — `owedLayerDimensions([])` is all of them.
  // If no reverse auditor ran at all (or the read threw), the floor owns it.
  // 裏付けの取れた担当がいない。識別行が一致する担当は実行されたが誰も担当範囲を読んでいない場合、
  // 「逆監査が実行された」最低条件は上限をかけない（差分読み取りの要件がない）ので、全レイヤーを未検証とする。
  // `owedLayerDimensions([])` が全レイヤーを返す。
  // 逆監査担当がまったく実行されなかった（または読み取りが例外を投げた）場合は、その最低条件が扱う。
  if (identityMatched > 0) {
    return { unreviewed: owedLayerDimensions([]) };
  }
  return { unreviewed: [] };
}
