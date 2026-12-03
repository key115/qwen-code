/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The delivery check, and the two ways it was wrong.
//
// It began as a straight substring test — "the built prompt must appear in the
// launch prompt" — and that is a stricter claim than the skill actually makes.
// Dogfooded on a Step 3B review it failed **all nine agents**, and both differences
// were legitimate: the orchestrator had inserted the one-sentence summary of the
// change that the skill explicitly tells it to add, and it had reflowed a
// hard-wrapped sentence onto a single line.
//
// A gate that fires on a correct run is worse than no gate. This skill has the
// transcript of a model reading a refusal, deciding "the agents clearly did their
// job", and walking past it — and it was right to, that time. So the rule the check
// enforces is the rule the skill states: **you may add; you may not remove, alter,
// or reorder.**
// 指示が届いたかを調べる検査と、初版が二通りの理由で誤った例。
// 初版は「生成したプロンプトが起動時のプロンプトに連続して現れること」を求めたが、スキルの要件はそこまで厳しくない。
// Step 3B の実レビューでは9エージェントすべてが不合格になった。
// 違いはどちらも正当で、オーケストレーターは指示どおり変更の要約を1文挿入し、手動改行された文を1行にまとめていた。
// 正しい実行を拒む検査は、検査がないより悪い。
// このスキルには、拒否を読んだモデルが「エージェントは明らかに仕事をした」と判断して先へ進んだ記録があり、このときはその判断が正しかった。
// そこで、追記は許すが、削除・変更・並べ替えは許さないというスキルの規則そのものを検査する。

// 【補足】このファイルの役割: prompt-record.ts の単体テスト。
// - wasDeliveredVerbatim(launch, built): agent-prompt.ts が生成・記録したプロンプト（built）が、ハーネスに記録された
//   実際の起動プロンプト（launch）に「追記はあっても削除・変更・並べ替えなし」で届いたかを判定する。
//   本番では lib/coverage.ts がエージェントの実行記録と役割を対応付ける際に呼ぶ。
// - findingsPointerOf(prompt): 起動プロンプト中の「既出指摘一覧ファイル（*.findings.md）」への read_file 参照を取り出す。
// - writeFindingsFile(): 指摘一覧ファイルを書き出し、失敗時は stderr に報告して null を返す（呼び出し元 agent-prompt.ts は一覧を直接埋め込む）。
// `type Mock` は import 文中で型だけを取り込む書き方（verbatimModuleSyntax 下で実行時 import を生まない）。

import { describe, it, expect, vi, type Mock } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  wasDeliveredVerbatim,
  findingsPointerOf,
  writeFindingsFile,
} from './prompt-record.js';
import { writeStderrLineSafe } from '../../../utils/stdioHelpers.js';

// 【補足】stdioHelpers の出力関数をモックに差し替え、実際の端末出力を抑止しつつ呼び出し内容を検査できるようにする。
// importOriginal で元のモジュールを読み込みスプレッドすることで、差し替えない関数は本物のまま残す（部分モック）。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('../../../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/stdioHelpers.js')>()),
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

// 【補足】agent-prompt が生成した「記録済みプロンプト」の見本。各テストはこれを加工して「届いたプロンプト」を作り、判定を確認する。
const BUILT = [
  'You are review agent `chunk 1 of 5` — the territory agent for lines 1-389.',
  '',
  '**Your brief is a file. Read it first — it is the whole of your instructions,',
  'and nothing in this message replaces it.**',
  '',
  '```',
  'read_file(file_path="/t/chunk-1.brief.md")',
  '```',
  '',
  'If you found nothing, say so **and say what you examined**.',
].join('\n');

describe('wasDeliveredVerbatim — you may add; you may not remove, alter or reorder', () => {
  // 【補足】完全一致なら合格する基本ケース。
  it('accepts the prompt delivered exactly', () => {
    expect(wasDeliveredVerbatim(BUILT, BUILT)).toBe(true);
  });

  // 【補足】スキルが指示する要約文の挿入（追記）は合格になることを確認。
  it('accepts the summary sentence the skill tells the caller to insert', () => {
    // Verbatim from a real Step 3B launch. The check used to fail this, and it is
    // the caller doing what it was asked.
    // 実際の Step 3B の起動記録からそのまま採った。
    // 呼び出し側は指示に従っていたが、以前の検査では失敗した。
    const delivered = BUILT.replace(
      'lines 1-389.\n',
      'lines 1-389.\n\nThis PR adds an automated CI failure patrol that scans ' +
        'stale PR failures, classifies them with an LLM, and acts on them.\n',
    );
    expect(wasDeliveredVerbatim(delivered, BUILT)).toBe(true);
  });

  // 【補足】改行位置の違い（2 行を 1 行に連結）は編集とみなさず合格になることを確認。
  it('accepts a re-wrapped line — a wrap is not an edit', () => {
    // Also verbatim from that run: the hard-wrapped sentence arrived on one line.
    // これも同じ実行の記録どおり。
    // 手動で改行していた文が1行で届いた。
    const delivered = BUILT.replace(
      '**Your brief is a file. Read it first — it is the whole of your instructions,\nand nothing in this message replaces it.**',
      '**Your brief is a file. Read it first — it is the whole of your instructions, and nothing in this message replaces it.**',
    );
    expect(wasDeliveredVerbatim(delivered, BUILT)).toBe(true);
  });

  // 【補足】前置き・後書きを付け足しても合格になることを確認。
  it('accepts a preamble and a postscript around it', () => {
    expect(
      wasDeliveredVerbatim(`Context: PR #6766.\n\n${BUILT}\n\nGo.`, BUILT),
    ).toBe(true);
  });

  // 【補足】1 行の削除は不合格になることを確認。
  it('rejects a dropped line — the rule that gets dropped is the one that matters', () => {
    // What actually happened when the whole brief was in the prompt: the delivered
    // copy kept the read and dropped the sentence that stops a whiff.
    // 指示書全体をプロンプトに含めたときの実例。
    // 届いた文面には読む指示が残ったが、何を調べたか書かずに済ませるのを防ぐ一文は消えていた。
    const delivered = BUILT.replace(
      'If you found nothing, say so **and say what you examined**.',
      '',
    );
    expect(wasDeliveredVerbatim(delivered, BUILT)).toBe(false);
  });

  // 【補足】数字 1 つの変更でも不合格になることを確認。
  it('rejects an altered line, however small the alteration', () => {
    const delivered = BUILT.replace('lines 1-389', 'lines 1-400');
    expect(wasDeliveredVerbatim(delivered, BUILT)).toBe(false);
  });

  // 【補足】ファイルパスを保ったままの言い換えは不合格になることを確認（旧来の「パスが含まれるか」検査の弱点への対策）。
  it('rejects a paraphrase that keeps the file paths', () => {
    // The failure mode a substring check on the diff path could never see: every
    // path survives, every rule does not.
    // 差分パスの部分文字列だけを調べても見つからない欠落。
    // すべてのパスが残っていても、すべての規則が残るとは限らない。
    const delivered = [
      'You are review agent `chunk 1 of 5`.',
      'Read /t/chunk-1.brief.md and follow it.',
      'read_file(file_path="/t/chunk-1.brief.md")',
      'If you find no issues, say "No issues found — reviewed chunk 1".',
    ].join('\n');
    expect(wasDeliveredVerbatim(delivered, BUILT)).toBe(false);
  });

  // 【補足】行の並べ替えは不合格になることを確認。
  it('rejects a reordering — the read must not follow the closing instruction', () => {
    const reordered = [
      'You are review agent `chunk 1 of 5` — the territory agent for lines 1-389.',
      'If you found nothing, say so **and say what you examined**.',
      '**Your brief is a file. Read it first — it is the whole of your instructions,',
      'and nothing in this message replaces it.**',
      '```',
      'read_file(file_path="/t/chunk-1.brief.md")',
      '```',
    ].join('\n');
    expect(wasDeliveredVerbatim(reordered, BUILT)).toBe(false);
  });

  // 【補足】起動プロンプトが空なら不合格。
  it('rejects an empty launch prompt', () => {
    expect(wasDeliveredVerbatim('', BUILT)).toBe(false);
  });

  // 【補足】記録側（built）が空や空白のみの場合も不合格（fail-closed）になることを確認。
  // 比較する行が 0 個だと「全行が含まれる」が自明に真になってしまうため、明示的に拒否する必要がある。
  it('fails closed on an EMPTY built prompt — the loop would be vacuously true', () => {
    // The one input that must not pass. `recordPrompt` swallows its write errors by
    // design, so a partial write leaves a zero-byte record — and `readRecordedPrompts`
    // stores that as `''`, not `undefined`, so the "no prompt was built" guard does
    // not catch it. A vacuously-true check would then credit the role to whichever
    // transcript the roster looked at first.
    // 必ず不合格にすべき入力。
    // recordPrompt は設計上、書き込みエラーを外に返さないため、途中で失敗すると0バイトの記録が残る。
    // readRecordedPrompts はこれを undefined ではなく空文字列として保存し、プロンプト未生成の判定では検出できない。
    // 比較対象の行がないだけで合格させると、名簿が最初に調べた実行記録にその役割が割り当てられる。
    expect(wasDeliveredVerbatim('anything at all', '')).toBe(false);
    expect(wasDeliveredVerbatim('anything at all', '   \n  \n ')).toBe(false);
  });
});

describe('findingsPointerOf — the list file a recorded launch points at', () => {
  // 【補足】独立した 1 行の read_file(file_path="...findings.md") から、指摘一覧ファイルのパスを取り出せることを確認。
  // 指示書（.brief.md）の参照は対象外。
  it('extracts the pointer from a findings-role block', () => {
    const prompt = [
      'You are review agent `verify`.',
      '',
      '```',
      'read_file(file_path="/t/verify--round-1--abc123.findings.md")',
      '```',
      '',
      '**Your brief is a file. Read it first.**',
      'read_file(file_path="/t/verify--abc123.brief.md")',
    ].join('\n');
    expect(findingsPointerOf(prompt)).toBe(
      '/t/verify--round-1--abc123.findings.md',
    );
  });

  it('returns null for a prompt with no findings pointer', () => {
    // A chunk agent's block: brief and diff only — and a `.brief.md` path can
    // never match the `.findings.md` suffix the pointer carries.
    // チャンク担当の起動ブロックには指示書と差分だけがある。
    // .brief.md のパスが、参照先を表す .findings.md の接尾辞に一致することはない。
    expect(findingsPointerOf(BUILT)).toBeNull();
  });

  // 【補足】埋め込まれた指摘本文の中で字下げ・文中に引用された read_file 参照は、本来の参照として拾わないことを確認。
  it('ignores a pointer-shaped line quoted inside an inlined findings list', () => {
    // The write-failure fallback inlines the list where the pointer would sit.
    // A finding entry there can quote a read_file pointer of ITS own (a finding
    // about this pipeline); the anchor must not mistake that quotation for the
    // pointer, or retirement would confine-and-read an earlier round's file and
    // flip a just-filed finding to an echo. A quoted pointer is indented or
    // embedded in prose, so a standalone-line anchor skips it.
    // 書き込み失敗時は参照行の位置に一覧を埋め込む。
    // この処理自体に関する指摘が、別の read_file 参照を引用する場合がある。
    // 引用を本来の参照と取り違えると、担当を終了するか決める際に、許可範囲を確認して前のラウンドのファイルを読み、今回の新しい指摘を既出扱いしてしまう。
    // 引用には字下げがあるか文章中に埋まっているので、独立した1行に限定すれば区別できる。
    const prompt = [
      'You are review agent `reverse-audit` (round 2).',
      '',
      '## Already confirmed — do not re-report these',
      '',
      '- **File:** src/review/prompt-record.ts:85 — a finding quoting the',
      '  pointer shape: `read_file(file_path="/t/old.findings.md")`',
      '- **Severity:** Suggestion',
      '',
      '**Your brief is a file. Read it first.**',
      'read_file(file_path="/t/reverse-audit--abc123.brief.md")',
    ].join('\n');
    expect(findingsPointerOf(prompt)).toBeNull();
  });
});

// 【補足】書き込み失敗を黙って握りつぶさないこと（stderr 報告 + null 返却）を検証する。
// beforeEach は import されていないが、vitest 設定の globals: true によりグローバルとして使える。
describe('writeFindingsFile — a failed write must not be silent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  // 【補足】ディレクトリが来るべき位置に通常ファイル（blocker）を置いて mkdir を失敗させ、
  // 戻り値が null であること、writeStderrLineSafe に失敗理由と「一覧を埋め込む」旨が出力されたことを確認する。
  // `as unknown as Mock` は TS の二段キャスト。モック化された関数として mock.calls（呼び出し引数の履歴）を参照するために使う。
  it('reports the failure on stderr and returns null so the caller inlines', () => {
    // The build must not die on an unwritable record dir — and it must not
    // point the round at a file that does not exist either: null is what
    // makes findingsSection fall back to inlining the list (the pre-#8597
    // shape), instead of 12-14 agents burning a round against a dead path.
    // A FILE where the record directory must sit makes mkdir fail. The
    // diagnostic goes through writeStderrLineSafe: this catch exists to keep
    // the build alive, so it must not throw out of it on EPIPE.
    // 記録先に書き込めなくても生成を続け、存在しないファイルをラウンドの参照先にしない。
    // null を返すと findingsSection が #8597 以前と同じく一覧を直接埋め込み、12～14エージェントが存在しないパスで1ラウンドを費やすのを防ぐ。
    // 記録ディレクトリの位置に通常ファイルを置き、mkdir を失敗させる。
    // 診断は writeStderrLineSafe を通す。
    // 生成を継続するための catch なので、EPIPE は再送出しない。
    const dir = mkdtempSync(join(tmpdir(), 'pr-ff-'));
    try {
      const blocker = join(dir, 'blocker');
      writeFileSync(blocker, 'a file where a directory would go');
      const planPath = join(blocker, 'plan.json');
      const p = writeFindingsFile(planPath, 'verify--abc', 'the list');
      expect(p).toBeNull();
      const calls = (writeStderrLineSafe as unknown as Mock).mock.calls.map(
        (c) => c[0] as string,
      );
      expect(
        calls.some((m) => m.includes('failed to write findings file')),
      ).toBe(true);
      expect(calls.some((m) => m.includes('inlining the list instead'))).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
