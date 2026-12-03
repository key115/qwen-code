/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

import { ClientError, NETWORK_FAILURE_CODE } from '../../clientError.js';
import { INFERENCE } from '../../endpoint/endpoint.js';
import type { IpResolver, IpSource, ResolvedIp } from '../../ip/ipResolver.js';
import {
  CustomRequest,
  type CreateCustomRequestOptions,
} from '../../request/customRequest.js';
import { CustomResponse } from '../../response/customResponse.js';
import { IpValve } from './ipValve.js';
import { BaseValve } from './valve.js';
import { runLogger } from '../../../utils/runLogger.js';

// 【補足】このファイルの役割: ipValve.ts の IpValve（宛先ホスト名ではなく、IpResolver が選んだ IP アドレスへ直接
// 接続させるバルブ）の単体テスト。現状 IpValve は本番のパイプライン組み立てには含まれず、このテストでのみ使われる。
// 検証観点:
// 1. IP の解決と後始末: 解決した IP を送信中だけリクエストに設定し、終わったら元に戻す（再試行時に解決し直すため）
// 2. 解決できない/失敗した場合はホスト名のまま送る（IP 解決は最適化であって必須ではない）
// 3. 送信結果の報告: 接続・タイムアウト等の回線失敗は failure、HTTP 応答あり・ユーザー中断は success
// テスト名は中国語なので、各テストの直前に日本語で意味を補っている。
//
// 【補足】SOURCE は IP の入手元（HTTP DNS）を表すダミー値。warnSpy は runLogger.warn の呼び出しを監視するスパイ
// （mockImplementation していないので本来の出力も行われる）。
const SOURCE = 'http-dns' as IpSource;
const warnSpy = vi.spyOn(runLogger, 'warn');

// 【補足】テスト用の後続バルブ:
// - CaptureValve: 受け取ったリクエストと、その時点で設定されていた IP を記録し、成功応答を返す
// - ThrowingValve: 指定のエラーを投げて送信失敗を再現する
// phaseError() は、どの段階（connect / timeout など）で失敗したかを phase プロパティに持つ回線エラーを作る。
class CaptureValve extends BaseValve {
  received?: CustomRequest;
  seenIp?: string;

  async invoke(request: CustomRequest, output: CustomResponse): Promise<void> {
    this.received = request;
    this.seenIp = request.ip;
    output.raw = new Response('ok');
  }
}

class ThrowingValve extends BaseValve {
  constructor(private readonly error: unknown) {
    super();
  }

  async invoke(): Promise<void> {
    throw this.error;
  }
}

function phaseError(phase: string): Error {
  return Object.assign(new Error(`wire down: ${phase}`), { phase });
}

function createRequest(
  options: Partial<CreateCustomRequestOptions> = {},
): CustomRequest {
  return new CustomRequest({
    operation: 'op',
    endpointType: INFERENCE,
    method: 'GET',
    origin: 'https://api.example.com',
    path: '/p',
    headers: {},
    streamResponse: false,
    idempotent: true,
    ...options,
  });
}

function resolverReturning(
  result: ResolvedIp | undefined,
): IpResolver & { resolve: ReturnType<typeof vi.fn> } {
  return { resolve: vi.fn().mockResolvedValue(result) };
}

function wire(valve: IpValve): CaptureValve {
  const next = new CaptureValve();
  valve.setNext(next);
  return next;
}

describe('IpValve', () => {
  // 【補足】テスト名の意味:「IP が事前指定されていなければ 1 つ解決してリクエストに書き込む」。
  // origin を引数に resolve() が 1 回呼ばれ、後続バルブにはその IP が見え、成功を報告し、終了後は IP が消えている。
  it('未预设 IP 时解析一个并写入请求', async () => {
    const report = vi.fn();
    const resolver = resolverReturning({
      ip: '203.0.113.5',
      source: SOURCE,
      report,
    });
    const valve = new IpValve(resolver);
    const next = wire(valve);
    const request = createRequest();

    await valve.invoke(request, CustomResponse.initial());

    expect(resolver.resolve).toHaveBeenCalledExactlyOnceWith(
      'https://api.example.com',
    );
    expect(next.seenIp).toBe('203.0.113.5');
    expect(report).toHaveBeenCalledWith({ outcome: 'success' });
    expect(request.ip).toBeUndefined();
  });

  // 【補足】テスト名の意味:「試行が終わったら IP を元に戻し、再度入ってきたときは解決し直す」。
  // 同じリクエストを 2 回通すと、2 回目は別の IP（.6）が選ばれる。リトライ時に失敗した IP に固執しないための仕組み。
  it('尝试结束后复原 IP，重入时重新解析', async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce({
        ip: '203.0.113.5',
        source: SOURCE,
        report: vi.fn(),
      })
      .mockResolvedValueOnce({
        ip: '203.0.113.6',
        source: SOURCE,
        report: vi.fn(),
      });
    const valve = new IpValve({ resolve });
    const next = wire(valve);
    const request = createRequest();

    await valve.invoke(request, CustomResponse.initial());
    expect(next.seenIp).toBe('203.0.113.5');
    expect(request.ip).toBeUndefined();

    await valve.invoke(request, CustomResponse.initial());

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(next.seenIp).toBe('203.0.113.6');
    expect(request.ip).toBeUndefined();
  });

  // 【補足】テスト名の意味:「IP が事前指定済みなら解決せず、そのアドレスを消すこともしない」（呼び出し側の指定を尊重）。
  it('已预设 IP 时不再解析，也不复原该地址', async () => {
    const resolver = resolverReturning(undefined);
    const valve = new IpValve(resolver);
    const next = wire(valve);
    const request = createRequest({ ip: '198.51.100.7' });

    await valve.invoke(request, CustomResponse.initial());

    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(next.seenIp).toBe('198.51.100.7');
    expect(request.ip).toBe('198.51.100.7');
  });

  // 【補足】テスト名の意味:「解決結果が無ければホスト名（ドメイン名）で送信する」。
  it('解析无结果时以域名发送', async () => {
    const valve = new IpValve(resolverReturning(undefined));
    const next = wire(valve);

    await valve.invoke(createRequest(), CustomResponse.initial());

    expect(next.seenIp).toBeUndefined();
  });

  // 【補足】テスト名の意味:「解決に失敗してもログに残すだけで、ホスト名で送信を続ける」。
  // 警告ログにはエラーの種類（error_type）だけを載せ、エラーメッセージ本文は載せないことも確認している。
  it('解析失败时只记日志，仍以域名发送', async () => {
    warnSpy.mockClear();
    const error = new Error('dns down');
    const resolver: IpResolver = { resolve: vi.fn().mockRejectedValue(error) };
    const valve = new IpValve(resolver);
    const next = wire(valve);

    await valve.invoke(createRequest(), CustomResponse.initial());

    expect(next.received).toBeDefined();
    expect(next.seenIp).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      '[ip] resolve failed; sending by hostname',
      { origin: 'https://api.example.com', error_type: 'Error' },
    );
  });

  // 【補足】テスト名の意味:「接続段階で失敗したら、解決結果へ failure を報告する」。
  // IpResolver は報告を元に不調な IP を避けるようになる。失敗時も finally で IP は元に戻される。
  it('连接阶段失败时向解析结果回投 failure', async () => {
    const report = vi.fn();
    const valve = new IpValve(
      resolverReturning({ ip: '203.0.113.5', source: SOURCE, report }),
    );
    valve.setNext(new ThrowingValve(phaseError('connect')));
    const request = createRequest();

    await expect(
      valve.invoke(request, CustomResponse.initial()),
    ).rejects.toThrow('wire down: connect');

    expect(report).toHaveBeenCalledExactlyOnceWith({ outcome: 'failure' });
    expect(request.ip).toBeUndefined();
  });

  // 【補足】テスト名の意味:「サーバーから応答を受け取ったら success を報告し、失敗カウントをクリアさせる」。
  // 429 などのエラーでも、statusCode があれば IP までは届いているので IP は健全とみなす。
  it('收到服务端响应时回投 success 以清掉失败计数', async () => {
    const report = vi.fn();
    const valve = new IpValve(
      resolverReturning({ ip: '203.0.113.5', source: SOURCE, report }),
    );
    valve.setNext(
      new ThrowingValve(
        Object.assign(new Error('HTTP 429'), { statusCode: 429 }),
      ),
    );

    await expect(
      valve.invoke(createRequest(), CustomResponse.initial()),
    ).rejects.toThrow('HTTP 429');

    expect(report).toHaveBeenCalledExactlyOnceWith({ outcome: 'success' });
  });

  // 【補足】テスト名の意味:「リクエストがキャンセルされたら success を報告する」（ユーザー中断は IP の責任ではない）。
  it('请求取消时回投 success', async () => {
    const report = vi.fn();
    const valve = new IpValve(
      resolverReturning({ ip: '203.0.113.5', source: SOURCE, report }),
    );
    const controller = new AbortController();
    controller.abort();
    valve.setNext(new ThrowingValve(new Error('aborted')));

    await expect(
      valve.invoke(
        createRequest({ signal: controller.signal }),
        CustomResponse.initial(),
      ),
    ).rejects.toThrow('aborted');

    expect(report).toHaveBeenCalledExactlyOnceWith({ outcome: 'success' });
  });

  // 【補足】テスト名の意味:「最初のデータ（首包）のタイムアウトが abort として表現された場合は failure を報告する」。
  // abort の理由が NETWORK_FAILURE_CODE の ClientError なので、ユーザー中断ではなくネットワーク起因と判定される。
  it('首包超时以 abort 表达时回投 failure', async () => {
    const report = vi.fn();
    const valve = new IpValve(
      resolverReturning({ ip: '203.0.113.5', source: SOURCE, report }),
    );
    const controller = new AbortController();
    const timeout = new ClientError(
      'inference.custom.stream: first payload timeout',
      { code: NETWORK_FAILURE_CODE },
    );
    controller.abort(timeout);
    valve.setNext(new ThrowingValve(timeout));

    await expect(
      valve.invoke(
        createRequest({ signal: controller.signal }),
        CustomResponse.initial(),
      ),
    ).rejects.toThrow('first payload timeout');

    expect(report).toHaveBeenCalledExactlyOnceWith({ outcome: 'failure' });
  });

  // 【補足】テスト名の意味:「（回線上の）タイムアウトも解決結果へ failure として報告する」。
  it('超时也向解析结果回投 failure', async () => {
    const report = vi.fn();
    const valve = new IpValve(
      resolverReturning({ ip: '203.0.113.5', source: SOURCE, report }),
    );
    valve.setNext(new ThrowingValve(phaseError('timeout')));

    await expect(
      valve.invoke(createRequest(), CustomResponse.initial()),
    ).rejects.toThrow('wire down: timeout');

    expect(report).toHaveBeenCalledExactlyOnceWith({ outcome: 'failure' });
  });

  // 【補足】テスト名の意味:「origin が無い場合は解決せず、ホスト名で送信する」（何の IP を引けばよいか分からないため）。
  it('origin 缺失时不解析，以域名发送', async () => {
    const resolver = resolverReturning({
      ip: '203.0.113.5',
      source: SOURCE,
      report: vi.fn(),
    });
    const valve = new IpValve(resolver);
    const next = wire(valve);

    await valve.invoke(
      createRequest({ origin: undefined }),
      CustomResponse.initial(),
    );

    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(next.seenIp).toBeUndefined();
  });
});
