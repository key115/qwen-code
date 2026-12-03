/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness Pod の Kubernetes プローブ／preStop フックとして実行されるスクリプト。
// harness-pool.yaml から `node /opt/qwen/harness-probe.mjs <mode>` の形で呼ばれ、終了コード 0 で成功、1 で失敗を表す。
// mode の種類:
// - live: livenessProbe。/health が ok かを確認するだけ
// - startup / ready: startupProbe / readinessProbe。/capabilities の契約（インスタンス ID・capability ダイジェスト・
//   プロトコル版・bootId・必要な機能）を検証し、ready では状態が ACCEPTING（新規受付中）であることも要求
// - drain: preStop。インスタンスに drain（新規受付停止と処理の退避）を依頼し、DRAINED になるまで最大 90 秒待つ
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
import { randomUUID } from 'node:crypto';
import console from 'node:console';
import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';

// 【補足】qwen serve は同じコンテナ内の 127.0.0.1:4170 で待ち受けている（harness-launcher.mjs 参照）。
// deadline はプローブ全体の締め切り（drain は 90 秒、それ以外は 3 秒）。
const { fetch, AbortSignal } = globalThis;
const origin = 'http://127.0.0.1:4170';
const prefix = '/internal/hosted-harness/v1';
const mode = process.argv[2];
const deadline = Date.now() + (mode === 'drain' ? 90_000 : 3_000);

try {
  const token = (
    await readFile('/etc/qwen/secrets/harness-token', 'utf8')
  ).trim();
  if (!token || /[\r\n\0]/u.test(token)) throw new Error('Invalid token.');
  // 【補足】qwen serve への HTTP リクエストのヘルパー。body があれば POST（JSON）、無ければ GET。
  // bootId を渡すと、プロトコル版と bootId のヘッダーを付ける（再起動前の別インスタンスへの誤操作を防ぐため【推測】）。
  // AbortSignal.timeout で 1 リクエスト最大 2.5 秒、かつ全体の締め切りを超えないようにする。
  const request = async (path, bootId, body) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(bootId
          ? {
              'X-Qwen-Harness-Protocol-Version': '1',
              'X-Qwen-Harness-Boot-Id': bootId,
            }
          : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(
        Math.max(1, Math.min(2500, deadline - Date.now())),
      ),
    });
    const value = await response.json();
    return { response, value };
  };
  if (mode === 'live') {
    const { response, value } = await request('/health');
    if (!response.ok || value.status !== 'ok')
      throw new Error('Health refused.');
  } else {
    if (!['startup', 'ready', 'drain'].includes(mode))
      throw new Error('Unknown probe.');
    const capabilities = await request('/capabilities');
    const contract = capabilities.value.hostedHarness;
    if (
      !capabilities.response.ok ||
      !contract ||
      contract.instanceId !== process.env.QWEN_HOSTED_HARNESS_INSTANCE_ID ||
      contract.capabilityDigest !==
        process.env.QWEN_HOSTED_HARNESS_CAPABILITY_DIGEST ||
      contract.protocolVersions?.current !== 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        contract.bootId ?? '',
      ) ||
      !contract.features?.includes('harness-pool-owner/1') ||
      !contract.features?.includes('harness-instance-lifecycle/1')
    )
      throw new Error('Pool contract unavailable.');
    // 【補足】インスタンスの現在状態（ACCEPTING / DRAINED など）を取得し、形式・instanceId・bootId が
    // 先ほどの契約と一致することを確認する。
    const readInstance = async () => {
      const result = await request(`${prefix}/instance`, contract.bootId);
      if (
        !result.response.ok ||
        result.value.format !== 'qwen-hosted-harness-instance/1' ||
        result.value.instanceId !== contract.instanceId ||
        result.value.bootId !== contract.bootId
      )
        throw new Error('Instance generation unavailable.');
      return result.value;
    };
    let instance = await readInstance();
    if (mode === 'ready' && instance.state !== 'ACCEPTING')
      throw new Error('Quiescing.');
    if (mode === 'drain') {
      if (instance.state === 'ACCEPTING') {
        // 【補足】drain 操作の ID をファイルに保存して再利用する。preStop が再実行されても同じ operationId で
        // 依頼するので、サーバー側で同じ drain として扱われる（冪等性）。bootId が違う＝再起動後なら新規に作る。
        const path = '/var/run/qwen/drain-operation.json';
        let body;
        try {
          const saved = JSON.parse(await readFile(path, 'utf8'));
          if (saved.expectedBootId === contract.bootId) body = saved;
        } catch {
          /* A new boot creates its own drain identity. */
          // 新しい起動（boot）では、その起動用の drain ID を新たに作る（保存ファイルが無い・壊れている場合もここに来る）。
        }
        body ??= { operationId: randomUUID(), expectedBootId: contract.bootId };
        await writeFile(path, JSON.stringify(body), { mode: 0o600 });
        const result = await request(
          `${prefix}/instance:drain`,
          contract.bootId,
          body,
        );
        // Another authenticated controller can already own this boot's drain.
        // 認証済みの別のコントローラーが、この起動の drain を既に開始している場合がある。
        // 【補足】そのため 202（受理）以外でも、drain 競合（hosted_harness_drain_conflict）なら失敗にせず待機に進む。
        if (
          result.response.status !== 202 &&
          result.value.code !== 'hosted_harness_drain_conflict'
        )
          throw new Error('Drain refused.');
      }
      // 【補足】締め切りまで 500ms 間隔で状態を確認し、DRAINED になったら終了する。
      while (Date.now() < deadline) {
        instance = await readInstance();
        if (instance.state === 'DRAINED') break;
        await setTimeout(Math.min(500, Math.max(1, deadline - Date.now())));
      }
      if (instance.state !== 'DRAINED')
        throw new Error('Drain deadline elapsed.');
    }
  }
} catch {
  console.error(`Hosted Harness ${mode ?? 'unknown'} probe did not pass.`);
  process.exitCode = 1;
}
