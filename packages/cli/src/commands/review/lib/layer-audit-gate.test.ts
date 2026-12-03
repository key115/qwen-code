/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: layer-audit-gate.ts の layerAuditGate()（逆監査（reverse audit）のレイヤー網羅を
// 決定的に検査し、検証されなかった欠陥レイヤーごとに unreviewedDimensions の項目を返すゲート）のテスト。
// 本番では packages/cli/src/commands/review/compose-review.ts がこの結果を unreviewed に追加し、
// 項目が 1 つでもあれば Approve を Comment に格下げして「Not reviewed」欄に表示する。
// 対象は、計画（plan.json）の repositoryContext.domains に MODELED_SYSTEM_DOMAIN（モデル化された実行システム:
// シェル/git のガード、サンドボックス、権限インタープリタ等）が宣言された差分だけ（オプトイン）。
// 6 つのレイヤー（lexing / expansion / scope-propagation / resolution-order / inheritance / toctou）について、
// 逆監査の担当エージェントが返答に `Layer walked: <id>` という受領行（receipt）を書いたかを数える。
// ただし受領行はモデルが書く文章にすぎないので、トランスクリプトのツール呼び出し記録から
// 「本物の逆監査担当か（起動プロンプトの識別行）」「指示書（brief）を read_file で開いたか」「担当範囲の差分を読んだか」
// で裏付けた（corroborated）ものだけを数える。迷ったら「未検証」側に倒す（Approve を保留するだけで、解放はしない）。
// 前半の describe は読み取り関数を注入したロジックのテスト、後半は実際のトランスクリプトファイルを使うテスト。
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { layerAuditGate } from './layer-audit-gate.js';
import { appendRunSession, recordResume } from './run-ledger.js';
import { briefPath, promptRecordDir, recordPrompt } from './prompt-record.js';
import { MODELED_SYSTEM_DOMAIN } from './audit-layers.js';

/** A valid RepositoryContext (strict schema) with the given domains. （指定した domains を持つ、厳密なスキーマに合う有効な RepositoryContext） */
function context(domains: string[]) {
  return {
    version: 1,
    provider: 'test',
    label: 'guard',
    domains,
    relatedPaths: [],
    recommendedTests: [],
    requiredConfigurations: [],
    requiredAgents: [],
    unverifiedDimensions: [],
    verificationNotes: [],
  };
}

// 【補足】読み取り関数（readReturns）を差し替えて、ゲートの判定ロジックだけを検証するグループ。
// オプトインしていない・計画が読めない・コンテキストが不正なときは何も返さない（fail open）こと、
// マークされた差分では未検証レイヤーごとに 1 項目を返すこと、担当が 1 人も動いていない場合は別の最低条件に委ねることを確認する。
// `{} as NodeJS.ProcessEnv` は空オブジェクトを環境変数の型として扱う型アサーション（Java のキャストに近いが実行時の検査はない）。
describe('layerAuditGate', () => {
  let dir: string;
  const planPath = () => join(dir, 'plan.json');
  const writePlan = (plan: unknown) =>
    writeFileSync(planPath(), JSON.stringify(plan));
  const env = {} as NodeJS.ProcessEnv;

  // Receipts covering exactly the named layers, one return each.
  // 指定したレイヤーをちょうど網羅する受領行。返答 1 件につき 1 行。
  const returns = (...covered: string[]) =>
    covered.map((id) => `Layer walked: ${id} — examined.`);

  // Wrap a reader result: the corroborated returns plus how many identity-matched
  // reverse auditors ran at all (defaults to one per corroborated return).
  // 読み取り関数の結果を包む: 裏付けの取れた返答と、識別行が一致した逆監査担当がそもそも何人実行されたか
  // （既定値は裏付けの取れた返答 1 件につき 1 人）。関数を返す関数（カリー化）になっている。
  const reader =
    (corroborated: string[], identityMatched = corroborated.length) =>
    () => ({ corroborated, identityMatched });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'layer-gate-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('is inert with no plan path', () => {
    expect(
      layerAuditGate(undefined, env, reader(returns())).unreviewed,
    ).toEqual([]);
  });

  it('is inert on a plan with no repository context', () => {
    writePlan({ srcDiffLines: 10 });
    expect(
      layerAuditGate(planPath(), env, reader(returns('lexing'))).unreviewed,
    ).toEqual([]);
  });

  it('is inert when the manifest does not mark the diff a modeled system', () => {
    writePlan({ repositoryContext: context(['some-other-domain']) });
    // Even with token-only coverage, no sentinel domain → no cap at all.
    // トークン系レイヤーしか網羅していなくても、目印のドメインがなければ上限は一切かからない。
    expect(
      layerAuditGate(planPath(), env, reader(returns('lexing'))).unreviewed,
    ).toEqual([]);
  });

  it('owes an entry per unwalked layer once the diff is marked a modeled system', () => {
    writePlan({ repositoryContext: context([MODELED_SYSTEM_DOMAIN]) });
    // Token layers walked; the state layers were not — the #8687 shape.
    // トークン系のレイヤーは検証されたが、状態系のレイヤーはされていない（#8687 の形）。
    const out = layerAuditGate(
      planPath(),
      env,
      reader(returns('lexing', 'expansion')),
    ).unreviewed;
    expect(out.some((e) => e.includes('scope-propagation'))).toBe(true);
    expect(out.some((e) => e.includes('resolution-order'))).toBe(true);
    expect(out.some((e) => e.includes('inheritance'))).toBe(true);
    expect(out.some((e) => e.includes('toctou'))).toBe(true);
    // Walked layers are not owed.
    // 検証済みのレイヤーは項目にならない。
    expect(out.some((e) => e.includes('lexing'))).toBe(false);
    // Every entry is a self-explained cap line, prefixed so compose-review's
    // caller-echo dedup cannot shadow it behind a `reverse audit` coverage entry.
    // どの項目も理由を自ら説明する上限の行であり、compose-review の呼び出し元エコーの重複除去によって
    // `reverse audit` の網羅項目の陰に隠されないよう、接頭辞を付けている。
    for (const e of out)
      expect(e).toMatch(
        /^reverse-audit layer coverage — the .+ was never walked$/,
      );
  });

  it('fails open (default reader) when the transcript dir is missing — finding 1', () => {
    // Every other test injects readReturns; this one exercises the REAL reader, so
    // a regression that lets readTranscripts throw out of the gate — taking compose
    // down on a manifest-marked diff in a transcript-less environment — fails here.
    // An empty env makes transcriptPaths throw TranscriptsUnavailableError.
    // 他のテストはすべて readReturns を注入するが、これは本物の読み取り関数を動かす。そのため readTranscripts の例外がゲートの外へ漏れ、
    // トランスクリプトのない環境でマークされた差分の compose を落としてしまうような退行は、ここで失敗する。
    // 空の env にすると transcriptPaths が TranscriptsUnavailableError を投げる。
    writePlan({ repositoryContext: context([MODELED_SYSTEM_DOMAIN]) });
    expect(() =>
      layerAuditGate(planPath(), {} as NodeJS.ProcessEnv),
    ).not.toThrow();
    expect(
      layerAuditGate(planPath(), {} as NodeJS.ProcessEnv).unreviewed,
    ).toEqual([]);
  });

  it('owes nothing when every layer was walked', () => {
    writePlan({ repositoryContext: context([MODELED_SYSTEM_DOMAIN]) });
    const out = layerAuditGate(
      planPath(),
      env,
      reader(
        returns(
          'lexing',
          'expansion',
          'scope-propagation',
          'resolution-order',
          'inheritance',
          'toctou',
        ),
      ),
    ).unreviewed;
    expect(out).toEqual([]);
  });

  it('does NOT cap when no reverse auditor ran — the reverse-audit-ran floor owns that', () => {
    writePlan({ repositoryContext: context([MODELED_SYSTEM_DOMAIN]) });
    // Zero identity-matched auditors: the floor caps "the auditor never ran".
    // 識別が一致した担当が 0 人: 「担当が実行されなかった」ことは別の最低条件（reverse-audit-ran floor）が上限をかける。
    expect(layerAuditGate(planPath(), env, reader([], 0)).unreviewed).toEqual(
      [],
    );
  });

  it('owes every layer when auditors ran but none read their territory', () => {
    writePlan({ repositoryContext: context([MODELED_SYSTEM_DOMAIN]) });
    // Identity-matched auditors ran, but none was corroborated by a territory
    // read (a diff-read failure, a budget stop, universal parroting). The floor
    // has no diff-read requirement, so it will not cap this — the gate must,
    // owing all six layers rather than deferring.
    // 識別が一致した担当は実行されたが、誰も担当範囲の読み取りで裏付けられなかった（差分の読み取り失敗、予算切れ、全員の受け売り）。
    // 最低条件には差分読み取りの要件がないので、これに上限をかけない。だからゲートが、委ねずに 6 レイヤーすべてを未検証とする必要がある。
    const out = layerAuditGate(planPath(), env, reader([], 2)).unreviewed;
    expect(out).toHaveLength(6);
    expect(out.some((e) => e.includes('scope-propagation'))).toBe(true);
  });

  it('fails open on an invalid repository context', () => {
    // version 2 makes validateRepositoryContext throw; the gate must not.
    // version 2 にすると validateRepositoryContext は例外を投げるが、ゲートは投げてはならない。
    writePlan({
      repositoryContext: { ...context([MODELED_SYSTEM_DOMAIN]), version: 2 },
    });
    expect(
      layerAuditGate(planPath(), env, reader(returns('lexing'))).unreviewed,
    ).toEqual([]);
  });

  it('fails open on an unreadable plan', () => {
    expect(
      layerAuditGate(join(dir, 'nope.json'), env, reader(returns('lexing')))
        .unreviewed,
    ).toEqual([]);
  });
});

// 【補足】実際のトランスクリプト（subagents/<セッション>/agent-*.jsonl）とプロンプト記録を一時ディレクトリに作り、
// 既定の読み取り関数で検証するグループ。特に「中断して再開（resume）した実行」で、前のセッションの逆監査担当の受領行を
// 実行台帳（run-ledger）経由で数えること、および裏付けの各条件（指示書を開いた・返答した・担当範囲を読んだ・識別行がある・
// 記録が古くない）のどれか 1 つでも欠ければ受領行を数えないことを確認する。期待値 6 は「全レイヤー未検証」、4 は「2 レイヤーだけ検証済み」。
describe('the real reader on a resumed run — prior-session auditors count', () => {
  // Every other suite injects readReturns; these exercise the DEFAULT reader
  // against real transcript files, because this caller filters on the
  // reverse-audit identity line and corroborates with territory reads — a
  // path the shared readRunTranscripts tests cannot cover.
  // 他のスイートはすべて readReturns を注入するが、ここでは既定の読み取り関数を実際のトランスクリプトファイルに対して動かす。
  // この呼び出し元は逆監査の識別行で絞り込み、担当範囲の読み取りで裏付けるので、共有の readRunTranscripts のテストでは覆えない経路だからである。
  let dir: string;
  let plan: string;
  let diff: string;

  const LAYERS = [
    'lexing',
    'expansion',
    'scope-propagation',
    'resolution-order',
    'inheritance',
    'toctou',
  ];

  // 【補足】計画ファイルの mtime を 2020 年に戻すのは、ゲートが計画の mtime を「実行の開始時刻（run epoch）」として
  // 使い、それより古い記録を前の実行の残骸として除外するため。S0 は前のセッション、S1 は現在のセッション。
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'layer-gate-resume-'));
    plan = join(dir, 'plan.json');
    diff = join(dir, 'diff.txt');
    writeFileSync(
      plan,
      JSON.stringify({
        repositoryContext: context([MODELED_SYSTEM_DOMAIN]),
        diffPathAbsolute: diff,
      }),
    );
    const old = new Date(2020, 0, 1);
    utimesSync(plan, old, old);
    mkdirSync(join(dir, 'subagents', 'S1'), { recursive: true });
    mkdirSync(join(dir, 'subagents', 'S0'), { recursive: true });
    mkdirSync(promptRecordDir(join(dir, 'plan.json')), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ENV = (): NodeJS.ProcessEnv => ({
    QWEN_CODE_PROJECT_DIR: dir,
    QWEN_CODE_SESSION_ID: 'S1',
  });

  function ledger(...ids: string[]): void {
    // Written by the real writer: it stamps the plan mtime each entry is
    // keyed on, and the resume marker is what authorizes reading prior
    // evidence at all. The current attempt is stamped last, since each
    // attempt's window closes when the next one opened.
    // 本物の書き込み関数で書く。各エントリの鍵になる計画の mtime を刻み、resume の印こそが前の証拠を読むことを許可する。
    // 各試行の期間は次の試行が始まった時点で閉じるので、現在の試行は最後に刻む。
    const nowMs = Date.now();
    ids.forEach((id, i) =>
      appendRunSession(
        plan,
        { QWEN_CODE_SESSION_ID: id },
        i === ids.length - 1 ? nowMs + 1500 : nowMs,
      ),
    );
    recordResume(plan, ENV(), nowMs + 1500);
  }

  /** A corroborated reverse auditor in `session`: identity line, a baked
   *  territory read it actually performed, and receipts for `covered`.
   *
   *  日本語
   *  `session` 内の、裏付けの取れた逆監査担当を作る: 識別行、実際に行った担当範囲（プロンプトに埋め込まれた範囲）の読み取り、
   *  `covered` の各レイヤーの受領行。
   *  【補足】書き出す JSONL の流れ: user（起動プロンプト）→ assistant（指示書の read_file 呼び出し）→ tool_result →
   *  assistant（差分 offset=0..100 の read_file）→ tool_result → assistant（`Layer walked:` 行を含む最終返答）。 */
  function auditorTranscript(session: string, covered: string[]): void {
    // The CLI's own record plus the brief it points at: a receipt only
    // counts from an auditor that got THIS prompt and opened that brief.
    // CLI 自身の記録と、それが指す指示書: 受領行が数えられるのは、この（THIS）プロンプトを受け取り、その指示書を開いた担当のものだけ。
    const key = 'reverse-audit';
    const brief = briefPath(plan, key);
    const launch =
      'You are review agent `reverse-audit` — hunt the gaps.\n' +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${diff}", offset=0, limit=100)`;
    mkdirSync(promptRecordDir(plan), { recursive: true });
    writeFileSync(brief, 'The reverse-audit brief.');
    recordPrompt(plan, key, launch);
    const base = {
      agentId: `ra-${session}`,
      agentName: 'general-purpose',
      sessionId: session,
    };
    const lines = [
      JSON.stringify({
        ...base,
        type: 'user',
        message: { role: 'user', parts: [{ text: launch }] },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'read_file', args: { file_path: brief } },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { output: 'brief' },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: { file_path: diff, offset: 0, limit: 100 },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { output: 'diff bytes' },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              text: covered
                .map((id) => `Layer walked: ${id} — examined.`)
                .join('\n'),
            },
          ],
        },
      }),
    ];
    const f = join(dir, 'subagents', session, `agent-ra-${session}.jsonl`);
    writeFileSync(f, lines.join('\n') + '\n');
    // Backdated below the ledger's prior-window close (nowMs+1500): written
    // AFTER ledger(), a >1.5s CI stall would otherwise fence prior-session
    // fixtures out via the `until` clamp.
    // 台帳の前の期間の終わり（nowMs+1500）より前の時刻に戻す。ledger() の「後」に書くので、
    // CI が 1.5 秒以上止まると、`until` による制限で前のセッションのテストデータが締め出されてしまうからである。
    const past = new Date(Date.now() - 10_000);
    utimesSync(f, past, past);
  }

  it('credits the prior attempt before this session has launched anything', () => {
    // Without `currentDirOptional` the reader throws, the catch reports
    // `identityMatched: 0`, and the gate DEFERS — failing open on exactly
    // the layers the prior attempt never walked.
    // `currentDirOptional` がないと読み取り関数が例外を投げ、catch が `identityMatched: 0` を返してゲートは判断を委ねてしまう。
    // つまり前の試行が検証しなかったまさにそのレイヤーについて、上限をかけない（fail open）ことになる。
    ledger('S0', 'S1');
    auditorTranscript('S0', ['lexing', 'expansion']);
    rmSync(join(dir, 'subagents', 'S1'), { recursive: true, force: true });
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(4);
  });

  // 【補足】中断された前の試行（S0）が全レイヤーを検証していれば、台帳を通じてそれが認められ、未検証項目は 0 になる。
  it("credits the interrupted attempt's walked layers through the ledger", () => {
    ledger('S0', 'S1');
    auditorTranscript('S0', LAYERS);
    expect(layerAuditGate(plan, ENV()).unreviewed).toEqual([]);
  });

  it('still owes the layers the prior auditor did not walk', () => {
    ledger('S0', 'S1');
    auditorTranscript('S0', ['lexing', 'expansion']);
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(4);
    expect(out.some((e) => e.includes('scope-propagation'))).toBe(true);
    expect(out.some((e) => e.includes('lexing'))).toBe(false);
  });

  it('refuses a receipt whose auditor only NAMED the brief, never read it', () => {
    // `successfulCallArgs` covers every successful tool, so a grep whose args
    // merely contain the brief path cleared `delivered()` — an auditor that
    // never opened its instructions supplied the receipt. Only a successful
    // `read_file` of the exact brief is opening it.
    // `successfulCallArgs` は成功したすべてのツールを対象にするので、引数に指示書のパスを含むだけの grep でも `delivered()` を通過していた。
    // 指示を一度も開いていない担当が受領行を提供できてしまう。指示書そのものに対する成功した `read_file` だけを「開いた」とみなす。
    ledger('S1');
    auditorTranscript('S1', LAYERS);
    const f = join(dir, 'subagents', 'S1', 'agent-ra-S1.jsonl');
    // Turn the brief READ into a search that names the same path.
    // 指示書の読み取りを、同じパスを指定するだけの検索に書き換える。
    writeFileSync(
      f,
      readFileSync(f, 'utf8').replace(
        '"functionCall":{"name":"read_file","args":{"file_path":' +
          JSON.stringify(briefPath(plan, 'reverse-audit')) +
          '}}',
        '"functionCall":{"name":"search_file_content","args":{"pattern":"x","path":' +
          JSON.stringify(briefPath(plan, 'reverse-audit')) +
          '}}',
      ),
    );
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(6);
  });

  it('refuses receipts from an auditor that never RETURNED', () => {
    // A died-mid-flight auditor's narration can carry every receipt form —
    // the harness flushes text before the round's tool calls — and
    // corroborating layers from it is the RELEASE direction, the one the
    // gate's header rules out. Tool traffic after the receipts text is the
    // died shape: `returned: false`.
    // 途中で死んだ担当の途中経過の文章にも、あらゆる形の受領行が含まれ得る（ハーネスはラウンドのツール呼び出しの前にテキストを書き出す）。
    // そこからレイヤーを裏付けるのは「解放」方向であり、ゲートの冒頭の説明が禁じているもの。
    // 受領行のテキストの後にツール呼び出しが続くのは死んだ形であり、`returned: false` になる。
    ledger('S1');
    auditorTranscript('S1', LAYERS);
    const f = join(dir, 'subagents', 'S1', 'agent-ra-S1.jsonl');
    const base = {
      agentId: 'ra-S1',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    appendFileSync(
      f,
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: { file_path: diff, offset: 0, limit: 100 },
              },
            },
          ],
        },
      }) + '\n',
    );
    const past = new Date(Date.now() - 9_000);
    utimesSync(f, past, past);
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(6);
  });

  it('a transcript matching TWO reverse-audit records delivers neither', () => {
    // `wasDeliveredVerbatim` allows additions, so a launch CONCATENATING
    // two reverse-audit blocks matches both records — and the territory
    // check ranges over the launch-wide UNION of baked ranges, so a walk of
    // one block's territory corroborated everything the other block owed.
    // A transcript matching more than one record names no territory
    // specifically and delivers none (retirement's injectivity rule).
    // `wasDeliveredVerbatim` は追記を許すので、2 つの逆監査ブロックを連結した起動プロンプトは両方の記録に一致する。
    // そして担当範囲の検査は起動全体の埋め込み範囲の和集合に対して行うので、片方のブロックの範囲を読むだけで、もう片方が負う分まで裏付けられていた。
    // 複数の記録に一致するトランスクリプトは特定の範囲を指していないので、どれも配達されたとはみなさない（retirement の単射性の規則）。
    ledger('S1');
    auditorTranscript('S1', LAYERS);
    // A second reverse-audit record whose lines the SAME launch already
    // verbatim-contains — the minimal concatenation shape.
    // 同じ起動プロンプトがすでにその行を逐語的に含んでいる 2 つ目の逆監査の記録。連結の最小の形。
    recordPrompt(
      plan,
      'reverse-audit--chunk-9',
      `read_file(file_path="${diff}", offset=0, limit=100)`,
    );
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(6);
  });

  it('refuses a STALE record a dead attempt left beside the plan', () => {
    // The records read as HISTORY must take the run-epoch fence, like the
    // sibling history reader in retirement: nothing clears the record dir,
    // and an orchestrator that hand-launches a stale record's prompt
    // verbatim otherwise corroborates a run whose builder never emitted an
    // auditor — a fail-open on the gate's own withhold-only invariant.
    // 履歴として読む記録には、retirement の兄弟の履歴読み取り処理と同じく実行開始時刻の柵（run-epoch fence）をかけなければならない。
    // 記録のディレクトリは誰も消さないので、そうしないと、オーケストレーターが古い記録のプロンプトを手作業で逐語的に起動したとき、
    // 担当を一度も出力していない実行が裏付けられてしまう。保留しかしないというゲート自身の不変条件に対する fail open になる。
    ledger('S1');
    auditorTranscript('S1', LAYERS);
    // Backdate the record INSIDE the would-be slack window: one second
    // before the plan's mtime. The strict fence excludes it; a slacked fence
    // (runEpochMs = mtime − 2000) would re-admit it — the consolidation a
    // refactor reaches for, which a year-apart fixture cannot see.
    // 記録の時刻を、猶予を設けた場合の期間の内側（計画の mtime の 1 秒前）に戻す。厳密な柵はこれを除外するが、
    // 猶予付きの柵（runEpochMs = mtime − 2000）なら再び受け入れてしまう。リファクタリングで統合したくなる形であり、
    // 1 年離れたテストデータではその違いが見えない。
    const past = new Date(new Date(2020, 0, 1).getTime() - 1000);
    const rec = join(
      promptRecordDir(plan),
      `${encodeURIComponent('reverse-audit')}.txt`,
    );
    utimesSync(rec, past, past);
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(6);
  });

  it('refuses a delivered auditor whose reads were OFF its territory', () => {
    // The territory clause, discriminated on a fixture that PASSES
    // delivered(): the only off-territory fixture elsewhere fails delivery
    // first, so the clause could be deleted with the suite green.
    // 担当範囲の条件を、delivered() を通過するテストデータで判別する。他の場所にある範囲外のテストデータは先に配達で失敗するので、
    // この条件を削除してもテストスイートが通ってしまっていた。
    ledger('S1');
    auditorTranscript('S1', LAYERS);
    const f = join(dir, 'subagents', 'S1', 'agent-ra-S1.jsonl');
    // Move the diff read far off the baked offset=0..100 territory.
    // 差分の読み取りを、埋め込まれた offset=0..100 の担当範囲から遠く離れた位置に移す。
    writeFileSync(
      f,
      readFileSync(f, 'utf8').replaceAll(
        '"args":{"file_path":' +
          JSON.stringify(diff) +
          ',"offset":0,"limit":100}',
        '"args":{"file_path":' +
          JSON.stringify(diff) +
          ',"offset":3300,"limit":100}',
      ),
    );
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(6);
  });

  it('ignores receipts from a delivered agent WITHOUT the identity line', () => {
    // The identity filter, discriminated on a fixture that clears every
    // other clause: a verifier-shaped record delivered verbatim, brief
    // opened, diff read on territory, `Layer walked:` lines in its return —
    // and no reverse-audit identity. It must contribute nothing.
    // 識別行による絞り込みを、他の条件をすべて満たすテストデータで判別する: 検証担当（verifier）の形の記録が逐語的に配達され、
    // 指示書を開き、担当範囲の差分を読み、返答に `Layer walked:` 行がある。しかし逆監査の識別行がない。これは何も寄与してはならない。
    ledger('S1');
    const key = 'verify';
    const brief = briefPath(plan, key);
    const launch =
      'You are review agent `verify` — rule on the findings.\n' +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${diff}", offset=0, limit=100)`;
    mkdirSync(promptRecordDir(plan), { recursive: true });
    writeFileSync(brief, 'The verify brief.');
    recordPrompt(plan, key, launch);
    const base = {
      agentId: 'v-1',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    writeFileSync(
      join(dir, 'subagents', 'S1', 'agent-v-1.jsonl'),
      [
        JSON.stringify({
          ...base,
          type: 'user',
          message: { role: 'user', parts: [{ text: launch }] },
        }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: { name: 'read_file', args: { file_path: brief } },
              },
            ],
          },
        }),
        JSON.stringify({
          ...base,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { output: 'brief' },
                },
              },
            ],
          },
        }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  name: 'read_file',
                  args: { file_path: diff, offset: 0, limit: 100 },
                },
              },
            ],
          },
        }),
        JSON.stringify({
          ...base,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { output: 'diff bytes' },
                },
              },
            ],
          },
        }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                text: LAYERS.map(
                  (id) => `Layer walked: ${id} — examined.`,
                ).join('\n'),
              },
            ],
          },
        }),
      ].join('\n') + '\n',
    );

    // A REAL auditor beside it, covering two layers: with the identity
    // filter the verifier contributes nothing and four layers stay owed;
    // without it the verifier's six receipts release everything. (A
    // verifier-only fixture cannot discriminate — no auditor at all makes
    // the gate defer, which is also `[]`.)
    // その横に、2 レイヤーを網羅する本物の逆監査担当を置く。識別行の絞り込みがあれば検証担当は何も寄与せず 4 レイヤーが未検証のまま残り、
    // なければ検証担当の 6 つの受領行がすべてを解放してしまう。（検証担当だけのテストデータでは判別できない。
    // 逆監査担当が 1 人もいないとゲートは判断を委ね、その結果も `[]` になるからである。）
    auditorTranscript('S1', ['lexing', 'expansion']);
    const out = layerAuditGate(plan, ENV()).unreviewed;
    expect(out).toHaveLength(4);
  });

  it('refuses an identity MENTION that is not the identity line', () => {
    // The anchor's strictness: a launch that merely CONTAINS the substring
    // (a verifier told to coordinate with reverse-audit) must not match, or
    // a bare-substring weakening of REVERSE_AUDIT_IDENTITY ships green.
    // 固定の厳密さ: 部分文字列を含むだけの起動プロンプト（reverse-audit と連携するよう指示された検証担当）は一致してはならない。
    // そうでないと REVERSE_AUDIT_IDENTITY を単なる部分文字列照合に弱めた変更がテストを通ってしまう。
    ledger('S1');
    const key = 'verify';
    const brief = briefPath(plan, key);
    const launch =
      'You are review agent `verify` — after the reverse-audit pass, rule.\n' +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${diff}", offset=0, limit=100)`;
    mkdirSync(promptRecordDir(plan), { recursive: true });
    writeFileSync(brief, 'The verify brief.');
    recordPrompt(plan, key, launch);
    const base = {
      agentId: 'vm',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    const f = join(dir, 'subagents', 'S1', 'agent-vm.jsonl');
    writeFileSync(
      f,
      [
        JSON.stringify({
          ...base,
          type: 'user',
          message: { role: 'user', parts: [{ text: launch }] },
        }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                text: LAYERS.map((id) => `Layer walked: ${id} — done.`).join(
                  '\n',
                ),
              },
            ],
          },
        }),
      ].join('\n') + '\n',
    );
    auditorTranscript('S1', ['lexing', 'expansion']);
    expect(layerAuditGate(plan, ENV()).unreviewed).toHaveLength(4);
  });

  it('refuses a delivered auditor with ZERO diff reads', () => {
    // The diffToolCalls clause on a fixture that passes delivery: the parrot
    // fails delivered() first, so the clause was deletable with the suite
    // green.
    // 配達を通過するテストデータで diffToolCalls の条件を検証する。受け売りの担当は先に delivered() で失敗するので、
    // この条件を削除してもテストスイートが通ってしまっていた。
    ledger('S1');
    auditorTranscript('S1', LAYERS);
    const f = join(dir, 'subagents', 'S1', 'agent-ra-S1.jsonl');
    const needle = JSON.stringify(diff).slice(1, -1);
    const lines = readFileSync(f, 'utf8')
      .trim()
      .split('\n')
      // Drop only the diff CALL/RESPONSE pair — the launch line also names
      // the path, and removing it would erase the identity instead.
      // 差分の呼び出し/応答の組だけを取り除く。起動プロンプトの行にもパスが含まれ、それを消すと代わりに識別行が消えてしまう。
      .filter(
        (l) =>
          !(
            l.includes(needle) &&
            (l.includes('"functionCall"') || l.includes('"functionResponse"'))
          ),
      );
    writeFileSync(f, lines.join('\n') + '\n');
    const past = new Date(Date.now() - 10_000);
    utimesSync(f, past, past);
    expect(layerAuditGate(plan, ENV()).unreviewed).toHaveLength(6);
  });

  it('sees nothing from a prior session the ledger never recorded', () => {
    // A PARTIAL walk is the discriminating shape: were the un-ledgered
    // transcript visible, one identity-matched auditor covering two layers
    // would owe the other four; invisible, identityMatched is 0 and the
    // reverse-audit-ran floor owns it — the gate defers entirely.
    // 判別できるのは部分的な検証の形である。台帳にないトランスクリプトが見えてしまうなら、2 レイヤーを網羅する識別一致の担当 1 人により
    // 残り 4 つが未検証になるはず。見えなければ identityMatched は 0 で、reverse-audit-ran の最低条件が受け持ち、ゲートは完全に判断を委ねる（`[]`）。
    auditorTranscript('S0', ['lexing', 'expansion']);
    expect(layerAuditGate(plan, ENV()).unreviewed).toEqual([]);
  });
});
