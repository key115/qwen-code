/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review resolve-anchors`: turn each finding's quoted code snippet into
// the line number GitHub needs, by matching it against the captured diff.
//
// Step 7 used to post the line number the review agent reported. GitHub rejects
// the entire Create Review call with a 422 if any one comment's line falls
// outside every hunk of its file — all-or-nothing — so a single miscounted
// anchor took every Critical in the review down with it, and the recovery path
// then *discarded* unanchorable Suggestions from the PR. This makes the number
// a computed value: the agent quotes the code (which it can see), the diff
// decides the line (which it cannot miscount).
//
// 日本語
// `qwen review resolve-anchors`: 各指摘が引用するコード片を取得済みの差分と照合し、GitHub が必要とする行番号に変換する。
// 以前の Step 7 はレビュー担当エージェントが報告した行番号をそのまま投稿していた。GitHub は、コメントのうち 1 件でも
// そのファイルのどのハンクにも入らない行を指すと、Create Review の呼び出し全体を 422 で拒否する（全部か無しか）。
// そのため数え間違えたアンカー 1 件がレビュー内のすべての Critical を道連れにし、さらにその後の復旧経路では
// 位置を特定できない Suggestion が PR から「捨てられて」いた。このコマンドは行番号を計算値にする:
// エージェントは（自分に見える）コードを引用し、行は（数え間違えようのない）差分が決める。
//
// 【補足】このファイルの役割: `qwen review resolve-anchors` サブコマンドの実装。
// 入力 JSON（[{id, path, anchor, line?}]）を検証し、./lib/anchors.ts の resolveAnchors() で
// 差分ファイル（fetch-pr / capture-local / plan-diff が出力した diffPath）と照合して、
// resolved / unmatched / stats を持つ JSON レポートを --out に書き出す。概要は stderr に出す。
// packages/cli/src/commands/review.ts で `.command(resolveAnchorsCommand)` として登録される。
// 入力は通常 `qwen review findings --to-anchors` （findings.ts）が書き出し、結果はスキルの Step 7 で指摘と ID で結び付け直される。

import type { CommandModule } from 'yargs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  resolveAnchors,
  type AnchorRequest,
  type AnchorResult,
} from './lib/anchors.js';

// 【補足】yargs が解析したコマンドライン引数（--diff, --input, --out）。いずれも必須のファイルパス。
interface ResolveAnchorsArgs {
  diff: string;
  input: string;
  out: string;
}

/** Every request carries an id, a path and a snippet; the rest is optional. */
// 各リクエストに必須なのは ID、パス、コード片。
// ほかの項目は任意。
// 【補足】JSON.parse 直後の unknown 型の値を検証して AnchorRequest[] に絞り込む。
// TypeScript の型は実行時に存在しない（Java のようにキャストで ClassCastException は起きない）ため、
// 外部入力は手作業で 1 項目ずつ検査する必要がある。不正なら位置とフィールド名入りの Error を投げる。
export function validateRequests(raw: unknown): AnchorRequest[] {
  if (!Array.isArray(raw)) {
    throw new Error('Input must be a JSON array of findings.');
  }
  const requests = raw.map((r, i) => {
    // `null` is an object to `typeof`, and indexing it throws a TypeError that
    // says nothing about which entry was wrong. Every other malformed input gets
    // a message naming the index and the field; this one deserves the same.
    // typeof null は 'object' であり、添字でアクセスすると、どの項目が間違っているか分からない TypeError になる。
    // 他の不正な入力と同様、配列の位置とフィールド名を知らせる。
    if (r === null || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(
        `Finding at index ${i} is ${JSON.stringify(r)}, not an object. ` +
          `Each entry needs {id, path, anchor} and may carry {line}.`,
      );
    }
    const o = r as Record<string, unknown>;
    for (const key of ['id', 'path', 'anchor'] as const) {
      if (typeof o[key] !== 'string' || o[key] === '') {
        throw new Error(
          `Finding at index ${i} is missing a non-empty string "${key}". ` +
            `Each entry needs {id, path, anchor} and may carry {line}.`,
        );
      }
    }
    // The same rule `findings`'s parseLocations applies: two validators in one
    // pipeline must not disagree, or an entry passes here and hard-fails there.
    // 同じ処理経路を通る findings の位置情報検証と同じ条件を使う。
    // ここで受理した値が後段の検証でエラーにならないよう、両者を一致させる。
    if (
      o['line'] !== undefined &&
      (typeof o['line'] !== 'number' ||
        !Number.isSafeInteger(o['line']) ||
        o['line'] <= 0)
    ) {
      throw new Error(`Finding "${o['id']}" has an invalid "line".`);
    }
    // 【補足】`...(cond ? {line} : {})` は条件付きでプロパティを含めるスプレッド構文の定石。
    // line が無いときはキー自体を作らない（undefined 値のキーを残さない）。
    return {
      id: o['id'] as string,
      path: o['path'] as string,
      anchor: o['anchor'] as string,
      ...(o['line'] !== undefined ? { line: o['line'] as number } : {}),
    };
  });

  // The report splits into `resolved` and `unmatched`, so the caller cannot
  // re-join by position — it joins by id. A duplicate id therefore pairs some
  // finding with another finding's line, and posts a comment on code it is not
  // about. Refuse it here rather than let it resolve into a plausible wrong
  // answer.
  // レポートは resolved と unmatched に分かれる。
  // 呼び出し側は並び順で元に戻せず、ID で対応付ける。
  // 同じ ID の指摘があると片方に他方の行番号を割り当て、無関係のコードにコメントを投稿しても成功したように見える。
  // このため重複 ID は最初に拒否する。
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const r of requests) {
    if (seen.has(r.id)) dupes.add(r.id);
    seen.add(r.id);
  }
  if (dupes.size > 0) {
    throw new Error(
      `Duplicate finding id(s): ${[...dupes].join(', ')}. Ids are how each ` +
        `resolution is matched back to its finding, so they must be unique.`,
    );
  }
  return requests;
}

// 【補足】コマンド本体。処理の流れ:
//   1. 差分ファイルと指摘 JSON を読み込む（失敗時は原因別のメッセージで Error）
//   2. validateRequests() で入力を検証し、resolveAnchors() で各コード片を差分の行に対応付ける
//   3. resolved / unmatched / stats（補正・曖昧・緩い一致・部分一致の件数）を JSON で --out に書く
//   4. 人間向けの要約と、補正・曖昧・未一致の詳細を stderr に出す
// 例外は yargs の handler からそのまま伝播し、上位で CLI エラーとして扱われる。
function runResolveAnchors(args: ResolveAnchorsArgs): void {
  let diffText: string;
  try {
    diffText = readFileSync(args.diff, 'utf8');
  } catch (err) {
    throw new Error(
      `Cannot read diff file ${args.diff}: ${(err as Error).message}`,
    );
  }

  // Two failures, two messages. One `try` around both told a user with a stray
  // trailing comma that their file "could not be read", and sent them looking at
  // permissions.
  // 読み取り失敗と解析失敗には別々のメッセージを返す。
  // まとめて try で囲むと、末尾に不要なカンマがある場合も「読み取り不能」と表示し、利用者に権限の問題だと思わせてしまう。
  let rawText: string;
  try {
    rawText = readFileSync(args.input, 'utf8');
  } catch (err) {
    throw new Error(
      `Cannot read findings file ${args.input}: ${(err as Error).message}`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Cannot parse findings file ${args.input} as JSON: ${
        (err as Error).message
      }`,
    );
  }

  const results = resolveAnchors(diffText, validateRequests(raw));
  const resolved = results.filter((r) => r.status === 'resolved');
  const unmatched = results.filter((r) => r.status === 'unmatched');

  const report = {
    resolved,
    unmatched,
    stats: {
      total: results.length,
      resolved: resolved.length,
      unmatched: unmatched.length,
      ambiguous: resolved.filter((r) => r.ambiguous).length,
      // A confident match a long way from where the agent said it was. The
      // finding is fine; the agent's counting was not. Worth seeing.
      // 確度の高い一致が報告された行から大きく離れている。
      // 指摘自体は妥当だが、エージェントの数え方にずれがあったことを示す。
      drifted: resolved.filter((r) => (r.drift ?? 0) > 0).length,
      loose: resolved.filter((r) => r.tier?.startsWith('loose')).length,
      // A fragment matched inside a longer hunk line — anchored, and the
      // weakest claim about WHICH line, so it is worth a second look.
      // 断片が長いハンク行の中で一致した場合。
      // 位置は付いたものの、どの行かを示す根拠は最も弱いため再確認する価値がある。
      substring: resolved.filter((r) => r.tier?.startsWith('substring')).length,
    },
  };

  // The directory of the path the CALLER chose, which is not necessarily
  // `.qwen/tmp` — `--out reports/anchors.json` is a legal request, and creating
  // the temp dir instead answered it with ENOENT.
  // 呼び出し側が選んだパスのディレクトリを作る。
  // --out reports/anchors.json も有効なので、常に .qwen/tmp を作ると ENOENT になってしまう。
  mkdirSync(dirname(resolve(args.out)), { recursive: true });
  writeFileSync(args.out, JSON.stringify(report, null, 2), 'utf8');
  writeStdoutLine(`Wrote resolved anchors to ${args.out}`);

  const s = report.stats;
  writeStderrLine(
    `Anchors: ${s.resolved}/${s.total} resolved` +
      (s.drifted ? `, ${s.drifted} corrected` : '') +
      (s.ambiguous ? `, ${s.ambiguous} ambiguous` : '') +
      (s.loose
        ? `, ${s.loose} matched only after normalising indentation`
        : '') +
      (s.substring
        ? `, ${s.substring} matched inside a longer hunk line`
        : '') +
      (s.unmatched ? `, ${s.unmatched} UNMATCHED` : ''),
  );
  for (const r of resolved as AnchorResult[]) {
    if ((r.drift ?? 0) > 0) {
      // Print the range, not just `line`. `drift` is measured against
      // `startLine`, so reporting the end line here reads as a contradiction
      // ("agent said 420, the snippet is at 420") on any multi-line anchor.
      // line だけでなく行範囲を出力する。
      // drift は startLine を基準に測るので、複数行の末尾の行だけを表示すると「報告は 420 行、コード片も 420 行」のようにつじつまが合わなく見える。
      const span =
        r.startLine === r.line ? `${r.line}` : `${r.startLine}-${r.line}`;
      writeStderrLine(
        `  corrected ${r.path}: agent said line ${r.claimedLine}, ` +
          `the snippet is at ${span}`,
      );
    }
    if (r.ambiguous) {
      writeStderrLine(
        `  ambiguous ${r.path}:${r.line} — the snippet appears ` +
          `${r.matchCount} times; picked the one nearest the agent's claim. ` +
          `A longer anchor would settle it.`,
      );
    }
  }
  for (const r of unmatched) {
    writeStderrLine(`  UNMATCHED ${r.id} (${r.path}): ${r.reason}`);
  }
}

// 【補足】yargs の CommandModule 定義。command / describe / builder（オプション定義）/ handler の
// 4 つを持つオブジェクトで、review.ts のサブコマンド一覧に登録される。
export const resolveAnchorsCommand: CommandModule = {
  command: 'resolve-anchors',
  describe:
    "Compute each finding's diff line from its quoted code snippet (never trust an agent's line number)",
  builder: (yargs) =>
    yargs
      .option('diff', {
        type: 'string',
        demandOption: true,
        describe:
          'Path to the captured diff (`diffPath` from fetch-pr / capture-local / plan-diff)',
      })
      .option('input', {
        type: 'string',
        demandOption: true,
        describe:
          "JSON array of findings: [{id, path, anchor, line?}]. `anchor` is a verbatim snippet from the diff; `line` is the agent's claim, used only to break ties.",
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path (will be overwritten)',
      }),
  handler: (argv) => {
    runResolveAnchors(argv as unknown as ResolveAnchorsArgs);
  },
};
