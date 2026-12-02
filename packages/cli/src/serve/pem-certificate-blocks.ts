/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PEM ファイル（NODE_EXTRA_CA_CERTS に指定する追加 CA 証明書など）のうち、
// ワーカーを起動するのと同じ Node 実行ファイルが「実際に読み込む」証明書ブロックを特定する。
// 自前の文字列パーサーではなく、子プロセスの Node（オラクル: oracle）に読み込ませて結果を問い合わせることで、
// OpenSSL の PEM 読み取り仕様との食い違いを避ける。
// 主な利用元: packages/cli/src/serve/run-qwen-serve.ts（loadableCertificates / ExtraCaInspectionError）、
// channel-worker-supervisor.ts（extractCertificateBlocks でワーカー用の証明書バンドルを作る）。
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】オラクル子プロセスの設定。ORACLE_SOURCE は `node -e` で実行する CommonJS スクリプトで、
// tls.getCACertificates('extra')（Node 22.15 以降）があれば読み込まれた追加 CA 証明書の PEM 配列を、
// 無ければ { legacy: true } を JSON で stdout に出力する。
const NODE_EXTRA_CA_CERTS_ENV = 'NODE_EXTRA_CA_CERTS';
const ORACLE_TIMEOUT_MS = 10_000;
const ORACLE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const ORACLE_SOURCE = `
const tls = require('node:tls');
if (typeof tls.getCACertificates === 'function') {
  process.stdout.write(JSON.stringify({
    certificates: tls.getCACertificates('extra'),
  }));
} else {
  tls.createSecureContext();
  process.stdout.write(JSON.stringify({ legacy: true }));
}
`;

/** A block the loader takes, in canonical PEM and as its parsed certificate. （ローダーが受け入れたブロック。正規化された PEM と、解析済みの証明書の両方を持つ） */
interface ScannedCertificateBlock {
  block: string;
  certificate: X509Certificate;
}

/**
 * The inspection produced no verdict. Callers must treat this as "could not
 * answer", never as "the loader takes nothing": collapsing an inspection that
 * could not run into an empty verdict made consumers strip operator trust
 * roots from worker bundles and blame file contents that were never judged.
 *
 * 日本語
 * 検査が判定を出せなかったことを表す。呼び出し側はこれを「答えられなかった」として扱わなければならず、
 * 決して「ローダーは何も受け入れない」と解釈してはならない。実行できなかった検査を空の判定に潰してしまうと、
 * 利用側がワーカーのバンドルから運用者の信頼ルート（trust root）を取り除いたり、
 * 判定すらされていないファイル内容のせいにしたりしていた。
 */
export class ExtraCaInspectionError extends Error {}

// 【補足】Node が古く（22.15.0 未満）証明書一覧を取得できない場合の例外。
class LegacyExtraCaInspectionError extends ExtraCaInspectionError {
  constructor() {
    super('Inspecting NODE_EXTRA_CA_CERTS requires Node.js 22.15.0 or newer.');
  }
}

// 【補足】オラクルの起動失敗・異常終了・出力の解析失敗など、判定前に失敗した場合の例外。
class FailedExtraCaInspectionError extends ExtraCaInspectionError {
  constructor() {
    super(
      'Inspecting NODE_EXTRA_CA_CERTS failed before its contents could be judged.',
    );
  }
}

/**
 * Ask the same Node executable that launches workers which certificates its
 * `NODE_EXTRA_CA_CERTS` loader accepts. OpenSSL's PEM reader has byte-buffer,
 * NUL, BOM, header and prefix-loading semantics that cannot be reproduced by
 * a string parser without drifting from the worker runtime.
 *
 * 日本語
 * ワーカーを起動するのと同じ Node 実行ファイルに、その `NODE_EXTRA_CA_CERTS` ローダーがどの証明書を
 * 受け入れるかを問い合わせる。OpenSSL の PEM リーダーには、バイトバッファ・NUL・BOM・ヘッダー・
 * 先頭部分だけの読み込みといった独特の仕様があり、文字列パーサーで再現しようとするとワーカーの
 * 実行環境との食い違いが生じてしまう。
 * 【補足】手順:
 * 1. sourcePath があればそのファイルを、無ければ一時ディレクトリに内容を書き出して（権限 0600）使う。
 * 2. 環境変数 NODE_EXTRA_CA_CERTS にそのパスを設定し、NODE_OPTIONS（大文字小文字を問わず）を除去して
 *    オラクルを spawnSync で同期実行する（10 秒タイムアウト、出力上限 16MiB）。
 * 3. certificates があれば各 PEM を X509Certificate として解析して返す。legacy なら Legacy 例外。
 * 4. それ以外の異常はすべて FailedExtraCaInspectionError にまとめる。一時ディレクトリは finally で削除する。
 */
function scanCertificateBlocks(
  contents: string,
  sourcePath?: string,
): ScannedCertificateBlock[] {
  // Production already has a source file. Reuse it so a SIGKILL cannot leave
  // a second copy of private-key material from a combined serving PEM behind.
  // 本番では元のファイルが既にあるので、それを再利用する。こうすれば SIGKILL されても、秘密鍵を含む
  // 結合済みのサーバー用 PEM の 2 つ目のコピーが（一時ファイルとして）残ることがない。
  let dir: string | undefined;
  try {
    dir = sourcePath
      ? undefined
      : mkdtempSync(join(tmpdir(), 'qwen-ca-oracle-'));
    const certPath = sourcePath ?? join(dir!, 'extra-ca.pem');
    if (dir) writeFileSync(certPath, contents, { mode: 0o600 });
    const oracleEnv: NodeJS.ProcessEnv = {
      ...process.env,
      [NODE_EXTRA_CA_CERTS_ENV]: certPath,
    };
    for (const key of Object.keys(oracleEnv)) {
      if (key.toUpperCase() === 'NODE_OPTIONS') delete oracleEnv[key];
    }
    const result = spawnSync(
      process.execPath,
      ['--no-deprecation', '--input-type=commonjs', '-e', ORACLE_SOURCE],
      {
        encoding: 'utf8',
        env: oracleEnv,
        maxBuffer: ORACLE_MAX_BUFFER_BYTES,
        timeout: ORACLE_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    if (result.error || result.status !== 0) {
      throw new FailedExtraCaInspectionError();
    }
    const parsed: unknown = JSON.parse(result.stdout);
    if (typeof parsed !== 'object' || parsed === null) {
      throw new FailedExtraCaInspectionError();
    }
    const certificates = Reflect.get(parsed, 'certificates');
    if (certificates !== undefined) {
      if (
        !Array.isArray(certificates) ||
        !certificates.every((item) => typeof item === 'string')
      ) {
        throw new FailedExtraCaInspectionError();
      }
      return certificates.map((block) => ({
        block: block.trimEnd(),
        certificate: new X509Certificate(block),
      }));
    }
    if (Reflect.get(parsed, 'legacy') !== true) {
      throw new FailedExtraCaInspectionError();
    }
    // Older Node 22 releases expose no certificate list. Their byte-oriented
    // loader cannot be reproduced by a string parser without drifting, so do
    // not silently remove operator trust roots from worker bundles.
    // 古い Node 22 のリリースは証明書一覧を公開していない。そのバイト指向のローダーは文字列パーサーで
    // 食い違いなく再現できないので、ワーカーのバンドルから運用者の信頼ルートを黙って取り除くことはしない。
    throw new LegacyExtraCaInspectionError();
  } catch (error) {
    if (error instanceof ExtraCaInspectionError) throw error;
    // A truncated stdout, an unmodellable answer, a failed temp write —
    // anything short of a clean oracle verdict is "could not answer", never
    // "the loader takes nothing". Returning [] here used to be
    // indistinguishable from a genuinely unloadable file.
    // 途中で切れた stdout、解釈できない応答、一時ファイルの書き込み失敗など、オラクルからのきれいな判定に
    // 満たないものはすべて「答えられなかった」であり、決して「ローダーは何も受け入れない」ではない。
    // 以前はここで [] を返していたため、本当に読み込めないファイルと区別できなかった。
    throw new FailedExtraCaInspectionError();
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort: a tmp cleaner may already have taken it.
        // ベストエフォート: 一時ファイルの掃除処理が既に削除している可能性がある。
      }
    }
  }
}

/**
 * The certificate blocks a worker's `NODE_EXTRA_CA_CERTS` loader takes from
 * `contents`, in file order, or `undefined` when it takes none. Throws an
 * `ExtraCaInspectionError` when the inspection itself cannot run.
 *
 * 日本語
 * ワーカーの `NODE_EXTRA_CA_CERTS` ローダーが `contents` から受け入れる証明書ブロック（ファイル内の順序どおり）。
 * 1 つも受け入れない場合は `undefined`。検査自体を実行できない場合は `ExtraCaInspectionError` を投げる。
 */
export function extractCertificateBlocks(
  contents: string,
  sourcePath?: string,
): string[] | undefined {
  const scanned = scanCertificateBlocks(contents, sourcePath);
  return scanned.length > 0 ? scanned.map((entry) => entry.block) : undefined;
}

/**
 * The certificates a worker's loader takes from `contents`, or `undefined`
 * when it takes none of them. Throws an `ExtraCaInspectionError` when the
 * inspection itself cannot run.
 *
 * 日本語
 * ワーカーのローダーが `contents` から受け入れる証明書（解析済みの X509Certificate）。1 つも受け入れない
 * 場合は `undefined`。検査自体を実行できない場合は `ExtraCaInspectionError` を投げる。
 */
export function loadableCertificates(
  contents: string,
  sourcePath?: string,
): X509Certificate[] | undefined {
  const scanned = scanCertificateBlocks(contents, sourcePath);
  return scanned.length > 0
    ? scanned.map((entry) => entry.certificate)
    : undefined;
}
