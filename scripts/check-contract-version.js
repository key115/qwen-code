/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Every pull request that changes the public Managed Agent contract bumps
// its info.version by hand, and until #13804 nothing checked that number:
// on 2026-10-09 two in-flight pull requests declared 1.34.0 while main was
// already at 1.35.0, and the stall had reached main once before — #13163
// changed the document with no version movement at all. A duplicate Flyway
// version refuses to boot within minutes, but a regressed or stalled
// contract version breaks nothing at runtime; it silently misinforms every
// consumer that keys capability detection on it. This is the PR-time check
// of #13804, run by the SDK Java workflow's fast guard lane on every pull
// request: given the base ref's copy of the document and the merge
// result's copy, it fails when a CHANGED document declares a version equal
// to or below the base ref's, naming which of the two modes it is. The
// comparison keys on the documents' contents, not a changed-paths list, so
// a merge result whose copy already advanced (another pull request landed)
// reads as regressed-or-stalled instead of passing on a stale branch
// point; the version comparison itself is numeric per segment, so 1.9.0
// ranks below 1.37.0.
//
// 日本語
// 公開 Managed Agent 契約（OpenAPI 定義）を変更する PR は、その info.version を手作業で上げる。
// #13804 まではその番号を誰も検査していなかった: 2026-10-09 には、main がすでに 1.35.0 なのに
// 進行中の 2 本の PR が 1.34.0 を宣言しており、版が進まない問題は以前にも一度 main まで到達していた
// （#13163 はバージョンを一切動かさずにドキュメントを変更した）。Flyway のバージョン重複なら数分以内に
// 起動失敗として表に出るが、後退・停滞した契約バージョンは実行時には何も壊さず、それを基に機能検出を行う
// すべての利用者に黙って誤った情報を与える。これが #13804 の PR 時チェックで、SDK Java ワークフローの
// 高速ガードレーンからすべての PR で実行される。ベース ref のドキュメントとマージ結果のドキュメントを受け取り、
// 「変更された」ドキュメントがベース ref 以下のバージョンを宣言していれば失敗し、どちらの状態
// （同じ = 停滞、小さい = 後退）かを示す。比較は変更パス一覧ではなくドキュメントの内容で行うので、
// マージ結果側がすでに進んでいる場合（他の PR がマージ済み）は、古い分岐点に基づいて通過するのではなく
// 後退または停滞として扱われる。バージョン比較自体はセグメントごとの数値比較なので、1.9.0 は 1.37.0 より小さい。
//
// 【補足】このファイルの役割: `node scripts/check-contract-version.js <base 側ファイル> <head 側ファイル>` として
// CI（.github/workflows/ci.yml など）から呼ばれ、終了コード 0 = OK、1 = 失敗、2 = 使い方の誤り を返す。
// main への後続マージで状態が変わるケースは check-contract-open-prs.js が補完する。

import { existsSync, readFileSync } from 'node:fs';
import { compareVersions, documentVersion } from './contract-version-utils.js';
import { escapeWorkflowCommand } from './release-script-utils.js';

// The same binding check-flyway-migrations.js applies: a `::error::`
// command's data is runner-DECODED when the downloadable log is rendered,
// so nothing outside a path's real alphabet may reach it — every other
// byte becomes %XX first, with the shared helper's escape on top, so no
// decode pass can turn the text back into control bytes. A path reaching
// this script through its command line could otherwise smuggle a forged
// second `::error::` line into the log.
//
// 日本語
// check-flyway-migrations.js と同じ制限を適用する: `::error::` コマンドのデータは、ダウンロード可能なログを
// 表示する際にランナー側でデコードされるので、パスとして本来使われる文字以外は一切そこへ届いてはならない。
// それ以外のバイトはすべて先に %XX に変換し、その上に共通ヘルパーのエスケープを重ねるので、
// どのデコード処理を通っても制御文字に戻ることはない。そうしないと、コマンドライン経由でこのスクリプトに
// 渡されたパスが、偽の 2 行目の `::error::` をログに紛れ込ませることができてしまう。
// 【補足】例: 改行を含むファイル名 "a\n::error::偽" → "a%0A%3A%3Aerror..." のように無害化される。
const boundWorkflowPath = (text) =>
  escapeWorkflowCommand(
    String(text).replace(
      /[^A-Za-z0-9._/-]/g,
      (char) =>
        `%${char.codePointAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
    ),
  );

// 【補足】引数はちょうど 2 個（base、head のファイルパス）。過不足があれば使い方を表示して終了コード 2。
// fail() は GitHub Actions のエラー注釈形式でメッセージを出し、終了コード 1 で終わる。
// read() はファイルが無ければ空文字列を返す（後段で「無い／空」として明示的にエラーにする）。
const [baseFile, headFile, extra] = process.argv.slice(2);
if (!baseFile || !headFile || extra) {
  console.error(
    'usage: node scripts/check-contract-version.js <base-document> <head-document>',
  );
  process.exit(2);
}

const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};

const read = (file) =>
  existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
const base = read(baseFile);
const head = read(headFile);

// The head first: a renamed document empties both reads, and its message
// names what happened. A missing or empty base copy can only mean the
// fetch or the path itself rotted — answered as an error too, never a
// silent pass.
// head を先に調べる: ドキュメントがリネームされると両方の読み取りが空になるが、head 側のメッセージの方が
// 何が起きたかを正しく伝えられる。base 側が無い・空なのは、取得処理かパス自体が古くなった場合しかありえないので、
// これもエラーとして扱い、黙って通過させることはない。
if (!head) {
  fail(
    `${boundWorkflowPath(headFile)}: the contract document is missing or ` +
      'empty; if it moved, point this check at the new location',
  );
}
if (!base) {
  fail(
    `${boundWorkflowPath(baseFile)}: could not read the base ref's copy ` +
      'of the contract document; nothing to compare against',
  );
}

// Same bytes, same version: the pull request changed nothing the version
// exists to signal, even when the changed-paths list names the document.
// This arm runs before either copy is parsed so a baseline anomaly never
// blocks a pull request that makes no claim on it.
// バイトが同じならバージョンも同じ: 変更パス一覧にドキュメントが載っていても、この PR はバージョンが
// 知らせるべき変更を何もしていない。この分岐はどちらのパースよりも前に実行するので、
// ベース側に異常があっても、バージョンに関与しない PR がブロックされることはない。
if (head === base) {
  console.log(
    `${boundWorkflowPath(headFile)}: identical to the base ref's copy; no version check needed`,
  );
  process.exit(0);
}

// 【補足】ここからは内容が異なる場合。両方のドキュメントから info.version を取り出して比較する:
// head > base なら成功、head == base なら「進んでいない」、head < base なら「後退している」として失敗。
const headRead = documentVersion(head);
if (!headRead.version) {
  fail(
    `${boundWorkflowPath(headFile)}: the contract document ${headRead.error}`,
  );
}
const baseRead = documentVersion(base);
if (!baseRead.version) {
  fail(`${boundWorkflowPath(baseFile)}: the base ref's copy ${baseRead.error}`);
}

const order = compareVersions(headRead.version, baseRead.version);
if (order > 0) {
  console.log(
    `${boundWorkflowPath(headFile)}: info.version ${headRead.version} advances past ` +
      `the base ref's ${baseRead.version}`,
  );
  process.exit(0);
}
if (order === 0) {
  fail(
    `${boundWorkflowPath(headFile)} declares info.version ` +
      `${headRead.version}, which does not advance past the base ref's ` +
      `${baseRead.version} while the document changed; bump the version`,
  );
}
fail(
  `${boundWorkflowPath(headFile)} declares info.version ` +
    `${headRead.version}, which regresses below the base ref's ` +
    `${baseRead.version} while the document changed; bump info.version ` +
    `past ${baseRead.version}`,
);
