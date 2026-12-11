import axios from 'axios';
import {
  SanshainClient,
  VersionConflictError,
  UnknownVersionError,
  AbsentEndpointError,
  GIT_BRANCH_DROPPED_WARNING,
  REQUIRES_HASH_DROPPED_WARNING,
  warningsOf,
} from '../src/api';

import http from 'http';
import { MockedHttp, closed, listening, useRealHttp, nthCall } from './http';

jest.mock('axios');
const mockedAxios = axios as unknown as MockedHttp;

describe('Sanshain API Client', () => {
  let client: SanshainClient;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.create.mockReturnValue(mockedAxios);
    client = new SanshainClient('http://localhost:3000', 'test-token');
  });

  it('should send stability and no branch-era fields on provide', async () => {
    const responseBody = {
      version: '1.2.0',
      stability: 'snapshot',
      content_hash: 'sha256:abc',
      changes: { inserts: 3, updates: 0, deletes: 0 },
    };
    mockedAxios.post.mockResolvedValue({ status: 202, data: JSON.stringify(responseBody), headers: {} });

    const result = await client.provide({
      producername: 'test-service',
      openapi_yaml: 'spec: content',
      stability: 'snapshot',
    });

    expect(result).toEqual(responseBody);
    expect(mockedAxios.post).toHaveBeenCalledWith('/provide', expect.any(Object), expect.any(Object));
    const sentPayload = nthCall(mockedAxios.post, 0)[1];
    expect(sentPayload.producername).toBe('test-service');
    expect(sentPayload.stability).toBe('snapshot');
    expect(sentPayload).not.toHaveProperty('branch');
    expect(sentPayload).not.toHaveProperty('base_version');
    expect(sentPayload).not.toHaveProperty('force');
    expect(sentPayload).not.toHaveProperty('api_type');
  });

  it('should send the pinned version and no branch/timeout on require', async () => {
    mockedAxios.get.mockResolvedValue({ status: 200, data: 'yaml content', headers: {} });

    const content = await client.require('client', 'service', '1.2.0', '/path', 'GET');

    expect(content.content).toBe('yaml content');
    expect(mockedAxios.get).toHaveBeenCalledWith(
      '/require',
      expect.objectContaining({
        params: {
          consumername: 'client',
          producername: 'service',
          version: '1.2.0',
          path: '/path',
          method: 'GET',
          dry_run: undefined,
        },
      }),
    );
    const sentParams = nthCall(mockedAxios.get, 0)[1].params;
    expect(sentParams).not.toHaveProperty('branch');
    expect(sentParams).not.toHaveProperty('timeout');
  });

  it('should send the pinned version on require-bundle', async () => {
    mockedAxios.post.mockResolvedValue({ status: 200, data: 'merged yaml', headers: {} });

    const payload = {
      consumername: 'client',
      producername: 'service',
      version: '2.0.1',
      endpoints: [{ path: '/p', method: 'GET' }],
    };
    const content = await client.requireBundle(payload);

    expect(content.content).toBe('merged yaml');
    expect(mockedAxios.post).toHaveBeenCalledWith(
      '/require-bundle',
      { ...payload, api_type: 'openapi' },
      expect.any(Object),
    );
    const sentPayload = nthCall(mockedAxios.post, 0)[1];
    expect(sentPayload).not.toHaveProperty('branch');
    expect(sentPayload).not.toHaveProperty('timeout');
  });

  it('carries the rule of a 409 (2.22.0), and none from an older service', async () => {
    mockedAxios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.22.0' }), headers: {} });
    const refused = (body: object) => {
      mockedAxios.post.mockRejectedValueOnce({ response: { status: 409, data: JSON.stringify(body), headers: {} } });
      return client
        .provide({ producername: 'orders', openapi_yaml: 'spec', stability: 'snapshot' })
        .catch((e: unknown) => e);
    };

    const ruled = (await refused({
      error: 'breaking',
      proposed_version: '2.0.0',
      rule: 'breaking_without_major',
    })) as VersionConflictError;
    expect(ruled).toBeInstanceOf(VersionConflictError);
    expect(ruled.rule).toBe('breaking_without_major');

    const old = (await refused({ error: 'breaking', proposed_version: '2.0.0' })) as VersionConflictError;
    expect(old.rule).toBeUndefined();
    const odd = (await refused({ error: 'breaking', rule: 7 })) as VersionConflictError;
    expect(odd.rule).toBeUndefined();
  });

  it('posts the compatibility report and reads its answer, null from an older service', async () => {
    const report = { explanation: 'Compatible.', breaks: [], accepted: true, baseline: null };
    mockedAxios.post.mockResolvedValueOnce({ status: 200, data: JSON.stringify(report), headers: {} });

    const answer = await client.compatibilityReport({ producername: 'orders', content: 'a\r\nb', api_type: 'openapi' });

    expect(answer).toEqual(report);
    expect(nthCall(mockedAxios.post, 0)[0]).toBe('/compatibility-report');
    expect(nthCall(mockedAxios.post, 0)[1]).toEqual({ producername: 'orders', content: 'a\nb', api_type: 'openapi' });

    mockedAxios.post.mockRejectedValueOnce({ response: { status: 404, data: '', headers: {} } });
    await expect(client.compatibilityReport({ producername: 'orders', content: 'x' })).resolves.toBeNull();
  });

  it('should surface the server message and proposed_version on 409', async () => {
    mockedAxios.post.mockRejectedValue({
      response: {
        status: 409,
        data: JSON.stringify({
          error: 'version 1.2.0 is GA and immutable',
          proposed_version: '1.3.0',
        }),
        headers: {},
      },
    });
    // The lazy /version diagnosis runs on failure; a 2.x server keeps the 409.
    mockedAxios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.0.0' }), headers: {} });

    const promise = client.provide({
      producername: 'test-service',
      openapi_yaml: 'spec: content',
      stability: 'ga',
    });

    await expect(promise).rejects.toBeInstanceOf(VersionConflictError);
    await promise.catch((error: unknown) => {
      const conflict = error as VersionConflictError;
      expect(conflict.message).toContain('version 1.2.0 is GA and immutable');
      expect(conflict.proposedVersion).toBe('1.3.0');
    });
  });

  it('should replace the error with an upgrade hint when the server is pre-2.0', async () => {
    mockedAxios.post.mockRejectedValue({
      response: {
        status: 400,
        data: JSON.stringify({ error: 'missing field branch' }),
        headers: {},
      },
    });
    mockedAxios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '1.7.3' }), headers: {} });

    await expect(
      client.provide({
        producername: 'test-service',
        openapi_yaml: 'spec: content',
        stability: 'snapshot',
      }),
    ).rejects.toThrow(
      'Sanshain server at http://localhost:3000 is 1.7.3; this client requires Sanshain 2.x — upgrade the server.',
    );
    expect(mockedAxios.get).toHaveBeenCalledWith('/version', expect.any(Object));
  });

  it('names the server in the upgrade hint without the password of its URL', async () => {
    const withPassword = new SanshainClient('http://ci:pw-in-url@localhost:3000', 'test-token');
    mockedAxios.post.mockRejectedValue({ response: { status: 400, data: '{}', headers: {} } });
    mockedAxios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '1.7.3' }), headers: {} });

    await expect(
      withPassword.provide({ producername: 'test-service', openapi_yaml: 'spec: content', stability: 'snapshot' }),
    ).rejects.toThrow('Sanshain server at http://localhost:3000/ is 1.7.3;');
  });

  it('should only check the server version once per client instance', async () => {
    mockedAxios.get
      .mockRejectedValueOnce({
        response: { status: 404, data: JSON.stringify({ error: 'unknown version' }), headers: {} },
      })
      .mockResolvedValueOnce({ status: 200, data: JSON.stringify({ version: '2.1.0' }), headers: {} })
      .mockRejectedValueOnce({
        response: { status: 404, data: JSON.stringify({ error: 'unknown version' }), headers: {} },
      });

    await expect(client.require('c', 'p', '9.9.9', '/x', 'GET')).rejects.toBeInstanceOf(UnknownVersionError);
    await expect(client.require('c', 'p', '9.9.9', '/x', 'GET')).rejects.toBeInstanceOf(UnknownVersionError);

    const versionCalls = mockedAxios.get.mock.calls.filter((call) => call[0] === '/version');
    expect(versionCalls).toHaveLength(1);
  });

  it('should explain a 404 as an unknown producer or version', async () => {
    mockedAxios.get
      .mockRejectedValueOnce({
        response: { status: 404, data: JSON.stringify({ error: 'no such version 9.9.9' }), headers: {} },
      })
      .mockResolvedValueOnce({ status: 200, data: JSON.stringify({ version: '2.0.0' }), headers: {} });

    const promise = client.require('client', 'service', '9.9.9', '/path', 'GET');
    await expect(promise).rejects.toBeInstanceOf(UnknownVersionError);
    await promise.catch((error: unknown) => {
      const { message } = error as Error;
      expect(message).toContain('Unknown producer or version (404)');
      expect(message).toContain('no such version 9.9.9');
      expect(message).toContain('check the pinned version');
    });
  });

  it('should explain a 410 as a deliberately absent endpoint', async () => {
    mockedAxios.get
      .mockRejectedValueOnce({
        response: { status: 410, data: JSON.stringify({ error: 'endpoint GET /path absent from 1.0.0' }), headers: {} },
      })
      .mockResolvedValueOnce({ status: 200, data: JSON.stringify({ version: '2.0.0' }), headers: {} });

    const promise = client.require('client', 'service', '1.0.0', '/path', 'GET');
    await expect(promise).rejects.toBeInstanceOf(AbsentEndpointError);
    await promise.catch((error: unknown) => {
      const { message } = error as Error;
      expect(message).toContain('Absent endpoint (410)');
      expect(message).toContain('deliberately does not include');
    });
  });
});

describe('Sanshain-Warning collection', () => {
  it('reads the separate header lines from the raw response, never splitting a joined value', () => {
    expect(warningsOf({ headers: {} })).toEqual([]);
    expect(warningsOf({ headers: { 'sanshain-warning': 'a, b' } })).toEqual(['a, b']);
    expect(warningsOf({ headers: { 'sanshain-warning': ['a, b', 'c'] } })).toEqual(['a, b', 'c']);
    expect(
      warningsOf({
        headers: { 'sanshain-warning': 'a, b, c' },
        request: { res: { headersDistinct: { 'sanshain-warning': ['a, b', 'c'] } } },
      }),
    ).toEqual(['a, b', 'c']);
  });

  it('collects from success and error responses, and takeWarnings forgets them', async () => {
    jest.clearAllMocks();
    mockedAxios.create.mockReturnValue(mockedAxios);
    const client = new SanshainClient('http://localhost:3000');
    mockedAxios.get.mockResolvedValueOnce({ status: 200, data: 'x', headers: { 'sanshain-warning': 'one' } });
    await client.require('c', 'p', '1.0.0', '/x', 'GET');
    expect(client.takeWarnings()).toEqual(['one']);
    expect(client.takeWarnings()).toEqual([]);

    mockedAxios.post.mockRejectedValueOnce({
      response: { status: 500, data: '{}', headers: { 'sanshain-warning': 'two' } },
    });
    mockedAxios.get.mockResolvedValueOnce({ status: 200, data: JSON.stringify({ version: '2.4.0' }), headers: {} });
    await expect(client.provide({ producername: 'p', openapi_yaml: 'x', stability: 'snapshot' })).rejects.toThrow();
    expect(client.takeWarnings()).toEqual(['two']);
  });

  it('a catalog without recorded counts as recorded', async () => {
    jest.clearAllMocks();
    mockedAxios.create.mockReturnValue(mockedAxios);
    const client = new SanshainClient('http://localhost:3000');
    mockedAxios.put.mockResolvedValueOnce({
      status: 200,
      data: JSON.stringify({ system: 's', trunk: false, resources: [] }),
      headers: {},
    });
    expect((await client.pushCatalog('s', 'x')).recorded).toBe(true);
    mockedAxios.put.mockResolvedValueOnce({
      status: 200,
      data: JSON.stringify({ system: 's', trunk: false, resources: [], recorded: false }),
      headers: {},
    });
    expect((await client.pushCatalog('s', 'x')).recorded).toBe(false);
  });

  it('a tagged catalog push sends its Sanshain tag, and drops it for a service before 2.20.0', async () => {
    jest.clearAllMocks();
    mockedAxios.create.mockReturnValue(mockedAxios);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new SanshainClient('http://localhost:3000');
    mockedAxios.put
      .mockRejectedValueOnce({
        response: {
          status: 422,
          data: 'Failed to deserialize the JSON body into the target type: unknown field `tag`, expected one of `catalog_info_yaml`, `trunk`',
          headers: {},
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: JSON.stringify({ system: 's', trunk: false, resources: [] }),
        headers: {},
      });

    const pushed = await client.pushCatalog('s', 'x', { tag: 'release-7' });

    expect(pushed.recorded).toBe(true);
    expect(nthCall(mockedAxios.put, 0)[1]).toEqual({ catalog_info_yaml: 'x', tag: 'release-7' });
    expect(nthCall(mockedAxios.put, 1)[1]).toEqual({ catalog_info_yaml: 'x' });
    expect(warn).toHaveBeenCalledWith(
      '⚠ Sanshain Service before 2.20.0 does not take the catalog tag; pushed without it',
    );
    expect(client.takeWarnings()).toEqual([]);
    warn.mockRestore();
  });

  describe('text from the server is made printable', () => {
    const forged = 'boom\n✓ Provided svc 9.9.9\u001b[2K\r\u009b\u007f\tend';
    const shown = 'boom?✓ Provided svc 9.9.9?[2K???\tend';
    let client: SanshainClient;

    beforeEach(() => {
      jest.clearAllMocks();
      mockedAxios.create.mockReturnValue(mockedAxios);
      client = new SanshainClient('http://localhost:3000');
    });

    it('in an error message and a proposed version', async () => {
      mockedAxios.post.mockRejectedValue({
        response: { status: 409, data: JSON.stringify({ error: forged, proposed_version: '1.3.0\nx' }), headers: {} },
      });
      mockedAxios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.0.0' }), headers: {} });

      const error = (await client
        .provide({ producername: 'p', openapi_yaml: 'x', stability: 'ga' })
        .catch((e: unknown) => e)) as VersionConflictError;

      expect(error).toBeInstanceOf(VersionConflictError);
      expect(error.message).toBe(shown);
      expect(error.proposedVersion).toBe('1.3.0?x');
    });

    it('in a catalog answer', async () => {
      mockedAxios.put.mockResolvedValueOnce({
        status: 200,
        data: JSON.stringify({ system: forged, trunk: false, resources: ['resource:db\nx'] }),
        headers: {},
      });

      const pushed = await client.pushCatalog('s', 'x');

      expect(pushed.system).toBe(shown);
      expect(pushed.resources).toEqual(['resource:db?x']);
    });

    it('in a provide answer and a server version', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        status: 202,
        data: JSON.stringify({ version: '1.0.0\n', stability: 'snapshot', content_hash: 'h', changes: {} }),
        headers: {},
      });
      expect((await client.provide({ producername: 'p', openapi_yaml: 'x', stability: 'snapshot' }))?.version).toBe(
        '1.0.0?',
      );

      mockedAxios.post.mockRejectedValue({ response: { status: 404, data: '{}', headers: {} } });
      mockedAxios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '1.7.3\u001b' }), headers: {} });
      await expect(client.provide({ producername: 'p', openapi_yaml: 'x', stability: 'snapshot' })).rejects.toThrow(
        'is 1.7.3?; this client requires Sanshain 2.x',
      );
    });

    it('in a Sanshain-Warning', () => {
      expect(warningsOf({ headers: { 'sanshain-warning': '\u001b[31mred' } })).toEqual(['?[31mred']);
      expect(warningsOf({ request: { res: { headersDistinct: { 'sanshain-warning': ['a\u0007', 'b'] } } } })).toEqual([
        'a?',
        'b',
      ]);
    });
  });

  it('over real HTTP the token travels only in the Authorization header, never in a URL', async () => {
    const seen: { url: string | undefined; authorization: string | undefined }[] = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, authorization: req.headers.authorization });
      res.statusCode = req.method === 'GET' ? 200 : req.method === 'PUT' ? 200 : 202;
      res.end(
        req.method === 'PUT'
          ? JSON.stringify({ system: 's', trunk: false, resources: [] })
          : JSON.stringify({ version: '1.0.0', stability: 'snapshot', content_hash: 'h', changes: {} }),
      );
    });
    const url = await listening(server);
    try {
      useRealHttp(mockedAxios);
      const client = new SanshainClient(url, 'san_secret');
      await client.provide({ producername: 'p', openapi_yaml: 'x', stability: 'snapshot' });
      await client.require('c', 'p', '1.0.0', '/x', 'GET', false, undefined, undefined, { trunk: true }, undefined, [
        { scope: 'system', name: 'team', value: 'blue' },
      ]);
      await client.pushCatalog('s', 'x');

      expect(seen).toHaveLength(3);
      for (const request of seen) {
        expect(request.authorization).toBe('Bearer san_secret');
        expect(request.url).not.toContain('san_secret');
      }
      expect(seen[1]?.url).toContain('annotations=');
    } finally {
      mockedAxios.create.mockReset();
      await closed(server);
    }
  });

  it('over real HTTP, repeated header lines arrive as separate warnings', async () => {
    const server = http.createServer((req, res) => {
      res.setHeader('Sanshain-Warning', ['first, with a comma', 'second']);
      res.statusCode = req.url === '/provide' ? 202 : 404;
      res.end(JSON.stringify({ version: '1.0.0', stability: 'snapshot', content_hash: 'h', changes: {} }));
    });
    const url = await listening(server);
    try {
      useRealHttp(mockedAxios);
      const client = new SanshainClient(url);
      await client.provide({ producername: 'p', openapi_yaml: 'x', stability: 'snapshot', tag: 'R9' });
      expect(client.takeWarnings()).toEqual(['first, with a comma', 'second']);
    } finally {
      mockedAxios.create.mockReset();
      await closed(server);
    }
  });
});

describe('Fields of Sanshain Service 2.18.0 against an older service', () => {
  const PROVIDED = JSON.stringify({
    version: '1.0.0',
    stability: 'snapshot',
    content_hash: 'sha256:abc',
    changes: { inserts: 0, updates: 0, deletes: 0 },
  });
  const HASH = '9ec074b7c58fcb5bf4dae1e12d285a617adf3310785b31d33ac4e0820afa35ca';
  const refusal = (status: number, field: string) => ({
    response: {
      status,
      data: `Failed to deserialize: unknown field \`${field}\`, expected one of \`format\`, \`build_url\`, \`note\``,
      headers: {},
    },
  });
  let client: SanshainClient;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.create.mockReturnValue(mockedAxios);
    client = new SanshainClient('http://localhost:3000');
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('sends the git branches with the origin on a provide', async () => {
    mockedAxios.post.mockResolvedValueOnce({ status: 202, data: PROVIDED, headers: {} });
    await client.provide({
      producername: 'p',
      openapi_yaml: 'x',
      stability: 'snapshot',
      git_branch: 'feature',
      git_target_branch: 'main',
    });
    expect(nthCall(mockedAxios.post, 0)[1]).toMatchObject({ git_branch: 'feature', git_target_branch: 'main' });
  });

  it.each(['git_branch', 'git_target_branch'])(
    'repeats a provide refused for %s without the two branches only, and warns',
    async (field) => {
      mockedAxios.post
        .mockRejectedValueOnce(refusal(422, field))
        .mockResolvedValueOnce({ status: 202, data: PROVIDED, headers: {} });
      const result = await client.provideAsyncApi({
        producername: 'p',
        asyncapi_yaml: 'x',
        stability: 'snapshot',
        note: 'why',
        git_branch: 'feature',
        git_target_branch: 'main',
      });
      expect(result?.version).toBe('1.0.0');
      const again = nthCall(mockedAxios.post, 1)[1];
      expect(again.note).toBe('why');
      expect(again).not.toHaveProperty('git_branch');
      expect(again).not.toHaveProperty('git_target_branch');
      expect(warn).toHaveBeenCalledWith(`⚠ ${GIT_BRANCH_DROPPED_WARNING}`);
    },
  );

  it('drops the branches with the rest of the origin for a service before 2.9.0', async () => {
    mockedAxios.post
      .mockRejectedValueOnce(refusal(422, 'note'))
      .mockResolvedValueOnce({ status: 202, data: PROVIDED, headers: {} });
    await client.provideProto({
      producername: 'p',
      proto_content: 'x',
      stability: 'snapshot',
      note: 'why',
      git_branch: 'feature',
    });
    const again = nthCall(mockedAxios.post, 1)[1];
    expect(again).not.toHaveProperty('note');
    expect(again).not.toHaveProperty('git_branch');
  });

  it('does not take a branch refusal for a provide that sent no branch', async () => {
    mockedAxios.post.mockRejectedValueOnce(refusal(422, 'git_branch'));
    mockedAxios.get.mockRejectedValueOnce(new Error('no /version'));
    await expect(client.provide({ producername: 'p', openapi_yaml: 'x', stability: 'snapshot' })).rejects.toThrow(
      'status 422',
    );
    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
  });

  it('sends the require-set hash on a require and leaves it out for the run once refused, warning once', async () => {
    mockedAxios.get
      .mockRejectedValueOnce(refusal(400, 'requires_hash'))
      .mockResolvedValue({ status: 200, data: 'yaml', headers: {} });
    const first = await client.require(
      'c',
      'p',
      '1.0.0',
      '/x',
      'GET',
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      [{ scope: 'system', name: 'team', value: 'a' }],
      HASH,
    );
    expect(first.content).toBe('yaml');
    await client.require(
      'c',
      'p',
      '1.0.0',
      '/y',
      'GET',
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      HASH,
    );
    expect(nthCall(mockedAxios.get, 0)[1].params.requires_hash).toBe(HASH);
    const again = nthCall(mockedAxios.get, 1)[1].params;
    expect(again).not.toHaveProperty('requires_hash');
    expect(again.annotations).toBe(JSON.stringify([{ scope: 'system', name: 'team', value: 'a' }]));
    expect(nthCall(mockedAxios.get, 2)[1].params).not.toHaveProperty('requires_hash');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(`⚠ ${REQUIRES_HASH_DROPPED_WARNING}`);
  });

  it('takes a hash refusal that lists format for the hash, not for format', async () => {
    mockedAxios.get
      .mockRejectedValueOnce(refusal(400, 'requires_hash'))
      .mockResolvedValue({ status: 200, data: 'openapi: 3.0.3\n', headers: {} });
    const result = await client.require(
      'c',
      'p',
      '1.0.0',
      'orders',
      'SUB',
      false,
      'asyncapi',
      undefined,
      undefined,
      'openapi',
      undefined,
      HASH,
    );
    expect(result.content).toBe('openapi: 3.0.3\n');
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('sends the require-set hash in the bundle body and repeats a refused bundle without it', async () => {
    mockedAxios.post
      .mockRejectedValueOnce(refusal(422, 'requires_hash'))
      .mockResolvedValue({ status: 200, data: 'bundle', headers: {} });
    const payload = {
      consumername: 'c',
      producername: 'p',
      version: '1.0.0',
      endpoints: [{ path: '/x', method: 'GET' }],
      requires_hash: HASH,
    };
    expect((await client.requireBundle(payload)).content).toBe('bundle');
    await client.requireBundle(payload);
    expect(nthCall(mockedAxios.post, 0)[1].requires_hash).toBe(HASH);
    expect(nthCall(mockedAxios.post, 1)[1]).not.toHaveProperty('requires_hash');
    expect(nthCall(mockedAxios.post, 2)[1]).not.toHaveProperty('requires_hash');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not take a hash refusal for a call that sent no hash', async () => {
    mockedAxios.get.mockRejectedValueOnce(refusal(400, 'requires_hash'));
    mockedAxios.get.mockRejectedValueOnce(new Error('no /version'));
    await expect(client.require('c', 'p', '1.0.0', '/x', 'GET')).rejects.toThrow('status 400');
    expect(warn).not.toHaveBeenCalled();
  });
});
