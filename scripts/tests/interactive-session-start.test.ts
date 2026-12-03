/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// No PR-triggered job collects the behavioural cases in
// integration-tests/interactive/interactive-session.test.ts: ci.yml's
// PR-gated integration_no_ak leg runs an explicit allow-list under
// --root ./integration-tests that does not name it, and the whole-root legs
// run post-merge and at release. These byte-shape pins give the #13552
// start() contract a PR-gated witness at ~0ms through test:scripts — each
// assertion names the revert it exists to redden, and each was probe-checked
// against that revert. The behaviour behind them is covered by the
// real-spawn cases beside the module. Patterns that pin a call site must
// tolerate the trailing-comma multi-line form prettier emits past 80
// columns, or a pure reflow reddens a PR-gated lane with no behavioural
// cause.
//
// 日本語
// integration-tests/interactive/interactive-session.test.ts にある挙動テストは、PR をきっかけに動くどのジョブでも
// 実行されない: ci.yml の PR で必須となる integration_no_ak レーンは --root ./integration-tests 配下で
// 明示的な許可リスト（allow-list）だけを実行し、そこにこのファイルは含まれない。ルート全体を実行するレーンは
// マージ後とリリース時にしか動かない。ここにあるソースの「文字列の形」を固定するチェック（byte-shape pin）は、
// #13552 で決めた start() の約束事を、test:scripts 経由で約 0ms で PR 時点に確認できる証拠にするためのもの。
// 各アサーションは「どの差し戻し（revert）を検出して失敗させるためにあるか」を明記しており、
// 実際にその revert を当てて失敗することを確認済み。挙動そのものは、モジュール横にある実プロセス起動の
// テストケースでカバーされている。呼び出し箇所を固定するパターンは、prettier が 80 桁を超えたときに出力する
// 末尾カンマ付きの複数行形式も許容しなければならない。そうしないと、単なる整形し直しだけで
// 挙動上の理由なく PR 必須レーンが失敗してしまう。
// 【補足】このファイルの役割: integration-tests/interactive/interactive-session.ts（対話モードの CLI を
// 疑似端末 pty で起動して操作する E2E 用ヘルパー）のソースコードを文字列として読み込み、
// 正規表現や部分一致で重要な実装が残っているかを検査する。実際に CLI を起動しないので高速。
// 【補足】`import.meta.dirname` は Node.js 20.11+ で使える ESM 版の `__dirname`（このファイルのディレクトリ）。
const source = readFileSync(
  join(
    resolve(import.meta.dirname, '../..'),
    'integration-tests/interactive/interactive-session.ts',
  ),
  'utf8',
);

describe('InteractiveSession.start source pins (#13552)', () => {
  // 【補足】起動完了を示すプロンプト「Type your message」を待つタイムアウトが、固定値ではなく
  // 環境変数から計算した readyPromptBudgetMs(process.env) を使っていることを確認する。
  it('threads the resolved ready-prompt budget into the waitFor', () => {
    // A full revert to the literal 30_000 drops the readyPromptBudgetMs call
    // and its import together, and otherwise passes every lane. The call
    // sits one token short of printWidth, so the pattern must also match the
    // trailing-comma multi-line form a reflow emits.
    // リテラル 30_000 に完全に戻す revert では readyPromptBudgetMs の呼び出しとその import が
    // 一緒に消え、それ以外のどのレーンも通ってしまう。この呼び出しは printWidth（80 桁）に
    // 1 トークン足りない長さなので、整形し直されたときの末尾カンマ付き複数行形式にもマッチさせる必要がある。
    // 【補足】正規表現中の `\s*` が改行・空白の差を、`,?` が末尾カンマの有無を吸収している。
    expect(source).toMatch(
      /session\.waitFor\(\s*'Type your message',\s*readyPromptBudgetMs\(process\.env\),?\s*\)/,
    );
  });

  it('races the ready-prompt wait against child exit, keeping the tail', () => {
    // Reverting the race returns a dead-child boot to a full-budget wait;
    // dropping the tail discards the boot log that made #13552 diagnosable
    // from the job log alone. The exit line stays neutral: whether the
    // prompt reached rawOutput is undecidable once a child out-writes the
    // parent's final read, so a before/after claim can contradict the very
    // tail attached to it.
    // 競争（race）を元に戻すと、起動直後に死んだ子プロセスでもタイムアウトいっぱいまで待つ状態に戻る。
    // 末尾ログ（tail）を捨てると、#13552 をジョブログだけで診断可能にした起動ログが失われる。
    // 終了時のメッセージは中立的な表現にしてある: 子プロセスの出力が親の最後の読み取りより後に届くと、
    // プロンプトが rawOutput に届いたかどうかは判定できないため、「前/後」と断定すると、
    // 添付した末尾ログそのものと矛盾しうる。
    // 【補足】Promise.race([...]) は「先に決着した Promise の結果を採用する」API。ここでは
    // 「プロンプト出現待ち」と「子プロセス終了（ptyProcess.onExit）」を競わせ、CLI が起動中に
    // 落ちたら即座に失敗させる。
    expect(source).toContain('Promise.race([');
    expect(source).toContain('ptyProcess.onExit(');
    // Without the latch, close()'s kill() re-runs the handler's strip passes
    // and builds a rejection no settled race observes on every healthy
    // session's teardown.
    // ラッチ（一度だけ切り替わるフラグ startupUndecided）が無いと、close() 内の kill() が終了ハンドラの
    // 除去処理を再実行し、健全なセッションの後片付けのたびに、どの決着済み race も受け取らない reject
    // （誰も処理しない Promise の失敗）を作ってしまう。
    expect(source).toContain('if (!startupUndecided) return;');
    expect(source).toContain(
      'CLI exited during startup (code ${exitCode}, signal ${signal})',
    );
    expect(source).toContain(
      'Last 500 chars: ${stripAnsi(session.rawOutput).slice(-500)}',
    );
  });

  // 【補足】start() が失敗したときは、呼び出し元にセッションを返さない代わりに、自分で close() して後片付けすることを確認する。
  it('closes the session a failed start refuses to hand out', () => {
    // Dropping the catch-close orphans the child, pty, and terminal.
    // catch 内の close を削ると、子プロセス・pty・端末が誰にも片付けられず取り残される。
    // 【補足】`[\s\S]*?` は改行も含めた任意文字の最短一致。catch ブロック内のどこかに close があればよい。
    expect(source).toMatch(/catch \(err\) \{[\s\S]*?await session\.close\(\)/);
  });

  it('stops the waitFor poll when the session closes', () => {
    // Without the flag, the race's abandoned loser keeps re-scanning a dead
    // pty's output every 200ms until its own budget expires. The guard is
    // pinned leading waitFor's loop condition — displaced into the body it
    // no longer stops the poll — while prettier's operator-leading reflow of
    // the condition still matches.
    // このフラグが無いと、race で負けて放置された側の待機ループが、死んだ pty の出力を
    // 自分のタイムアウトが切れるまで 200ms ごとに再走査し続ける。ガードは waitFor のループ条件の
    // 先頭にあることを固定している（本体側へ移されるとポーリングを止めなくなる）。一方で、
    // prettier が条件式を演算子先頭で折り返した形にもマッチするようにしてある。
    expect(source).toMatch(/while\s*\(\s*!this\.closed\s*&&/);
  });

  it('fails an abandoned poll with the closed-session error', () => {
    // Deleting either statement leaves the loop text intact, so the guard
    // pin alone cannot see it: close() must set the flag, and waitFor must
    // throw on it.
    // どちらかの文を消してもループの文字列自体は残るので、上のガードの固定だけでは検出できない:
    // close() がフラグを立て、waitFor がそれを見て例外を投げる、の両方が必要。
    expect(source).toContain('this.closed = true;');
    expect(source).toContain('Session closed while waiting for text:');
  });

  it('pins the isolated-env loop-switch pass-through', () => {
    // The nightly loop legs export the two switches; deleting the forwarding
    // block (or narrowing it to one switch) leaves the inheritEnv:false
    // suites on the default loop on every arm, and only a nightly run would
    // notice. The guard must forward exactly the two switches, the assignment
    // must be live code, and it must run before the child env is built from
    // baseEnv — otherwise the forwarded values never reach the child.
    // 夜間（nightly）のループ用レーンは 2 つの切り替えスイッチ（環境変数）を export する。転送ブロックを
    // 消す（または片方だけに絞る）と、inheritEnv:false（親の環境変数を引き継がない）のスイートが
    // すべての条件でデフォルトのループのまま動き、夜間実行でしか気付けない。ガードはちょうど 2 つの
    // スイッチを転送し、代入は生きたコード（コメントアウトされていない）であり、子プロセスの env が
    // baseEnv から作られる前に実行されなければならない。そうでないと転送した値が子に届かない。
    // 【補足】後半は source.search（正規表現の出現位置）と indexOf で位置を比べ、
    // 「転送処理 → env の構築」という順序を検証している。`m` フラグで ^/$ が各行の先頭/末尾にマッチする。
    expect(source).toMatch(
      /if \(options\?\.inheritEnv === false\) \{[\s\S]*?for \(const key of \[\s*'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',\s*'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',?\s*\]\)/,
    );
    const forwardAt = source.search(
      /^\s*if \(process\.env\[key\] !== undefined\)\s*baseEnv\[key\]\s*=\s*process\.env\[key\];$/m,
    );
    const envBuiltAt = source.indexOf('const env = {');
    expect(forwardAt).toBeGreaterThan(-1);
    expect(envBuiltAt).toBeGreaterThan(forwardAt);
  });

  it('pins that a test own env overrides the forwarded switches', () => {
    // The parity control arm pins the switches off through options.env; that
    // only wins if options.env is spread after baseEnv. Reordering the spread
    // re-arms the control arm on the nightly legs.
    // 比較用の対照群（control arm）は options.env でスイッチを明示的にオフにしている。これが勝つのは
    // スプレッドで options.env が baseEnv より後に展開される場合だけ。順序を入れ替えると、
    // 夜間レーンで対照群まで再びスイッチがオンになってしまう。
    // 【補足】オブジェクトスプレッド `{ ...a, ...b }` は後に書いた方の値が優先される（Java の Map.putAll を順に呼ぶのに近い）。
    expect(source).toMatch(/\.\.\.baseEnv,\s*\.\.\.options\?\.env,/);
  });
});
