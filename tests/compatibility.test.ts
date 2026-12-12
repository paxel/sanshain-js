/**
 * The compatibility report of Sanshain Service 2.22.0 (sanjs-1014): after a refused provide and
 * as a command of its own, against a mock of the service's contract.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MockedHttp, nthCall } from './http';

jest.mock('axios');

class ExitCalled extends Error {}

interface RunResult {
  exitCode: number | undefined;
  out: string;
  err: string;
  axios: MockedHttp;
}

/** Run the CLI once on a freshly loaded module; `mock` arranges the HTTP answers. */
async function runCli(args: string[], mock: (axios: MockedHttp) => unknown = () => undefined): Promise<RunResult> {
  jest.clearAllMocks();
  const loaded: { axios?: MockedHttp; cli?: typeof import('../src/cli') } = {};
  jest.isolateModules(() => {
    loaded.axios = jest.requireMock<MockedHttp>('axios');
    loaded.cli = jest.requireActual<typeof import('../src/cli')>('../src/cli');
  });
  const { axios, cli } = loaded;
  if (!axios || !cli) throw new Error('the CLI did not load');
  axios.create.mockReturnValue(axios);
  // The lazy /version diagnosis of a failed call: a 2.x service keeps the error.
  axios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.22.0' }), headers: {} });
  mock(axios);

  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const exitSpy = jest.spyOn(process, 'exit').mockImplementation((code) => {
    exitCode ??= Number(code ?? 0);
    throw new ExitCalled();
  });
  const logSpy = jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    out.push(a.join(' '));
  });
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
    err.push(a.join(' '));
  });
  const errorSpy = jest.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    err.push(a.join(' '));
  });
  try {
    await cli.program.parseAsync(['node', 'sanshain', ...args]);
  } catch (e) {
    if (!(e instanceof ExitCalled)) throw e;
  } finally {
    exitSpy.mockRestore();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  }
  return { exitCode, out: out.join('\n'), err: err.join('\n'), axios };
}

const SPEC = 'openapi: 3.0.3\ninfo:\n  title: Orders\n  version: 1.1.0\npaths: {}\n';

const REPORT = {
  producername: 'orders',
  api_type: 'openapi',
  version: '1.1.0',
  stability: 'snapshot',
  accepted: false,
  rule: 'breaking_without_major',
  message: 'version 1.1.0 is breaking relative to GA 1.0.0',
  proposed_version: '2.0.0',
  baseline: { version: '1.0.0', stability: 'ga' },
  impact: 'major',
  explanation: '1 change breaks Consumers of GA 1.0.0, but 1.1.0 keeps its major 1.',
  breaks: [
    {
      kind: 'path_removed',
      location: '/orders',
      message: "Path '/orders' was removed",
      operation: { method: 'GET', path: '/orders' },
    },
  ],
  proposals: [
    {
      method: 'GET',
      path: '/orders',
      new_path: '/v2/orders',
      text: 'Keep GET /orders deprecated and put the change on GET /v2/orders.',
      yaml: 'paths:\n  /orders:\n    get:\n      deprecated: true\n',
    },
  ],
};

/** The 409 of a provide refused by the given rule; an older service sends no rule. */
function refusal(rule?: string): unknown {
  return {
    response: {
      status: 409,
      data: JSON.stringify({
        error: 'version 1.1.0 is breaking relative to GA 1.0.0',
        proposed_version: '2.0.0',
        ...(rule === undefined ? {} : { rule }),
      }),
      headers: {},
    },
  };
}

/** A call that fails with the given axios error. */
function failing(error: unknown): () => Promise<unknown> {
  return jest.fn<Promise<unknown>, []>().mockRejectedValue(error);
}

/** A call that answers 200 with the given body. */
function answer(body: unknown): () => Promise<unknown> {
  return jest.fn<Promise<unknown>, []>().mockResolvedValue({ status: 200, data: JSON.stringify(body), headers: {} });
}

/** Answer the provide with `provide` and the report with `report`. */
function answering(axios: MockedHttp, provide: () => Promise<unknown>, report: () => Promise<unknown>): void {
  axios.post.mockImplementation((url: string) => (url === '/compatibility-report' ? report() : provide()));
}

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let workDir: string;
let projectDir: string;

beforeEach(() => {
  process.env = Object.fromEntries(Object.entries(savedEnv).filter(([key]) => !key.startsWith('SANSHAIN_')));
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanshain-cwd-'));
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanshain-project-'));
  process.chdir(workDir);
});

afterEach(() => {
  process.chdir(savedCwd);
  process.env = { ...savedEnv };
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

function writeProject(yaml: string, files: Record<string, string> = { 'openapi.yaml': SPEC }): string {
  const configPath = path.join(projectDir, 'sanshain.yaml');
  fs.writeFileSync(configPath, yaml);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(projectDir, name), content);
  }
  return configPath;
}

const PROJECT = 'sanshainUrl: http://localhost:3000\nserviceName: orders\nprovide:\n  file: openapi.yaml\n';

/** The calls the run made to the compatibility report. */
function reportCalls(run: RunResult): unknown[][] {
  return run.axios.post.mock.calls.filter(([url]) => url === '/compatibility-report');
}

describe('a refused provide', () => {
  for (const rule of ['breaking_without_major', 'immutable_ga']) {
    it(`prints the report after ${rule} and still fails`, async () => {
      const config = writeProject(PROJECT);
      const run = await runCli(['-c', config, 'provide'], (axios) => {
        answering(axios, failing(refusal(rule)), answer(REPORT));
      });

      expect(run.exitCode).toBe(1);
      expect(run.err).toContain('Provide rejected by the version rules (409)');
      expect(run.err).toContain('Publish as 2.0.0');
      const calls = reportCalls(run);
      expect(calls).toHaveLength(1);
      expect(nthCall({ mock: { calls } }, 0)[1]).toEqual({
        producername: 'orders',
        api_type: 'openapi',
        content: SPEC,
        stability: 'snapshot',
      });
      // On stderr, after the refusal: the two header lines, then the report.
      const refusalAt = run.err.indexOf('Provide rejected by the version rules (409)');
      const reportAt = run.err.indexOf(
        'Compatibility of orders 1.1.0 (openapi, snapshot) from openapi.yaml: refused (breaking_without_major)\n' +
          'Compared with 1.0.0 (ga), impact major\n' +
          '1 change breaks Consumers of GA 1.0.0, but 1.1.0 keeps its major 1.\n' +
          "path_removed /orders: Path '/orders' was removed\n" +
          'Keep GET /orders deprecated and put the change on GET /v2/orders.\n' +
          'paths:\n  /orders:\n    get:\n      deprecated: true',
      );
      expect(refusalAt).toBeGreaterThanOrEqual(0);
      expect(reportAt).toBeGreaterThan(refusalAt);
      expect(run.out).not.toContain('Compatibility of');
      expect(run.out).not.toContain('path_removed');
    });
  }

  for (const rule of ['snapshot_on_ga', 'snapshot_owned', undefined]) {
    it(`asks for no report after ${rule ?? 'a refusal without a rule'}`, async () => {
      const config = writeProject(PROJECT);
      const run = await runCli(['-c', config, 'provide'], (axios) => {
        answering(axios, failing(refusal(rule)), answer(REPORT));
      });

      expect(run.exitCode).toBe(1);
      expect(reportCalls(run)).toHaveLength(0);
      expect(run.err).toContain('Provide rejected by the version rules (409)');
    });
  }

  it('warns once when the service has no report, and still fails', async () => {
    const config = writeProject(PROJECT);
    const run = await runCli(['-c', config, 'provide'], (axios) => {
      answering(
        axios,
        failing(refusal('breaking_without_major')),
        failing({ response: { status: 404, data: '', headers: {} } }),
      );
    });

    expect(run.exitCode).toBe(1);
    const warningAt = run.err.indexOf('⚠ Sanshain http://localhost:3000 has no compatibility report (needs 2.22.0)');
    expect(warningAt).toBeGreaterThan(run.err.indexOf('Provide rejected by the version rules (409)'));
  });

  it('prints the report after the error under best effort too, and goes on', async () => {
    const config = writeProject('bestEffort: true\n' + PROJECT);
    const run = await runCli(['-c', config, 'provide'], (axios) => {
      answering(axios, failing(refusal('breaking_without_major')), answer(REPORT));
    });

    expect(run.exitCode).toBeUndefined();
    const reportAt = run.err.indexOf('Compatibility of orders 1.1.0 (openapi, snapshot) from openapi.yaml: refused');
    expect(reportAt).toBeGreaterThan(run.err.indexOf('Error providing spec: Provide rejected'));
    expect(run.err.indexOf('Continuing (best effort)')).toBeGreaterThan(reportAt);
  });

  it('keeps the refusal when the report call fails', async () => {
    const config = writeProject(PROJECT);
    const run = await runCli(['-c', config, 'provide'], (axios) => {
      answering(
        axios,
        failing(refusal('immutable_ga')),
        failing({ response: { status: 400, data: '{"error":"no version"}', headers: {} } }),
      );
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('⚠ No compatibility report:');
    expect(run.err).toContain('Provide rejected by the version rules (409)');
  });

  it('sends proto for a grpc provide and the GA stability', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: orders\nprovide:\n  file: orders.proto\n  apiType: grpc\n',
      { 'orders.proto': 'syntax = "proto3";\n// sanshain-version: 1.1.0\n' },
    );
    const run = await runCli(['-c', config, '--ga', 'provide'], (axios) => {
      answering(axios, failing(refusal('immutable_ga')), answer({ ...REPORT, proposals: undefined }));
    });

    expect(run.exitCode).toBe(1);
    const calls = reportCalls(run);
    expect(nthCall({ mock: { calls } }, 0)[1]).toMatchObject({ api_type: 'proto', stability: 'ga' });
  });
});

describe('the compatibility command', () => {
  it('prints the report without providing, and exits 1 for a refused spec', async () => {
    const config = writeProject(PROJECT);
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      answering(axios, failing(new Error('no provide expected')), answer(REPORT));
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('Error during compatibility: Sanshain would refuse openapi.yaml');
    expect(run.axios.post).toHaveBeenCalledTimes(1);
    expect(nthCall(run.axios.post, 0)[0]).toBe('/compatibility-report');
    expect(nthCall(run.axios.post, 0)[1]).toEqual({
      producername: 'orders',
      api_type: 'openapi',
      content: SPEC,
      stability: 'snapshot',
    });
    expect(run.out).toContain(
      'Compatibility of orders 1.1.0 (openapi, snapshot) from openapi.yaml: refused (breaking_without_major)\n' +
        'Compared with 1.0.0 (ga), impact major\n' +
        '1 change breaks Consumers of GA 1.0.0, but 1.1.0 keeps its major 1.\n' +
        "path_removed /orders: Path '/orders' was removed",
    );
    expect(run.out).toContain('      deprecated: true');
  });

  it('reports every spec before it fails on a refused one', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: orders\nprovides:\n  - file: openapi.yaml\n  - file: other.yaml\n',
      { 'openapi.yaml': SPEC, 'other.yaml': SPEC },
    );
    const accepted = { ...REPORT, accepted: true, rule: undefined, breaks: [], proposals: undefined };
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post
        .mockResolvedValueOnce({ status: 200, data: JSON.stringify(REPORT), headers: {} })
        .mockResolvedValueOnce({ status: 200, data: JSON.stringify(accepted), headers: {} });
    });

    expect(run.exitCode).toBe(1);
    expect(run.axios.post).toHaveBeenCalledTimes(2);
    expect(run.out).toContain('from other.yaml: accepted');
    expect(run.err).toContain('Sanshain would refuse openapi.yaml');
    expect(run.err).not.toContain('other.yaml');
  });

  for (const [how, args, env] of [
    ['--best-effort', ['--best-effort'], undefined],
    ['SANSHAIN_BEST_EFFORT', [], 'true'],
  ] as const) {
    it(`warns and exits 0 for a refused spec with ${how}`, async () => {
      if (env) process.env.SANSHAIN_BEST_EFFORT = env;
      const config = writeProject(PROJECT);
      const run = await runCli(['-c', config, ...args, 'compatibility'], (axios) => {
        axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(REPORT), headers: {} });
      });

      expect(run.exitCode).toBeUndefined();
      expect(run.err).toBe('⚠ Sanshain would refuse openapi.yaml\nContinuing (best effort)');
    });
  }

  it('warns and exits 0 for a refused spec with bestEffort: true in sanshain.yaml', async () => {
    const config = writeProject('bestEffort: true\n' + PROJECT);
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(REPORT), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toBe('⚠ Sanshain would refuse openapi.yaml\nContinuing (best effort)');
  });

  it('fails a refused spec when SANSHAIN_BEST_EFFORT=false overrides bestEffort: true', async () => {
    process.env.SANSHAIN_BEST_EFFORT = 'false';
    const config = writeProject('bestEffort: true\n' + PROJECT);
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(REPORT), headers: {} });
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('Error during compatibility: Sanshain would refuse openapi.yaml');
  });

  it('leaves out the rule, the baseline and the impact the report does not have', async () => {
    const config = writeProject(PROJECT);
    const first = { ...REPORT, accepted: true, rule: undefined, baseline: null, impact: undefined, breaks: [] };
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(first), headers: {} });
    });
    expect(run.exitCode).toBeUndefined();
    expect(run.out).toContain(
      'Compatibility of orders 1.1.0 (openapi, snapshot) from openapi.yaml: accepted\n1 change',
    );
    expect(run.out).not.toContain('Compared with');

    const noImpact = { ...REPORT, rule: undefined, impact: undefined };
    const refused = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(noImpact), headers: {} });
    });
    expect(refused.out).toContain('from openapi.yaml: refused\nCompared with 1.0.0 (ga)\n');
  });

  it('checks every spec of provides and skips a retired family', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: orders\nprovides:\n' +
        '  - file: openapi.yaml\n  - file: events.yaml\n    apiType: asyncapi\n  - apiType: proto\n    retired: true\n',
      { 'openapi.yaml': SPEC, 'events.yaml': 'asyncapi: 3.0.0\ninfo:\n  version: 1.0.0\n' },
    );
    const accepted = { ...REPORT, accepted: true, breaks: [], proposals: undefined, explanation: 'Compatible.' };
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(accepted), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.post).toHaveBeenCalledTimes(2);
    expect(nthCall(run.axios.post, 1)[1]).toMatchObject({ api_type: 'asyncapi' });
    expect(run.out).toContain('from events.yaml: accepted');
  });

  it('warns once and exits 0 when the service has no report', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: orders\nprovides:\n  - file: openapi.yaml\n  - file: openapi.yaml\n',
    );
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockRejectedValue({ response: { status: 404, data: '', headers: {} } });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.post).toHaveBeenCalledTimes(1);
    expect(run.err).toBe('⚠ Sanshain http://localhost:3000 has no compatibility report (needs 2.22.0)');
  });

  it('exits 1 on a failed call', async () => {
    const config = writeProject(PROJECT);
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockRejectedValue({ response: { status: 400, data: '{"error":"no version"}', headers: {} } });
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('Error during compatibility:');
  });

  it('exits 1 when a spec file is missing', async () => {
    const config = writeProject(PROJECT, {});
    const run = await runCli(['-c', config, 'compatibility']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('Cannot read spec file');
    expect(run.axios.post).not.toHaveBeenCalled();
  });

  it('exits 1 without a serviceName', async () => {
    const config = writeProject('sanshainUrl: http://localhost:3000\nprovide:\n  file: openapi.yaml\n');
    const run = await runCli(['-c', config, 'compatibility']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('serviceName is required');
  });

  it('says so when there is nothing to check', async () => {
    const config = writeProject('sanshainUrl: http://localhost:3000\nserviceName: orders\n');
    const run = await runCli(['-c', config, 'compatibility']);

    expect(run.exitCode).toBeUndefined();
    expect(run.out).toContain('sanshain.yaml has no provide to check');
    expect(run.axios.post).not.toHaveBeenCalled();
  });

  it('skips a proposal field that is missing, and fails on an answer that is no report', async () => {
    const config = writeProject(PROJECT);
    const partial = {
      ...REPORT,
      accepted: true,
      proposals: [{ method: 'GET', path: '/orders', yaml: 'paths: {}\n' }],
    };
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(partial), headers: {} });
    });
    expect(run.exitCode).toBeUndefined();
    expect(run.out).toContain('paths: {}');

    const empty = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: 'null', headers: {} });
    });
    expect(empty.exitCode).toBe(1);
    expect(empty.err).toContain('Sanshain answered no compatibility report');
  });

  it('prints control characters of the service as ?', async () => {
    const config = writeProject(PROJECT);
    const forged = {
      ...REPORT,
      explanation: 'fine\u001b[31m',
      breaks: [{ kind: 'path_removed', location: '/a\rb', message: 'gone' }],
      proposals: [{ method: 'GET', path: '/a', text: 'keep\u0007', yaml: 'paths: {}\r\n' }],
    };
    const run = await runCli(['-c', config, 'compatibility'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify(forged), headers: {} });
    });

    expect(run.out).toContain('fine?[31m');
    expect(run.out).toContain('path_removed /a?b: gone');
    expect(run.out).toContain('keep?');
    expect(run.out).toContain('paths: {}');
    expect(run.out).not.toContain('\r');
  });
});
