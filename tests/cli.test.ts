/** End-to-end runs of the CLI against a mocked HTTP layer. */
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { builtinModules } from 'module';
import path from 'path';
import zlib from 'zlib';
import { MockedHttp, nthCall } from './http';

jest.mock('axios');

class ExitCalled extends Error {}

/** What these tests read of package.json. */
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as {
  version: string;
  dependencies: Record<string, string>;
};

interface RunResult {
  exitCode: number | undefined;
  out: string;
  err: string;
  axios: MockedHttp;
}

/** The CLI on a freshly loaded module, with the mocked axios it was loaded with. */
function isolated(): { axios: MockedHttp; cli: typeof import('../src/cli') } {
  const loaded: { axios?: MockedHttp; cli?: typeof import('../src/cli') } = {};
  jest.isolateModules(() => {
    loaded.axios = jest.requireMock<MockedHttp>('axios');
    loaded.cli = jest.requireActual<typeof import('../src/cli')>('../src/cli');
  });
  if (!loaded.axios || !loaded.cli) throw new Error('the CLI did not load');
  return { axios: loaded.axios, cli: loaded.cli };
}

/**
 * Run the CLI once, on a freshly loaded module so commander's option state
 * never carries over between runs. `mock` arranges the HTTP answers.
 */
async function runCli(args: string[], mock: (axios: MockedHttp) => unknown = () => undefined): Promise<RunResult> {
  // The automocked axios is shared between isolated registries: start clean.
  jest.clearAllMocks();
  const { axios, cli } = isolated();
  axios.create.mockReturnValue(axios);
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

const PROVIDE_OK = JSON.stringify({
  version: '1.0.0',
  stability: 'snapshot',
  content_hash: 'sha256:abc',
  changes: { inserts: 1, updates: 0, deletes: 0 },
});

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let workDir: string; // the working directory the CLI runs in
let projectDir: string; // a different folder holding sanshain.yaml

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

function writeProject(yaml: string, files: Record<string, string> = {}): string {
  const configPath = path.join(projectDir, 'sanshain.yaml');
  fs.writeFileSync(configPath, yaml);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(projectDir, name)), { recursive: true });
    fs.writeFileSync(path.join(projectDir, name), content);
  }
  return configPath;
}

describe('the origin of a provide', () => {
  it('sends --tickets and --note and omits what is unknown', async () => {
    const saved = { ...process.env };
    const runner = new Set([
      'GITHUB_SERVER_URL',
      'GITHUB_REPOSITORY',
      'GITHUB_RUN_ID',
      'GITHUB_REF',
      'CI_JOB_URL',
      'CI_MERGE_REQUEST_PROJECT_URL',
      'CI_MERGE_REQUEST_IID',
      'BUILD_URL',
      'CHANGE_URL',
      'SANSHAIN_BUILD_URL',
      'SANSHAIN_CHANGE_URL',
      'SANSHAIN_TICKETS',
      'SANSHAIN_NOTE',
    ]);
    process.env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !runner.has(k)));
    try {
      const config = writeProject(
        'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: openapi.yaml\n',
        { 'openapi.yaml': 'openapi: 3.0.3\ninfo:\n  version: 1.0.0\n' },
      );
      const run = await runCli(
        ['-c', config, '--tickets', 'ORD-7,ORD-9', '--note', 'Adds users', 'provide'],
        (axios) => {
          axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
        },
      );
      expect(run.exitCode).toBeUndefined();
      const payload = nthCall(run.axios.post, 0)[1];
      expect(payload.tickets).toEqual(['ORD-7', 'ORD-9']);
      expect(payload.note).toBe('Adds users');
      expect('build_url' in payload).toBe(false);
      expect('change_url' in payload).toBe(false);
    } finally {
      process.env = saved;
    }
  });
});

describe('the git branch of a provide', () => {
  const BRANCH_VARIABLES = [
    'SANSHAIN_BRANCH',
    'GITHUB_HEAD_REF',
    'GITHUB_REF_NAME',
    'GITHUB_BASE_REF',
    'CI_MERGE_REQUEST_SOURCE_BRANCH_NAME',
    'CI_COMMIT_REF_NAME',
    'CI_MERGE_REQUEST_TARGET_BRANCH_NAME',
    'CHANGE_BRANCH',
    'BRANCH_NAME',
    'CHANGE_TARGET',
  ];
  const provide = async (args: string[]) => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: openapi.yaml\n',
      { 'openapi.yaml': 'openapi: 3.0.3\ninfo:\n  version: 1.0.0\n' },
    );
    const run = await runCli(['-c', config, ...args, 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });
    expect(run.exitCode).toBeUndefined();
    return nthCall(run.axios.post, 0)[1];
  };

  beforeEach(() => {
    for (const name of BRANCH_VARIABLES) Reflect.deleteProperty(process.env, name);
  });

  it('sends --branch and the runner target branch', async () => {
    process.env.SANSHAIN_BRANCH = 'from-env';
    process.env.GITHUB_BASE_REF = 'main';
    const payload = await provide(['--branch', 'feature/x']);
    expect(payload.git_branch).toBe('feature/x');
    expect(payload.git_target_branch).toBe('main');
  });

  it("reads the branch from the HEAD file of the working directory's repository, not the one holding sanshain.yaml", async () => {
    fs.mkdirSync(path.join(projectDir, '.git'));
    fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/from-head\n');
    fs.mkdirSync(path.join(workDir, '.git'));
    fs.writeFileSync(path.join(workDir, '.git', 'HEAD'), 'ref: refs/heads/working-directory\n');
    const payload = await provide([]);
    expect(payload.git_branch).toBe('working-directory');
    expect('git_target_branch' in payload).toBe(false);
  });

  it('sends no branch outside a repository', async () => {
    const payload = await provide([]);
    expect('git_branch' in payload).toBe(false);
  });
});

describe('the require-set hash of a require', () => {
  it('goes with every require of the run, single and bundle', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: client\nrequires:\n' +
        '  - serviceName: orders\n    version: 2.5.0\n    outputDirectory: out\n' +
        '    endpoints:\n      - method: GET\n        path: /orders\n' +
        '  - serviceName: billing\n    version: 1.0.0\n    outputDirectory: out\n' +
        '    endpoints:\n      - method: POST\n        path: /invoices\n      - method: GET\n        path: /invoices\n',
    );
    const run = await runCli(['-c', config, 'require', '--dry-run'], (axios) => {
      axios.get.mockResolvedValue({ status: 200, data: 'yaml', headers: {} });
      axios.post.mockResolvedValue({ status: 200, data: 'yaml', headers: {} });
    });
    expect(run.exitCode).toBeUndefined();
    const hash = crypto
      .createHash('sha256')
      .update(
        'billing\topenapi\t1.0.0\tGET\t/invoices\n' +
          'billing\topenapi\t1.0.0\tPOST\t/invoices\n' +
          'orders\topenapi\t2.5.0\tGET\t/orders\n',
      )
      .digest('hex');
    expect(nthCall(run.axios.get, 0)[1].params.requires_hash).toBe(hash);
    expect(nthCall(run.axios.post, 0)[1].requires_hash).toBe(hash);
  });
});

describe('an older service refusing the origin', () => {
  it('repeats the provide without it and warns', async () => {
    const saved = { ...process.env };
    process.env.SANSHAIN_NOTE = 'Adds users';
    try {
      const config = writeProject(
        'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: openapi.yaml\n',
        { 'openapi.yaml': 'openapi: 3.0.3\ninfo:\n  version: 1.0.0\n' },
      );
      const run = await runCli(['-c', config, 'provide'], (axios) => {
        axios.post
          .mockRejectedValueOnce({
            response: {
              status: 422,
              data: 'Failed to deserialize the JSON body into the target type: unknown field `note`',
              headers: {},
            },
          })
          .mockResolvedValueOnce({ status: 202, data: PROVIDE_OK, headers: {} });
      });
      expect(run.exitCode).toBeUndefined();
      expect(run.axios.post).toHaveBeenCalledTimes(2);
      expect(nthCall(run.axios.post, 0)[1].note).toBe('Adds users');
      expect('note' in nthCall(run.axios.post, 1)[1]).toBe(false);
      expect(run.err).toContain('does not take the build');
    } finally {
      process.env = saved;
    }
  });
});

describe('autoGa', () => {
  const SPEC = { 'openapi.yaml': 'openapi: 3.0.3\ninfo:\n  version: 1.0.0\n' };
  const yaml = (autoGa?: boolean) =>
    'sanshainUrl: http://localhost:3000\nserviceName: svc\n' +
    (autoGa === undefined ? '' : `autoGa: ${String(autoGa)}\n`) +
    'provide:\n  file: openapi.yaml\n';

  // autoGa | stream | --ga | SANSHAIN_GA | stability. The --ga flag can only
  // say true, so there is no row for an explicit --ga=false.
  it.each([
    ['true', 'trunk', [], '-', 'ga', true],
    ['true', 'tag=release-1', [], '-', 'ga', true],
    ['true', 'none', [], '-', 'snapshot', true],
    ['true', 'trunk', [], 'false', 'snapshot', true],
    ['false', 'trunk', [], '-', 'snapshot', false],
    ['absent', 'none', [], 'true', 'ga', undefined],
    ['true', 'none', ['--ga'], 'false', 'ga', true],
  ] as [string, string, string[], string, string, boolean | undefined][])(
    'autoGa %s, stream %s, flags %j, SANSHAIN_GA %s: %s',
    async (_label, stream, flags, gaEnv, expected, autoGa) => {
      if (gaEnv !== '-') process.env.SANSHAIN_GA = gaEnv;
      const streamArgs = stream === 'trunk' ? ['--trunk'] : stream.startsWith('tag=') ? ['--tag', stream.slice(4)] : [];
      const config = writeProject(yaml(autoGa), SPEC);

      const run = await runCli(['-c', config, ...streamArgs, ...flags, 'provide'], (axios) => {
        axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
      });

      expect(run.exitCode).toBeUndefined();
      expect(nthCall(run.axios.post, 0)[1].stability).toBe(expected);
    },
  );

  it('reads the stream from SANSHAIN_TRUNK and SANSHAIN_TAG too', async () => {
    const config = writeProject(yaml(true), SPEC);
    process.env.SANSHAIN_TRUNK = 'true';
    const trunkRun = await runCli(['-c', config, 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });
    expect(nthCall(trunkRun.axios.post, 0)[1]).toMatchObject({ stability: 'ga', trunk: true });

    delete process.env.SANSHAIN_TRUNK;
    process.env.SANSHAIN_TAG = 'release-1';
    const tagRun = await runCli(['-c', config, 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });
    expect(nthCall(tagRun.axios.post, 0)[1]).toMatchObject({ stability: 'ga', tag: 'release-1' });
  });

  it('trunk and a tag together still count as a declared stream', async () => {
    const config = writeProject(yaml(true), SPEC);

    const run = await runCli(['-c', config, '--trunk', '--tag', 'release-1', 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    const payload = nthCall(run.axios.post, 0)[1];
    expect(payload.stability).toBe('ga');
    expect(payload).not.toHaveProperty('trunk');
    expect(payload).not.toHaveProperty('tag');
    expect(run.err).toContain('trunk and tag are mutually exclusive');
  });

  it('a retire on a trunk build with autoGa sends no stability', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nautoGa: true\nprovides:\n  - apiType: asyncapi\n    retired: true\n',
    );

    const run = await runCli(['-c', config, '--trunk', 'provide'], (axios) => {
      axios.post.mockResolvedValue({
        status: 200,
        data: JSON.stringify({ tag_cleared: 'messaging', trunk_pins_closed: 0, contracts_released: 0 }),
        headers: {},
      });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.post).toHaveBeenCalledTimes(1);
    expect(nthCall(run.axios.post, 0)[0]).toBe('/provide/asyncapi');
    expect(nthCall(run.axios.post, 0)[1]).toEqual({ producername: 'svc', retired: true });
  });

  it('a 403 on a GA provide names autoGa and SANSHAIN_GA=false as the way back to a snapshot', async () => {
    const config = writeProject(yaml(true), SPEC);

    const run = await runCli(['-c', config, '--trunk', 'provide'], (axios) => {
      axios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.13.0' }), headers: {} });
      axios.post.mockRejectedValue({
        response: { status: 403, data: JSON.stringify({ error: "requires the 'releaser' role" }), headers: {} },
      });
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('autoGa off (or setting SANSHAIN_GA=false)');
  });
});

describe('annotations', () => {
  const SPEC = { 'openapi.yaml': 'openapi: 3.0.3\ninfo:\n  version: 1.0.0\n' };
  const ANNOTATIONS =
    'annotations:\n' +
    '  - scope: version\n' +
    '    name: requirements\n' +
    '    value: "http://solar.system/id-{{AREA}}/requirements/{{ID}}"\n' +
    '  - scope: system\n' +
    '    name: jenkins\n' +
    '    value: "https://jenkins.corp/job/payments"\n';
  const yaml = (rest: string) => `sanshainUrl: http://localhost:3000\nserviceName: svc\n${ANNOTATIONS}${rest}`;
  const REQUIREMENTS = { scope: 'version', name: 'requirements', value: 'http://solar.system/id-7/requirements/42' };
  const JENKINS = { scope: 'system', name: 'jenkins', value: 'https://jenkins.corp/job/payments' };
  const UNFILLED = "annotation 'requirements' left out: {{ID}} is not set (--set ID=… or SANSHAIN_SET_ID)";
  const provideOk = (axios: MockedHttp) => axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });

  it('provide sends every entry, filled from --set and SANSHAIN_SET_*', async () => {
    process.env.SANSHAIN_SET_ID = '42';
    const config = writeProject(yaml('provide:\n  file: openapi.yaml\n'), SPEC);

    const run = await runCli(['-c', config, '--set', 'AREA=7', 'provide'], provideOk);

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.post, 0)[1].annotations).toEqual([REQUIREMENTS, JENKINS]);
    expect(run.err).not.toContain('left out');
  });

  it('a later --set for the same name wins', async () => {
    const config = writeProject(yaml('provide:\n  file: openapi.yaml\n'), SPEC);

    const run = await runCli(
      ['-c', config, '--set', 'AREA=1', '--set', 'ID=42', '--set', 'AREA=7', 'provide'],
      provideOk,
    );

    expect(nthCall(run.axios.post, 0)[1].annotations).toEqual([REQUIREMENTS, JENKINS]);
  });

  it('provide --dry-run sends them as a real provide does', async () => {
    const config = writeProject(yaml('provide:\n  file: openapi.yaml\n'), SPEC);

    const run = await runCli(['-c', config, '--set', 'AREA=7', '--set', 'ID=42', 'provide', '--dry-run'], provideOk);

    expect(nthCall(run.axios.post, 0)[1]).toMatchObject({ dry_run: true, annotations: [REQUIREMENTS, JENKINS] });
  });

  it('an unfilled entry is left out with a warning; the others are sent', async () => {
    const config = writeProject(yaml('provide:\n  file: openapi.yaml\n'), SPEC);

    const run = await runCli(['-c', config, '--set', 'AREA=7', 'provide'], provideOk);

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain(`⚠ ${UNFILLED}`);
    expect(nthCall(run.axios.post, 0)[1].annotations).toEqual([JENKINS]);
  });

  it('under strict an unfilled entry fails before any request, also with best-effort', async () => {
    const config = writeProject(yaml('strict: true\nprovide:\n  file: openapi.yaml\n'), SPEC);

    const run = await runCli(['-c', config, '--best-effort', '--set', 'AREA=7', 'provide'], provideOk);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(`strict: ${UNFILLED}`);
    expect(run.axios.post).not.toHaveBeenCalled();
  });

  it('under strict require and catalog fail on it too, before any request', async () => {
    const config = writeProject(
      yaml(
        'strict: true\ncatalogInfo: catalog-info.yaml\nrequires:\n  - serviceName: auth\n    version: 1.0.0\n    outputDirectory: out\n' +
          '    endpoints:\n      - method: GET\n        path: /x\n',
      ),
      { 'catalog-info.yaml': 'kind: Component\n' },
    );

    const required = await runCli(['-c', config, 'require']);
    expect(required.exitCode).toBe(1);
    expect(required.err).toContain("strict: annotation 'requirements' left out: {{AREA}} is not set");
    expect(required.axios.get).not.toHaveBeenCalled();

    const pushed = await runCli(['-c', config, 'catalog']);
    expect(pushed.exitCode).toBe(1);
    expect(pushed.axios.put).not.toHaveBeenCalled();
  });

  it('a retire sends none', async () => {
    const config = writeProject(yaml('provides:\n  - apiType: asyncapi\n    retired: true\n'));

    const run = await runCli(['-c', config, '--set', 'AREA=7', '--set', 'ID=42', 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: '{}', headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.post, 0)[1]).toEqual({ producername: 'svc', retired: true });
  });

  it('require sends only the system ones, as the annotations query parameter', async () => {
    const config = writeProject(
      yaml(
        'requires:\n  - serviceName: auth\n    version: 1.0.0\n    outputDirectory: out\n    endpoints:\n      - method: GET\n        path: /x\n',
      ),
    );

    const run = await runCli(['-c', config, '--set', 'AREA=7', '--set', 'ID=42', 'require', '--dry-run'], (axios) => {
      axios.get.mockResolvedValue({ status: 200, data: Buffer.from('paths: {}'), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    const params = nthCall(run.axios.get, 0)[1].params;
    expect(params.dry_run).toBe(true);
    expect(JSON.parse(String(params.annotations))).toEqual([JENKINS]);
  });

  it('a bundle sends only the system ones in the body', async () => {
    const config = writeProject(
      yaml(
        'requires:\n  - serviceName: auth\n    version: 1.0.0\n    outputDirectory: out\n    endpoints:\n' +
          '      - method: GET\n        path: /x\n      - method: GET\n        path: /y\n',
      ),
    );

    const run = await runCli(['-c', config, 'require'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: Buffer.from('paths: {}'), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.post, 0)[0]).toBe('/require-bundle');
    expect(nthCall(run.axios.post, 0)[1].annotations).toEqual([JENKINS]);
  });

  it('catalog sends only the system ones in the body', async () => {
    const config = writeProject(yaml('catalogInfo: catalog-info.yaml\n'), { 'catalog-info.yaml': 'kind: Component\n' });

    const run = await runCli(['-c', config, 'catalog'], (axios) => {
      axios.put.mockResolvedValue({
        status: 200,
        data: JSON.stringify({ system: 'svc', trunk: false, resources: [] }),
        headers: {},
      });
    });

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.put, 0)[1]).toEqual({ catalog_info_yaml: 'kind: Component\n', annotations: [JENKINS] });
  });

  it('an older service refusing them: the provide is repeated without them and the warning does not fail strict', async () => {
    const config = writeProject(
      yaml('strict: true\nprovides:\n  - file: openapi.yaml\n  - file: asyncapi.yaml\n    apiType: asyncapi\n'),
      { ...SPEC, 'asyncapi.yaml': 'asyncapi: 3.0.0\ninfo:\n  version: 1.0.0\n' },
    );

    const run = await runCli(['-c', config, '--set', 'AREA=7', '--set', 'ID=42', 'provide'], (axios) => {
      axios.post
        .mockRejectedValueOnce({
          response: {
            status: 422,
            data:
              'Failed to deserialize the JSON body into the target type: unknown field `annotations`, expected one of ' +
              '`producername`, `openapi_yaml`, `stability`, `build_url`, `change_url`, `tickets`, `note`, `dry_run`, `trunk`, `tag`',
            headers: {},
          },
        })
        .mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.post).toHaveBeenCalledTimes(3);
    expect(nthCall(run.axios.post, 0)[1].annotations).toEqual([REQUIREMENTS, JENKINS]);
    expect(nthCall(run.axios.post, 1)[1]).not.toHaveProperty('annotations');
    expect(nthCall(run.axios.post, 2)[1]).not.toHaveProperty('annotations');
    expect(
      run.err.split('Sanshain Service before 2.13.0 does not take annotations; sending without them'),
    ).toHaveLength(2);
  });

  it('--set without = is refused', async () => {
    const config = writeProject(yaml('provide:\n  file: openapi.yaml\n'), SPEC);
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const run = await runCli(['-c', config, '--set', 'AREA', 'provide'], provideOk);
      expect(run.exitCode).toBe(1);
      expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain("expected NAME=value, got 'AREA'");
      expect(run.axios.post).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('paths relative to sanshain.yaml', () => {
  it('provide reads the spec file next to the config, not in the working directory', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: api/openapi.yaml\n',
      { 'api/openapi.yaml': 'openapi: 3.0.3\ninfo:\n  version: 1.0.0\n' },
    );

    const run = await runCli(['-c', config, 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.post).toHaveBeenCalledTimes(1);
    expect(nthCall(run.axios.post, 0)[1].openapi_yaml).toBe('openapi: 3.0.3\ninfo:\n  version: 1.0.0\n');
  });

  it('provide names the resolved path when the spec file is missing', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: missing.yaml\n',
    );

    const run = await runCli(['-c', config, 'provide']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(path.join(projectDir, 'missing.yaml'));
  });

  it('an absolute spec path stays absolute', async () => {
    const spec = path.join(workDir, 'abs.yaml');
    fs.writeFileSync(spec, 'openapi: 3.0.3\n');
    const config = writeProject(`sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: ${spec}\n`);

    const run = await runCli(['-c', config, 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.post, 0)[1].openapi_yaml).toBe('openapi: 3.0.3\n');
  });

  it('require writes into the output directory next to the config', async () => {
    const config = writeProject(
      [
        'sanshainUrl: http://localhost:3000',
        'serviceName: svc',
        'requires:',
        '  - serviceName: users',
        '    version: 1.0.0',
        '    outputDirectory: gen/users',
        '    endpoints:',
        '      - method: GET',
        '        path: /users',
        '',
      ].join('\n'),
    );

    const run = await runCli(['-c', config, 'require'], (axios) => {
      axios.get.mockResolvedValue({ status: 200, data: Buffer.from('paths: {}'), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(fs.readFileSync(path.join(projectDir, 'gen/users/users.yaml'), 'utf8')).toBe('paths: {}');
    expect(fs.existsSync(path.join(workDir, 'gen'))).toBe(false);
  });
});

describe('apiType grpc on a require', () => {
  const entry = (endpoints: string[]) =>
    [
      'sanshainUrl: http://localhost:3000',
      'serviceName: svc',
      'requires:',
      '  - serviceName: payments',
      '    apiType: grpc',
      '    version: 1.0.0',
      '    outputDirectory: gen',
      '    endpoints:',
      ...endpoints.flatMap((rpc) => ['      - method: RPC', `        path: ${rpc}`]),
      '',
    ].join('\n');
  const PROTO = 'syntax = "proto3";\n';

  it('a single endpoint goes to /require/grpc and is saved as .proto', async () => {
    const config = writeProject(entry(['pay.Payments/Charge']));

    const run = await runCli(['-c', config, 'require'], (axios) => {
      axios.get.mockResolvedValue({ status: 200, data: Buffer.from(PROTO), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.get, 0)[0]).toBe('/require/grpc');
    expect(fs.readFileSync(path.join(projectDir, 'gen/payments.proto'), 'utf8')).toBe(PROTO);
    expect(fs.existsSync(path.join(projectDir, 'gen/payments.yaml'))).toBe(false);
  });

  it('a bundle sends api_type proto and is saved as .proto', async () => {
    const config = writeProject(entry(['pay.Payments/Charge', 'pay.Payments/Refund']));

    const run = await runCli(['-c', config, 'require'], (axios) => {
      axios.post.mockResolvedValue({ status: 200, data: Buffer.from(PROTO), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.post, 0)[0]).toBe('/require-bundle');
    expect(nthCall(run.axios.post, 0)[1].api_type).toBe('proto');
    expect(fs.readFileSync(path.join(projectDir, 'gen/payments_bundle.proto'), 'utf8')).toBe(PROTO);
  });
});

describe('best effort softens failed calls only', () => {
  const OPENAPI = 'openapi: 3.0.3\ninfo:\n  version: 1.0.0\n';
  const ASYNCAPI = 'asyncapi: 2.6.0\ninfo:\n  version: 1.0.0\n';
  // A failed call as axios reports it: an error carrying the answer.
  const boom = Object.assign(new Error('Request failed with status code 500'), {
    response: { status: 500, data: Buffer.from('{"error":"boom"}'), headers: {} },
  });
  const noVersionEndpoint = (axios: MockedHttp) => axios.get.mockRejectedValue(new Error('unreachable'));

  it('a failed provide warns and the next entry is still provided', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovides:\n  - file: openapi.yaml\n  - file: asyncapi.yaml\n    apiType: asyncapi\n',
      { 'openapi.yaml': OPENAPI, 'asyncapi.yaml': ASYNCAPI },
    );
    const mock = (axios: MockedHttp) => {
      noVersionEndpoint(axios);
      axios.post.mockImplementation((url) =>
        url === '/provide' ? Promise.reject(boom) : Promise.resolve({ status: 202, data: PROVIDE_OK, headers: {} }),
      );
    };

    const run = await runCli(['-c', config, '--best-effort', 'provide'], mock);

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain('Error providing spec: Request failed with status 500');
    expect(run.err).toContain('Continuing (best effort)');
    expect(run.axios.post.mock.calls.map((c) => c[0])).toEqual(['/provide', '/provide/asyncapi']);
    expect(run.out).toContain('✓ Provided svc 1.0.0');
    expect(run.out).not.toContain('Successfully provided');

    const strict = await runCli(['-c', config, 'provide'], mock);
    expect(strict.exitCode).toBe(1);
    expect(strict.axios.post).toHaveBeenCalledTimes(1);
  });

  it('a failed require warns and the next entry is still written', async () => {
    const config = writeProject(
      [
        'sanshainUrl: http://localhost:3000',
        'serviceName: svc',
        'requires:',
        '  - serviceName: ghost',
        '    version: 1.0.0',
        '    outputDirectory: gen',
        '    endpoints:',
        '      - method: GET',
        '        path: /x',
        '  - serviceName: users',
        '    version: 1.0.0',
        '    outputDirectory: gen',
        '    endpoints:',
        '      - method: GET',
        '        path: /y',
        '',
      ].join('\n'),
    );

    const run = await runCli(['-c', config, '--best-effort', 'require'], (axios) => {
      axios.get.mockImplementation((url, options) =>
        url === '/version'
          ? Promise.reject(new Error('unreachable'))
          : options.params.producername === 'ghost'
            ? Promise.reject(boom)
            : Promise.resolve({ status: 200, data: Buffer.from('paths: {}'), headers: {} }),
      );
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain('Error requiring ghost 1.0.0');
    expect(fs.readFileSync(path.join(projectDir, 'gen/users.yaml'), 'utf8')).toBe('paths: {}');
  });

  const noCall = (run: RunResult) => {
    expect(run.axios.post).not.toHaveBeenCalled();
    expect(run.axios.get).not.toHaveBeenCalled();
    expect(run.axios.put).not.toHaveBeenCalled();
  };
  const prefixes = {
    provide: 'Error providing spec',
    require: 'Error during require',
    catalog: 'Error pushing catalog',
  } as const;
  const broken: Record<string, { yaml: string; error: string }> = {
    'invalid YAML': { yaml: 'sanshainUrl: [http://localhost:3000\n', error: 'deficient indentation' },
    'a 1.x field': {
      yaml: 'sanshainUrl: http://localhost:3000\nserviceName: svc\ntimeout: 30\n',
      error: "'timeout' is no longer supported",
    },
  };

  for (const command of ['provide', 'require', 'catalog'] as const) {
    describe(`${command}: a missing sanshain.yaml`, () => {
      const missing = () => path.join(projectDir, 'sanshain.yaml');

      it('fails naming the file without best effort', async () => {
        const run = await runCli(['-c', missing(), command]);

        expect(run.exitCode).toBe(1);
        expect(run.err).toContain(`${prefixes[command]}: Configuration file not found: ${missing()}`);
        expect(run.err).not.toContain('Continuing (best effort)');
        noCall(run);
      });

      it('is a warning, exit 0 and no call with --best-effort', async () => {
        const run = await runCli(['-c', missing(), '--best-effort', command]);

        expect(run.exitCode).toBeUndefined();
        expect(run.err).toBe(
          `${prefixes[command]}: Configuration file not found: ${missing()}\nContinuing (best effort)`,
        );
        noCall(run);
      });

      it('is a warning, exit 0 and no call with SANSHAIN_BEST_EFFORT', async () => {
        process.env.SANSHAIN_BEST_EFFORT = '1';

        const run = await runCli(['-c', missing(), command]);

        expect(run.exitCode).toBeUndefined();
        expect(run.err).toContain('Continuing (best effort)');
        noCall(run);
      });

      it('fails under SANSHAIN_STRICT also with best effort', async () => {
        process.env.SANSHAIN_STRICT = 'true';
        process.env.SANSHAIN_BEST_EFFORT = 'true';

        const run = await runCli(['-c', missing(), '--best-effort', command]);

        expect(run.exitCode).toBe(1);
        expect(run.err).toContain(`Configuration file not found: ${missing()}`);
        expect(run.err).not.toContain('Continuing (best effort)');
        noCall(run);
      });
    });

    for (const [name, { yaml, error }] of Object.entries(broken)) {
      describe(`${command}: a broken sanshain.yaml (${name})`, () => {
        it('fails without best effort', async () => {
          const run = await runCli(['-c', writeProject(yaml), command]);

          expect(run.exitCode).toBe(1);
          expect(run.err).toContain(error);
          expect(run.err).not.toContain('Continuing (best effort)');
          noCall(run);
        });

        it('is a warning, exit 0 and no call with --best-effort', async () => {
          const run = await runCli(['-c', writeProject(yaml), '--best-effort', command]);

          expect(run.exitCode).toBeUndefined();
          expect(run.err).toContain(`${prefixes[command]}: `);
          expect(run.err).toContain(error);
          expect(run.err).toContain('Continuing (best effort)');
          noCall(run);
        });

        it('is a warning, exit 0 and no call with SANSHAIN_BEST_EFFORT', async () => {
          process.env.SANSHAIN_BEST_EFFORT = 'true';

          const run = await runCli(['-c', writeProject(yaml), command]);

          expect(run.exitCode).toBeUndefined();
          expect(run.err).toContain('Continuing (best effort)');
          noCall(run);
        });

        it('fails with only the file’s own bestEffort: true', async () => {
          const run = await runCli(['-c', writeProject('bestEffort: true\n' + yaml), command]);

          expect(run.exitCode).toBe(1);
          expect(run.err).toContain(error);
          expect(run.err).not.toContain('Continuing (best effort)');
          noCall(run);
        });

        it('fails under SANSHAIN_STRICT also with best effort', async () => {
          process.env.SANSHAIN_STRICT = 'true';

          const run = await runCli(['-c', writeProject(yaml), '--best-effort', command]);

          expect(run.exitCode).toBe(1);
          expect(run.err).toContain(error);
          expect(run.err).not.toContain('Continuing (best effort)');
          noCall(run);
        });

        it('the file’s own strict: true does not count with best effort', async () => {
          const run = await runCli(['-c', writeProject('strict: true\n' + yaml), '--best-effort', command]);

          expect(run.exitCode).toBeUndefined();
          expect(run.err).toContain('Continuing (best effort)');
          noCall(run);
        });
      });
    }
  }

  it.each([
    ['provide', 'strict: true\n', 'serviceName is required'],
    ['require', 'strict: true\n', 'serviceName is required'],
    ['catalog', 'strict: true\n', 'serviceName is required'],
    ['provide', 'strict: true\nserviceName: svc\n', 'No provide section'],
    ['require', 'strict: true\nserviceName: svc\n', 'No requires configured'],
    ['catalog', 'strict: true\nserviceName: svc\n', 'no catalogInfo'],
  ])('%s: missing configuration under strict fails also with best effort', async (command, yaml, message) => {
    const config = writeProject('sanshainUrl: http://localhost:3000\n' + yaml);

    const run = await runCli(['-c', config, '--best-effort', command]);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(message);
  });
});

describe('an unknown provide apiType', () => {
  const project = () =>
    writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovides:\n  - file: api.raml\n    apiType: raml\n',
      {
        'api.raml': '#%RAML 1.0\n',
      },
    );

  it('fails before any call instead of reporting success', async () => {
    const run = await runCli(['-c', project(), 'provide']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("provides[0]: unsupported apiType 'raml'");
    expect(run.out).not.toContain('Successfully provided');
    expect(run.axios.post).not.toHaveBeenCalled();
  });

  it('is a broken sanshain.yaml: a warning and no call under best effort', async () => {
    const run = await runCli(['-c', project(), '--best-effort', 'provide']);

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain("Error providing spec: provides[0]: unsupported apiType 'raml'");
    expect(run.err).toContain('Continuing (best effort)');
    expect(run.out).not.toContain('Successfully provided');
    expect(run.axios.post).not.toHaveBeenCalled();
  });
});

describe('secrets in the output', () => {
  const failing = (axios: MockedHttp) => {
    const boom = { response: { status: 500, data: Buffer.from('{"error":"boom"}'), headers: {} } };
    axios.get.mockRejectedValue(boom);
    axios.post.mockRejectedValue(boom);
    axios.put.mockRejectedValue(boom);
  };
  const yaml = [
    'serviceName: svc',
    'catalogInfo: catalog-info.yaml',
    'provide:',
    '  file: openapi.yaml',
    'requires:',
    '  - serviceName: users',
    '    version: 1.0.0',
    '    outputDirectory: gen',
    '    endpoints:',
    '      - method: GET',
    '        path: /users',
    '',
  ].join('\n');

  it.each(['provide', 'require', 'catalog'])(
    '%s prints neither the token nor the password of the URL',
    async (command) => {
      const config = writeProject('sanshainUrl: https://ci:pw-in-url@sanshain.example\n' + yaml, {
        'openapi.yaml': 'openapi: 3.0.3\n',
        'catalog-info.yaml': 'kind: Component\n',
      });
      process.env.SANSHAIN_TOKEN = 'san_from_env';

      for (const args of [[], ['--token', 'san_from_flag']]) {
        const run = await runCli(['-c', config, ...args, command], failing);

        expect(run.exitCode).toBe(1);
        expect(`${run.out}\n${run.err}`).toContain('https://sanshain.example/');
        for (const secret of ['san_from_env', 'san_from_flag', 'pw-in-url', 'ci:']) {
          expect(run.out).not.toContain(secret);
          expect(run.err).not.toContain(secret);
        }
      }
    },
  );
});

describe('SANSHAIN_URL precedence', () => {
  const yaml = 'sanshainUrl: http://from-yaml\nserviceName: svc\nprovide:\n  file: openapi.yaml\n';
  const ok = (axios: MockedHttp) => axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
  const baseUrl = (run: RunResult) => nthCall(run.axios.create, 0)[0].baseURL;

  it('uses sanshainUrl from the yaml without flag or environment', async () => {
    const config = writeProject(yaml, { 'openapi.yaml': 'openapi: 3.0.3\n' });
    expect(baseUrl(await runCli(['-c', config, 'provide'], ok))).toBe('http://from-yaml');
  });

  it('SANSHAIN_URL overrides the yaml', async () => {
    const config = writeProject(yaml, { 'openapi.yaml': 'openapi: 3.0.3\n' });
    process.env.SANSHAIN_URL = 'http://from-env';
    expect(baseUrl(await runCli(['-c', config, 'provide'], ok))).toBe('http://from-env');
  });

  it('the --url flag overrides SANSHAIN_URL', async () => {
    const config = writeProject(yaml, { 'openapi.yaml': 'openapi: 3.0.3\n' });
    process.env.SANSHAIN_URL = 'http://from-env';
    expect(baseUrl(await runCli(['-c', config, '--url', 'http://from-flag', 'provide'], ok))).toBe('http://from-flag');
  });
});

describe('SANSHAIN_BEST_EFFORT on the command line', () => {
  it.each(['1', 'TRUE', ' true '])('%j turns a failed provide into a warning', async (value) => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: missing.yaml\n',
    );
    process.env.SANSHAIN_BEST_EFFORT = value;
    const run = await runCli(['-c', config, 'provide']);
    expect(run.exitCode).toBeUndefined();
  });

  it('"yes" is off', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: missing.yaml\n',
    );
    process.env.SANSHAIN_BEST_EFFORT = 'yes';
    const run = await runCli(['-c', config, 'provide']);
    expect(run.exitCode).toBe(1);
  });
});

describe('unknown fields on the command line', () => {
  const misspelt = (strict: boolean) =>
    writeProject(
      [
        'sanshainUrl: http://localhost:3000',
        'serviceName: svc',
        ...(strict ? ['strict: true'] : []),
        'requires:',
        '  - serviceName: users',
        '    verison: 1.0.0',
        '    outputDirectory: gen',
        '    endpoints:',
        '      - method: GET',
        '        path: /users',
        '',
      ].join('\n'),
    );

  it('the cat shows when a later validation error follows', async () => {
    const run = await runCli(['-c', misspelt(false), 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("sanshain.yaml: unknown field 'requires[0].verison' - ignored");
    expect(run.err).toContain("missing 'version'");
  });

  it('a file that does not validate is broken: best effort softens it', async () => {
    const run = await runCli(['-c', misspelt(false), '--best-effort', 'require']);

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain("sanshain.yaml: unknown field 'requires[0].verison' - ignored");
    expect(run.err).toContain("Error during require: requires[0] (users): missing 'version'");
    expect(run.err).toContain('Continuing (best effort)');
    expect(run.axios.get).not.toHaveBeenCalled();
  });

  it('under the file’s own strict a file that does not validate fails without best effort', async () => {
    const run = await runCli(['-c', misspelt(true), 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("sanshain.yaml: unknown field 'requires[0].verison' - rejected (strict)");
    expect(run.err).not.toContain('Continuing (best effort)');
  });

  it('under the file’s own strict a file that does not validate is still softened by best effort', async () => {
    const run = await runCli(['-c', misspelt(true), '--best-effort', 'require']);

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain("sanshain.yaml: unknown field 'requires[0].verison' - ignored");
    expect(run.err).toContain("missing 'version'");
    expect(run.err).toContain('Continuing (best effort)');
    expect(run.axios.get).not.toHaveBeenCalled();
  });

  it('under SANSHAIN_STRICT a file that does not validate fails also with best effort', async () => {
    process.env.SANSHAIN_STRICT = 'true';

    const run = await runCli(['-c', misspelt(false), '--best-effort', 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("sanshain.yaml: unknown field 'requires[0].verison' - rejected (strict)");
    expect(run.err).not.toContain('Continuing (best effort)');
  });

  it('without strict: one cat on stderr, then the provide runs normally', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\ncatalogInf: x\nprovide:\n  file: openapi.yaml\n',
      {
        'openapi.yaml': 'openapi: 3.0.3\n',
      },
    );

    const run = await runCli(['-c', config, 'provide'], (axios) => {
      axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.post).toHaveBeenCalledTimes(1);
    expect(run.err.match(/O_o/g)).toHaveLength(1);
    expect(run.err).toContain("sanshain.yaml: unknown field 'catalogInf' - ignored");
  });

  it('strict fails a file that otherwise validates even under best-effort', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nstrict: true\ncatalogInf: x\nprovide:\n  file: openapi.yaml\n',
      { 'openapi.yaml': 'openapi: 3.0.3\n' },
    );

    const run = await runCli(['-c', config, '--best-effort', 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("sanshain.yaml: unknown field 'catalogInf' - rejected (strict)");
    expect(run.err).not.toContain('Continuing (best effort)');
  });
});

describe('catalog', () => {
  const CATALOG = 'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: orders-service\n';
  const yaml = (extra = 'catalogInfo: backstage/catalog-info.yaml\n') =>
    `sanshainUrl: http://localhost:3000\nserviceName: orders-service\n${extra}`;
  const recorded = (trunk: boolean) => ({
    status: 200,
    data: JSON.stringify({
      system: 'orders-service',
      trunk,
      resources: ['resource:default/orders-db', 'resource:default/orders-bucket'],
    }),
    headers: {},
  });
  const httpError = (status: number, body: unknown) => ({
    response: { status, data: JSON.stringify(body), headers: {} },
  });

  it('a plain build pushes the file relative to sanshain.yaml, without trunk or tag', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, 'catalog'], (axios) => axios.put.mockResolvedValue(recorded(false)));

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.put).toHaveBeenCalledTimes(1);
    expect(nthCall(run.axios.put, 0)[0]).toBe('/catalog/orders-service');
    expect(nthCall(run.axios.put, 0)[1]).toEqual({ catalog_info_yaml: CATALOG });
  });

  it('a trunk build sends trunk: true', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, '--trunk', 'catalog'], (axios) =>
      axios.put.mockResolvedValue(recorded(true)),
    );

    expect(nthCall(run.axios.put, 0)[1]).toEqual({ catalog_info_yaml: CATALOG, trunk: true });
  });

  it('SANSHAIN_TRUNK=1 is a trunk build too', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });
    process.env.SANSHAIN_TRUNK = '1';

    const run = await runCli(['-c', config, 'catalog'], (axios) => axios.put.mockResolvedValue(recorded(true)));

    expect(nthCall(run.axios.put, 0)[1]).toEqual({ catalog_info_yaml: CATALOG, trunk: true });
  });

  it('a tag build sends its Sanshain tag', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, '--tag', 'R1', 'catalog'], (axios) =>
      axios.put.mockResolvedValue(recorded(false)),
    );

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.put, 0)[1]).toEqual({ catalog_info_yaml: CATALOG, tag: 'R1' });
  });

  it('URL-encodes the service name', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: team/orders service\ncatalogInfo: c.yaml\n',
      { 'c.yaml': CATALOG },
    );

    const run = await runCli(['-c', config, 'catalog'], (axios) => axios.put.mockResolvedValue(recorded(false)));

    expect(nthCall(run.axios.put, 0)[0]).toBe('/catalog/team%2Forders%20service');
  });

  it('gzips the payload when compression is on', async () => {
    const config = writeProject(yaml('catalogInfo: c.yaml\ncompression: true\n'), { 'c.yaml': CATALOG });

    const run = await runCli(['-c', config, 'catalog'], (axios) => axios.put.mockResolvedValue(recorded(false)));

    const [, body, options] = nthCall(run.axios.put, 0);
    expect(options.headers['Content-Encoding']).toBe('gzip');
    expect(JSON.parse(zlib.gunzipSync(body as unknown as Buffer).toString('utf8'))).toEqual({
      catalog_info_yaml: CATALOG,
    });
  });

  it('prints the recorded resources on 200', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const trunkRun = await runCli(['-c', config, '--trunk', 'catalog'], (axios) =>
      axios.put.mockResolvedValue(recorded(true)),
    );
    expect(trunkRun.out).toContain(
      'Catalog recorded for orders-service (main+dev): 2 resources\n  resource:default/orders-db\n  resource:default/orders-bucket',
    );

    const devRun = await runCli(['-c', config, 'catalog'], (axios) => axios.put.mockResolvedValue(recorded(false)));
    expect(devRun.out).toContain('Catalog recorded for orders-service (dev): 2 resources');
  });

  it('prints what the service answered without its control characters', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });
    const run = await runCli(['-c', config, 'catalog'], (axios) =>
      axios.put.mockResolvedValue({
        status: 200,
        data: JSON.stringify({
          system: 'orders\nCatalog recorded for evil',
          trunk: false,
          resources: ['resource:default/db\u001b[31m'],
        }),
        headers: {},
      }),
    );
    expect(run.out).toContain('Catalog recorded for orders?Catalog recorded for evil (dev): 1 resources');
    expect(run.out).toContain('  resource:default/db?[31m');
    expect(run.out).not.toContain('\u001b');
  });

  it('a 400 (only an old pre-release service sends one) uses the normal error mapping', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, 'catalog'], (axios) => {
      axios.put.mockRejectedValue(httpError(400, { error: 'bad' }));
      axios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.4.0' }), headers: {} });
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('Request failed with status 400');
  });

  it('best-effort turns that 400 into a warning and exits 0', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, '--best-effort', 'catalog'], (axios) => {
      axios.put.mockRejectedValue(httpError(400, { error: 'bad' }));
      axios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.4.0' }), headers: {} });
    });

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain('Continuing (best effort)');
  });

  it('a 404 says the command needs Sanshain Service 2.4.0, naming the server version', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, 'catalog'], (axios) => {
      axios.put.mockRejectedValue(httpError(404, { error: 'not found' }));
      axios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.3.0' }), headers: {} });
    });

    expect(run.exitCode).toBe(1);
    expect(run.axios.get).toHaveBeenCalledWith('/version', expect.any(Object));
    expect(run.err).toContain('sanshain catalog needs Sanshain Service 2.4.0 or later (server is 2.3.0)');
  });

  it('a 404 with an unknown server version says so', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, 'catalog'], (axios) => {
      axios.put.mockRejectedValue(httpError(404, {}));
      axios.get.mockRejectedValue(new Error('connection refused'));
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('sanshain catalog needs Sanshain Service 2.4.0 or later (server version unknown)');
  });

  it('other failures use the normal error mapping', async () => {
    const config = writeProject(yaml(), { 'backstage/catalog-info.yaml': CATALOG });

    const run = await runCli(['-c', config, 'catalog'], (axios) => {
      axios.put.mockRejectedValue(httpError(500, { error: 'boom' }));
      axios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.4.0' }), headers: {} });
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('Request failed with status 500');
  });

  it('without catalogInfo: warns and exits 0, sending nothing', async () => {
    const config = writeProject(yaml(''));

    const run = await runCli(['-c', config, 'catalog']);

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain('No catalogInfo in sanshain.yaml - skipping catalog.');
    expect(run.axios.put).not.toHaveBeenCalled();
  });

  it('without catalogInfo under strict: fails', async () => {
    const config = writeProject(yaml('strict: true\n'));

    const run = await runCli(['-c', config, 'catalog']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('strict: sanshain.yaml has no catalogInfo');
  });

  it('strict does not ask for provides or requires', async () => {
    const config = writeProject(yaml('catalogInfo: c.yaml\nstrict: true\n'), { 'c.yaml': CATALOG });

    const run = await runCli(['-c', config, 'catalog'], (axios) => axios.put.mockResolvedValue(recorded(false)));

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.put).toHaveBeenCalledTimes(1);
  });

  it('a missing file fails naming the resolved path', async () => {
    const config = writeProject(yaml());

    const run = await runCli(['-c', config, 'catalog']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(path.join(projectDir, 'backstage/catalog-info.yaml'));
    expect(run.axios.put).not.toHaveBeenCalled();
  });

  it('a missing file under best-effort warns and exits 0', async () => {
    const config = writeProject(yaml());
    process.env.SANSHAIN_BEST_EFFORT = 'true';

    const run = await runCli(['-c', config, 'catalog']);

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain(path.join(projectDir, 'backstage/catalog-info.yaml'));
  });
});

describe('version', () => {
  it('--version reports the package version', () => {
    expect(isolated().cli.program.version()).toBe(manifest.version);
  });

  it('is read from package.json, never written into the CLI', () => {
    jest.doMock('../package.json', () => ({ version: '9.8.7' }));
    const { program } = isolated().cli;
    jest.dontMock('../package.json');
    expect(program.version()).toBe('9.8.7');
  });
});

describe('package', () => {
  // A user installing the CLI, or the Action running npx, downloads every
  // runtime dependency: only what the built code requires belongs there.
  it('declares as runtime dependencies exactly the modules the sources import', () => {
    const srcDir = path.join(__dirname, '..', 'src');
    const imported = new Set<string>();
    for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(srcDir, file), 'utf8');
      for (const m of text.matchAll(/(?:from\s+|require\()['"]([^'".][^'"]*)['"]/g)) {
        const spec = m[1] ?? '';
        imported.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] ?? ''));
      }
    }
    const builtins = new Set(builtinModules);
    const external = [...imported].filter((n) => !builtins.has(n) && !n.startsWith('node:')).sort();
    expect(Object.keys(manifest.dependencies).sort()).toEqual(external);
  });
});

describe('no provide skip, no dry-run caching', () => {
  const PROVIDE_YAML = 'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: openapi.yaml\n';
  // The server answers the real content hash, which is what the old local
  // skip compared against.
  const SPEC = 'openapi: 3.0.3\n';
  const ok = (axios: MockedHttp) =>
    axios.post.mockResolvedValue({
      status: 202,
      data: JSON.stringify({
        ...JSON.parse(PROVIDE_OK),
        content_hash: 'sha256:' + crypto.createHash('sha256').update(SPEC, 'utf8').digest('hex'),
      }),
      headers: {},
    });
  const statePath = () => path.join(workDir, 'node_modules/.cache/sanshain/state.json');

  it('a dry-run provide does not stop the following real provide from uploading', async () => {
    const config = writeProject(PROVIDE_YAML, { 'openapi.yaml': 'openapi: 3.0.3\n' });

    const dry = await runCli(['-c', config, 'provide', '--dry-run'], ok);
    expect(dry.axios.post).toHaveBeenCalledTimes(1);
    expect(nthCall(dry.axios.post, 0)[1].dry_run).toBe(true);

    const real = await runCli(['-c', config, 'provide'], ok);
    expect(real.exitCode).toBeUndefined();
    expect(real.axios.post).toHaveBeenCalledTimes(1);
    expect(nthCall(real.axios.post, 0)[1].dry_run).toBe(false);
    expect(real.out).not.toContain('unchanged');
  });

  it('two consecutive provides of the same file both upload', async () => {
    const config = writeProject(PROVIDE_YAML, { 'openapi.yaml': 'openapi: 3.0.3\n' });

    const first = await runCli(['-c', config, 'provide'], ok);
    expect(first.axios.post).toHaveBeenCalledTimes(1);

    const second = await runCli(['-c', config, 'provide'], ok);
    expect(second.axios.post).toHaveBeenCalledTimes(1);
  });

  it('a provides entry left in an old state.json is ignored', async () => {
    const config = writeProject(PROVIDE_YAML, { 'openapi.yaml': 'openapi: 3.0.3\n' });
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(
      statePath(),
      JSON.stringify({
        provides: {
          'openapi.yaml': {
            content_hash: 'sha256:' + crypto.createHash('sha256').update(SPEC, 'utf8').digest('hex'),
            version: '1.0.0',
            last_provided: '2026-01-01T00:00:00Z',
          },
        },
        requires: {},
      }),
    );

    const run = await runCli(['-c', config, 'provide'], ok);

    expect(run.exitCode).toBeUndefined();
    expect(run.axios.post).toHaveBeenCalledTimes(1);
  });

  const REQUIRE_YAML = [
    'sanshainUrl: http://localhost:3000',
    'serviceName: svc',
    'requires:',
    '  - serviceName: users',
    '    version: 1.0.0',
    '    outputDirectory: gen',
    '    endpoints:',
    '      - method: GET',
    '        path: /users',
    '',
  ].join('\n');
  const withEtag = (axios: MockedHttp) =>
    axios.get.mockResolvedValue({ status: 200, data: Buffer.from('paths: {}'), headers: { etag: '"sha256:e1"' } });
  const sentEtag = (run: RunResult) => nthCall(run.axios.get, 0)[1].headers['If-None-Match'];

  it('a dry-run require records no ETag and writes nothing', async () => {
    const config = writeProject(REQUIRE_YAML);

    const dry = await runCli(['-c', config, 'require', '--dry-run'], withEtag);
    expect(dry.exitCode).toBeUndefined();
    expect(nthCall(dry.axios.get, 0)[1].params.dry_run).toBe(true);
    expect(fs.existsSync(statePath())).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'gen'))).toBe(false);
    expect(dry.out).toContain('Dry run - users.yaml not written to gen');

    const real = await runCli(['-c', config, 'require'], withEtag);
    expect(sentEtag(real)).toBeUndefined();
  });

  it('a dry-run bundle writes nothing either', async () => {
    const config = writeProject(REQUIRE_YAML + '      - method: POST\n        path: /users\n');

    const dry = await runCli(['-c', config, 'require', '--dry-run'], (axios) =>
      axios.post.mockResolvedValue({ status: 200, data: Buffer.from('paths: {}'), headers: { etag: '"sha256:e1"' } }),
    );

    expect(dry.exitCode).toBeUndefined();
    expect(nthCall(dry.axios.post, 0)[1].dry_run).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'gen'))).toBe(false);
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it('a normal require still sends the stored ETag as If-None-Match', async () => {
    const config = writeProject(REQUIRE_YAML);

    const first = await runCli(['-c', config, 'require'], withEtag);
    expect(sentEtag(first)).toBeUndefined();
    const second = await runCli(['-c', config, 'require'], (axios) =>
      axios.get.mockResolvedValue({ status: 304, data: Buffer.from(''), headers: {} }),
    );

    expect(sentEtag(second)).toBe('"sha256:e1"');
    expect(second.out).toContain('unchanged (304)');
  });
});

describe('the require ETag per output directory', () => {
  const statePath = () => path.join(workDir, 'node_modules/.cache/sanshain/state.json');
  const entry = (outputDirectory: string) => [
    '  - serviceName: users',
    '    version: 1.0.0',
    `    outputDirectory: ${outputDirectory}`,
    '    endpoints:',
    '      - method: GET',
    '        path: /users',
  ];
  const yaml = (...dirs: string[]) =>
    ['sanshainUrl: http://localhost:3000', 'serviceName: svc', 'requires:', ...dirs.flatMap(entry), ''].join('\n');
  // A 304 whenever an ETag is sent, as the service answers an unchanged spec.
  const server = (axios: MockedHttp) =>
    axios.get.mockImplementation((_url, options) =>
      Promise.resolve(
        options.headers['If-None-Match']
          ? { status: 304, data: Buffer.from(''), headers: {} }
          : { status: 200, data: Buffer.from('paths: {}'), headers: { etag: '"sha256:e1"' } },
      ),
    );

  it('the same endpoint required into two directories is written to both', async () => {
    const config = writeProject(yaml('gen/a', 'gen/b'));

    const run = await runCli(['-c', config, 'require'], server);

    expect(run.exitCode).toBeUndefined();
    expect(fs.readFileSync(path.join(projectDir, 'gen/a/users.yaml'), 'utf8')).toBe('paths: {}');
    expect(fs.readFileSync(path.join(projectDir, 'gen/b/users.yaml'), 'utf8')).toBe('paths: {}');
    expect(Object.keys((JSON.parse(fs.readFileSync(statePath(), 'utf8')) as { requires: object }).requires)).toEqual([
      'users|1.0.0|GET|/users|out=gen/a',
      'users|1.0.0|GET|/users|out=gen/b',
    ]);
  });

  it('a deleted output file is fetched again instead of being skipped', async () => {
    const config = writeProject(yaml('gen'));
    await runCli(['-c', config, 'require'], server);
    fs.rmSync(path.join(projectDir, 'gen/users.yaml'));

    const run = await runCli(['-c', config, 'require'], server);

    expect(nthCall(run.axios.get, 0)[1].headers['If-None-Match']).toBeUndefined();
    expect(fs.readFileSync(path.join(projectDir, 'gen/users.yaml'), 'utf8')).toBe('paths: {}');
  });

  it('a present output file still sends the stored ETag', async () => {
    const config = writeProject(yaml('gen'));
    await runCli(['-c', config, 'require'], server);

    const run = await runCli(['-c', config, 'require'], server);

    expect(nthCall(run.axios.get, 0)[1].headers['If-None-Match']).toBe('"sha256:e1"');
    expect(run.out).toContain('unchanged (304)');
  });
});

describe('outputFile on a require', () => {
  const yaml = (outputFile: string | undefined, endpoints: string[] = ['/users']) =>
    [
      'sanshainUrl: http://localhost:3000',
      'serviceName: svc',
      'requires:',
      '  - serviceName: users',
      '    version: 1.0.0',
      '    outputDirectory: gen',
      ...(outputFile === undefined ? [] : [`    outputFile: ${outputFile}`]),
      '    endpoints:',
      ...endpoints.flatMap((endpoint) => ['      - method: GET', `        path: ${endpoint}`]),
      '',
    ].join('\n');
  const output = (name: string) => path.join(projectDir, 'gen', name);
  // A 304 whenever an ETag is sent, as the service answers an unchanged spec.
  const server = (axios: MockedHttp) => {
    const answer = (options: { headers: Record<string, string | undefined> }) =>
      Promise.resolve(
        options.headers['If-None-Match']
          ? { status: 304, data: Buffer.from(''), headers: {} }
          : { status: 200, data: Buffer.from('paths: {}'), headers: { etag: '"sha256:e1"' } },
      );
    axios.get.mockImplementation((_url, options) => answer(options));
    axios.post.mockImplementation((_url, _body, options) => answer(options));
  };

  it('a single require writes the file it names', async () => {
    const config = writeProject(yaml('users-api.yaml'));

    const run = await runCli(['-c', config, 'require'], server);

    expect(run.exitCode).toBeUndefined();
    expect(run.out).toContain('Saved users-api.yaml to gen');
    expect(fs.readFileSync(output('users-api.yaml'), 'utf8')).toBe('paths: {}');
    expect(fs.existsSync(output('users.yaml'))).toBe(false);
  });

  it('a bundle writes the file it names', async () => {
    const config = writeProject(yaml('users-api.yaml', ['/users', '/users/{id}']));

    const run = await runCli(['-c', config, 'require'], server);

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.post, 0)[0]).toBe('/require-bundle');
    expect(fs.readFileSync(output('users-api.yaml'), 'utf8')).toBe('paths: {}');
    expect(fs.existsSync(output('users_bundle.yaml'))).toBe(false);
  });

  it('adding an endpoint keeps the name', async () => {
    await runCli(['-c', writeProject(yaml('users-api.yaml')), 'require'], server);
    fs.writeFileSync(output('users-api.yaml'), 'old');

    const run = await runCli(['-c', writeProject(yaml('users-api.yaml', ['/users', '/orders'])), 'require'], server);

    expect(run.exitCode).toBeUndefined();
    expect(fs.readFileSync(output('users-api.yaml'), 'utf8')).toBe('paths: {}');
    expect(fs.readdirSync(path.join(projectDir, 'gen'))).toEqual(['users-api.yaml']);
  });

  it('a renamed file is fetched again, and the file under the old name stays', async () => {
    await runCli(['-c', writeProject(yaml(undefined)), 'require'], server);

    const run = await runCli(['-c', writeProject(yaml('users-api.yaml')), 'require'], server);

    expect(nthCall(run.axios.get, 0)[1].headers['If-None-Match']).toBeUndefined();
    expect(fs.readFileSync(output('users-api.yaml'), 'utf8')).toBe('paths: {}');
    expect(fs.readFileSync(output('users.yaml'), 'utf8')).toBe('paths: {}');
  });

  it('two entries that swap their outputFile fetch both again and write each spec to its file', async () => {
    const entry = (producer: string, file: string) => [
      `  - serviceName: ${producer}`,
      '    version: 1.0.0',
      '    outputDirectory: gen',
      `    outputFile: ${file}`,
      '    endpoints:',
      '      - method: GET',
      `        path: /${producer}`,
    ];
    const swap = (users: string, orders: string) =>
      writeProject(
        [
          'sanshainUrl: http://localhost:3000',
          'serviceName: svc',
          'requires:',
          ...entry('users', users),
          ...entry('orders', orders),
          '',
        ].join('\n'),
      );
    // Each producer's spec names it, under an ETag of its own; a sent ETag gets a 304.
    const specs = (axios: MockedHttp) => {
      axios.get.mockImplementation((_url, options) => {
        const producer = String(options.params.producername);
        return Promise.resolve(
          options.headers['If-None-Match']
            ? { status: 304, data: Buffer.from(''), headers: {} }
            : { status: 200, data: Buffer.from(`spec: ${producer}`), headers: { etag: `"sha256:${producer}"` } },
        );
      });
    };
    await runCli(['-c', swap('a.yaml', 'b.yaml'), 'require'], specs);

    const run = await runCli(['-c', swap('b.yaml', 'a.yaml'), 'require'], specs);

    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.get, 0)[1].headers['If-None-Match']).toBeUndefined();
    expect(nthCall(run.axios.get, 1)[1].headers['If-None-Match']).toBeUndefined();
    expect(fs.readFileSync(output('b.yaml'), 'utf8')).toBe('spec: users');
    expect(fs.readFileSync(output('a.yaml'), 'utf8')).toBe('spec: orders');
  });

  it('a refused outputFile stops the command before any call', async () => {
    const config = writeProject(yaml('../users.yaml'));

    const run = await runCli(['-c', config, 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("requires[0] (users): outputFile '../users.yaml' is not a file name");
    expect(run.axios.get).not.toHaveBeenCalled();
    expect(run.axios.post).not.toHaveBeenCalled();
  });

  it('two entries writing the same file stop the command before any call', async () => {
    const orders = [
      '  - serviceName: orders',
      '    version: 1.0.0',
      '    outputDirectory: gen',
      '    outputFile: api.yaml',
      '    endpoints:',
      '      - method: GET',
      '        path: /orders',
      '',
    ];
    const config = writeProject(yaml('api.yaml') + orders.join('\n'));

    const run = await runCli(['-c', config, 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(`requires[1] (orders): writes ${output('api.yaml')}, which requires[0] (users) writes`);
    expect(run.axios.get).not.toHaveBeenCalled();
    expect(run.axios.post).not.toHaveBeenCalled();
  });
});

describe('format: openapi on asyncapi requires', () => {
  const OPENAPI = 'openapi: 3.0.3\npaths: {}\n';
  const ASYNCAPI = 'asyncapi: 2.6.0\nchannels: {}\n';
  const entry = (extra: string, endpoints = 1) =>
    [
      'sanshainUrl: http://localhost:3000',
      'serviceName: svc',
      'requires:',
      '  - serviceName: events',
      '    version: 1.0.0',
      '    outputDirectory: gen',
      extra,
      '    endpoints:',
      ...Array.from({ length: endpoints }, (_, i) => `      - method: SUB\n        path: user/signup${String(i)}`),
      '',
    ]
      .filter((line) => line !== '')
      .join('\n') + '\n';
  const answer = (body: string, etag?: string) => ({
    status: 200,
    data: Buffer.from(body),
    headers: etag ? { etag } : {},
  });
  const output = (name: string) => path.join(projectDir, 'gen', name);

  it('the single-endpoint call carries format=openapi and writes the usual file', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));

    const run = await runCli(['-c', config, 'require'], (axios) => axios.get.mockResolvedValue(answer(OPENAPI)));

    expect(run.exitCode).toBeUndefined();
    expect(run.err).not.toContain('O_o');
    expect(nthCall(run.axios.get, 0)[0]).toBe('/require/asyncapi');
    expect(nthCall(run.axios.get, 0)[1].params.format).toBe('openapi');
    expect(fs.readFileSync(output('events.yaml'), 'utf8')).toBe(OPENAPI);
  });

  it('the bundle call carries format=openapi as a query parameter', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi', 2));

    const run = await runCli(['-c', config, 'require'], (axios) => axios.post.mockResolvedValue(answer(OPENAPI)));

    expect(run.exitCode).toBeUndefined();
    const [url, body, options] = nthCall(run.axios.post, 0);
    expect(url).toBe('/require-bundle');
    expect(options.params).toEqual({ format: 'openapi' });
    expect(body).not.toHaveProperty('format');
    expect(fs.readFileSync(output('events_bundle.yaml'), 'utf8')).toBe(OPENAPI);
  });

  it('without format nothing is sent', async () => {
    const single = writeProject(entry('    apiType: asyncapi'));
    const run = await runCli(['-c', single, 'require'], (axios) => axios.get.mockResolvedValue(answer(ASYNCAPI)));
    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.get, 0)[1].params).not.toHaveProperty('format');

    const bundle = writeProject(entry('    apiType: asyncapi', 2));
    const bundleRun = await runCli(['-c', bundle, 'require'], (axios) =>
      axios.post.mockResolvedValue(answer(ASYNCAPI)),
    );
    expect(bundleRun.exitCode).toBeUndefined();
    expect(nthCall(bundleRun.axios.post, 0)[2]).not.toHaveProperty('params');
  });

  it('format with another apiType is rejected before any call', async () => {
    const config = writeProject(entry('    apiType: openapi\n    format: openapi'));

    const run = await runCli(['-c', config, 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("requires[0] (events): format 'openapi' with apiType 'openapi' is not supported");
    expect(run.err).toContain("'format: openapi' with 'apiType: asyncapi'");
    expect(run.axios.get).not.toHaveBeenCalled();
    expect(run.axios.post).not.toHaveBeenCalled();
  });

  it('format without apiType is rejected too', async () => {
    const config = writeProject(entry('    format: openapi'));
    const run = await runCli(['-c', config, 'require']);
    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("requires[0] (events): format 'openapi' with apiType 'openapi' is not supported");
  });

  it('an unknown format value is rejected before any call', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: proto'));

    const run = await runCli(['-c', config, 'require']);

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain("requires[0] (events): format 'proto' with apiType 'asyncapi' is not supported");
    expect(run.axios.get).not.toHaveBeenCalled();
  });

  it('a non-OpenAPI answer means the service is too old, naming its version', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));

    const run = await runCli(['-c', config, 'require'], (axios) =>
      axios.get.mockImplementation((url) =>
        Promise.resolve(
          url === '/version'
            ? { status: 200, data: JSON.stringify({ version: '2.3.0' }), headers: {} }
            : answer(ASYNCAPI),
        ),
      ),
    );

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('format: openapi needs Sanshain Service 2.4.0 or later (server is 2.3.0)');
    expect(fs.existsSync(output('events.yaml'))).toBe(false);
  });

  it('a non-OpenAPI answer with an unknown server version says so', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi', 2));

    const run = await runCli(['-c', config, 'require'], (axios) => {
      axios.post.mockResolvedValue(answer(ASYNCAPI));
      axios.get.mockRejectedValue(new Error('connection refused'));
    });

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('format: openapi needs Sanshain Service 2.4.0 or later (server version unknown)');
    expect(fs.existsSync(output('events_bundle.yaml'))).toBe(false);
  });

  it('best-effort turns the non-OpenAPI answer into a warning and writes nothing', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));

    const run = await runCli(['-c', config, '--best-effort', 'require'], (axios) =>
      axios.get.mockImplementation((url) =>
        Promise.resolve(
          url === '/version'
            ? { status: 200, data: JSON.stringify({ version: '2.3.0' }), headers: {} }
            : answer(ASYNCAPI),
        ),
      ),
    );

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain('format: openapi needs Sanshain Service 2.4.0 or later (server is 2.3.0)');
    expect(run.err).toContain('Continuing (best effort)');
    expect(fs.existsSync(output('events.yaml'))).toBe(false);
  });

  const rejectFormat = (serverVersion: string | null, error: string) => (axios: MockedHttp) =>
    axios.get.mockImplementation((url) => {
      if (url === '/version') {
        return serverVersion === null
          ? Promise.reject(new Error('connection refused'))
          : Promise.resolve({ status: 200, data: JSON.stringify({ version: serverVersion }), headers: {} });
      }
      // A failed call as axios reports it: an error carrying the answer.
      return Promise.reject(
        Object.assign(new Error('Request failed with status code 400'), {
          response: { status: 400, data: JSON.stringify({ error }), headers: {} },
        }),
      );
    });

  it('a 400 on the single route from a pre-2.4.0 service means it needs 2.4.0', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));

    const run = await runCli(['-c', config, 'require'], rejectFormat('2.3.0', 'unknown field `format`'));

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('format: openapi needs Sanshain Service 2.4.0 or later (server is 2.3.0)');
    expect(run.err).not.toContain('unknown field');
    expect(fs.existsSync(output('events.yaml'))).toBe(false);
  });

  it.each(['2', 'v2.x'])('a server version %j without a readable minor counts as minor 0', async (version) => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));

    const run = await runCli(['-c', config, 'require'], rejectFormat(version, 'unknown field `format`'));

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(`format: openapi needs Sanshain Service 2.4.0 or later (server is ${version})`);
  });

  it('the same 400 with /version failing says the server version is unknown', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));

    const run = await runCli(['-c', config, 'require'], rejectFormat(null, 'unknown field `format`'));

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('format: openapi needs Sanshain Service 2.4.0 or later (server version unknown)');
  });

  it("a 2.4.0 service's own 400 passes through unchanged", async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));
    const conversion = 'cannot render format openapi: message payload is Avro';

    const run = await runCli(['-c', config, 'require'], rejectFormat('2.4.0', conversion));

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(conversion);
    expect(run.err).not.toContain('needs Sanshain Service 2.4.0');
  });

  it('best-effort turns the old-service 400 into a warning and writes nothing', async () => {
    const config = writeProject(entry('    apiType: asyncapi\n    format: openapi'));

    const run = await runCli(
      ['-c', config, '--best-effort', 'require'],
      rejectFormat('2.3.0', 'unknown field `format`'),
    );

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain('format: openapi needs Sanshain Service 2.4.0 or later (server is 2.3.0)');
    expect(run.err).toContain('Continuing (best effort)');
    expect(fs.existsSync(output('events.yaml'))).toBe(false);
  });

  it('the ETag is kept per format', async () => {
    const withFormat = entry('    apiType: asyncapi\n    format: openapi');
    const without = entry('    apiType: asyncapi');
    const sent = (run: RunResult) => nthCall(run.axios.get, 0)[1].headers['If-None-Match'];

    const first = await runCli(['-c', writeProject(withFormat), 'require'], (axios) =>
      axios.get.mockResolvedValue(answer(OPENAPI, '"openapi-etag"')),
    );
    expect(sent(first)).toBeUndefined();

    const plain = await runCli(['-c', writeProject(without), 'require'], (axios) =>
      axios.get.mockResolvedValue(answer(ASYNCAPI, '"asyncapi-etag"')),
    );
    expect(sent(plain)).toBeUndefined();

    const again = await runCli(['-c', writeProject(withFormat), 'require'], (axios) =>
      axios.get.mockResolvedValue({ status: 304, data: Buffer.from(''), headers: {} }),
    );
    expect(sent(again)).toBe('"openapi-etag"');

    const plainAgain = await runCli(['-c', writeProject(without), 'require'], (axios) =>
      axios.get.mockResolvedValue({ status: 304, data: Buffer.from(''), headers: {} }),
    );
    expect(sent(plainAgain)).toBe('"asyncapi-etag"');
  });
});

describe('Sanshain-Warning', () => {
  const NO_BRANCH = "no sanshain-branch 'R9' - this build was not recorded in a release graph";
  const BOTH = 'trunk and tag are mutually exclusive - this build is recorded in neither';
  const PROVIDE_YAML = 'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovide:\n  file: openapi.yaml\n';
  const SPEC = { 'openapi.yaml': 'openapi: 3.0.3\n' };
  const warned = (warning: string | string[], data: string | Buffer = PROVIDE_OK, status = 202) => ({
    status,
    data,
    headers: { 'sanshain-warning': warning },
  });

  it('provide prints a single warning and exits 0', async () => {
    const config = writeProject(PROVIDE_YAML, SPEC);

    const run = await runCli(['-c', config, '--tag', 'R9', 'provide'], (axios) =>
      axios.post.mockResolvedValue(warned(NO_BRANCH)),
    );

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain(`⚠ ${NO_BRANCH}`);
    expect(run.out).toContain('Successfully provided spec(s).');
  });

  it('prints every header line once, never splitting one on its commas', async () => {
    const config = writeProject(PROVIDE_YAML, SPEC);

    const run = await runCli(['-c', config, 'provide'], (axios) =>
      axios.post.mockResolvedValue(warned(['first, with a comma', 'second'])),
    );

    expect(run.exitCode).toBeUndefined();
    expect(run.err.split('\n').filter((l) => l.startsWith('⚠'))).toEqual(['⚠ first, with a comma', '⚠ second']);
  });

  it('strict fails after the call with the first warning', async () => {
    const config = writeProject(`${PROVIDE_YAML}strict: true\n`, SPEC);

    const run = await runCli(['-c', config, 'provide'], (axios) =>
      axios.post.mockResolvedValue(warned([NO_BRANCH, 'second'])),
    );

    expect(run.exitCode).toBe(1);
    expect(run.axios.post).toHaveBeenCalledTimes(1);
    expect(run.err).toContain('⚠ second');
    expect(run.err).toContain(`strict: Sanshain warned: ${NO_BRANCH}`);
    expect(run.err).not.toContain('Continuing (best effort)');
  });

  it('best-effort does not soften strict', async () => {
    const config = writeProject(`${PROVIDE_YAML}strict: true\n`, SPEC);

    const run = await runCli(['-c', config, '--best-effort', 'provide'], (axios) =>
      axios.post.mockResolvedValue(warned(NO_BRANCH)),
    );

    expect(run.exitCode).toBe(1);
    expect(run.err).toContain(`strict: Sanshain warned: ${NO_BRANCH}`);
  });

  it('an error response carrying a warning prints it, and under strict the error before the strict failure', async () => {
    const config = writeProject(PROVIDE_YAML, SPEC);
    const failing = (axios: MockedHttp) => {
      axios.post.mockRejectedValue({
        response: { status: 500, data: JSON.stringify({ error: 'boom' }), headers: { 'sanshain-warning': 'a, b' } },
      });
      axios.get.mockResolvedValue({ status: 200, data: JSON.stringify({ version: '2.4.0' }), headers: {} });
    };

    const plain = await runCli(['-c', config, 'provide'], failing);
    expect(plain.exitCode).toBe(1);
    expect(plain.err).toContain('⚠ a, b');
    expect(plain.err).toContain('Error providing spec: Request failed with status 500');

    writeProject(`${PROVIDE_YAML}strict: true\n`, SPEC);
    const strict = await runCli(['-c', config, 'provide'], failing);
    expect(strict.exitCode).toBe(1);
    const error = strict.err.indexOf('Request failed with status 500');
    const failure = strict.err.indexOf('strict: Sanshain warned: a, b');
    expect(error).toBeGreaterThanOrEqual(0);
    expect(failure).toBeGreaterThan(error);
  });

  it('retire prints the warning too', async () => {
    const config = writeProject(
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nprovides:\n  - apiType: asyncapi\n    retired: true\n',
    );

    const run = await runCli(['-c', config, 'provide'], (axios) =>
      axios.post.mockResolvedValue(
        warned('retire warning', JSON.stringify({ trunk_pins_closed: 0, contracts_released: 0 })),
      ),
    );

    expect(run.exitCode).toBeUndefined();
    expect(run.err).toContain('⚠ retire warning');
  });

  describe('on require', () => {
    const requireYaml = (endpoints: string, extra = '') =>
      'sanshainUrl: http://localhost:3000\nserviceName: svc\nrequires:\n  - serviceName: up\n    version: 1.0.0\n' +
      `    outputDirectory: out\n    endpoints:\n${endpoints}${extra}`;
    const ONE = '      - method: GET\n        path: /a\n';
    const TWO = `${ONE}      - method: GET\n        path: /b\n`;

    it('the single require prints the warning and writes the file', async () => {
      const config = writeProject(requireYaml(ONE));

      const run = await runCli(['-c', config, '--tag', 'R9', 'require'], (axios) =>
        axios.get.mockResolvedValue(warned(NO_BRANCH, Buffer.from('paths: {}'), 200)),
      );

      expect(run.exitCode).toBeUndefined();
      expect(run.err).toContain(`⚠ ${NO_BRANCH}`);
      expect(fs.existsSync(path.join(projectDir, 'out/up.yaml'))).toBe(true);
    });

    it('the bundle under strict and best-effort fails and writes nothing', async () => {
      const config = writeProject(requireYaml(TWO, 'strict: true\nbestEffort: true\n'));

      const run = await runCli(['-c', config, '--tag', 'R9', 'require'], (axios) =>
        axios.post.mockResolvedValue(warned(NO_BRANCH, Buffer.from('paths: {}'), 200)),
      );

      expect(run.exitCode).toBe(1);
      expect(run.err).toContain(`strict: Sanshain warned: ${NO_BRANCH}`);
      expect(fs.existsSync(path.join(projectDir, 'out/up_bundle.yaml'))).toBe(false);
    });
  });

  describe('local trunk and tag', () => {
    it('warns, sends neither and exits 0', async () => {
      const config = writeProject(PROVIDE_YAML, SPEC);

      const run = await runCli(['-c', config, '--trunk', '--tag', 'R1', 'provide'], (axios) =>
        axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} }),
      );

      expect(run.exitCode).toBeUndefined();
      expect(run.err).toContain(`⚠ ${BOTH}`);
      const sent = nthCall(run.axios.post, 0)[1];
      expect(sent).not.toHaveProperty('trunk');
      expect(sent).not.toHaveProperty('tag');
    });

    it('from the environment as well', async () => {
      const config = writeProject(PROVIDE_YAML, SPEC);
      process.env.SANSHAIN_TRUNK = 'true';
      process.env.SANSHAIN_TAG = 'R1';

      const run = await runCli(['-c', config, 'provide'], (axios) =>
        axios.post.mockResolvedValue({ status: 202, data: PROVIDE_OK, headers: {} }),
      );

      expect(run.exitCode).toBeUndefined();
      expect(run.err).toContain(`⚠ ${BOTH}`);
      expect(nthCall(run.axios.post, 0)[1]).not.toHaveProperty('trunk');
    });

    it('under strict fails before any request, even with best-effort', async () => {
      const config = writeProject(`${PROVIDE_YAML}strict: true\nbestEffort: true\n`, SPEC);

      const run = await runCli(['-c', config, '--trunk', '--tag', 'R1', 'provide']);

      expect(run.exitCode).toBe(1);
      expect(run.err).toContain(`strict: ${BOTH}`);
      expect(run.err).not.toContain('Sanshain warned');
      expect(run.axios.post).not.toHaveBeenCalled();
    });
  });

  describe('on catalog', () => {
    const CATALOG_YAML = 'sanshainUrl: http://localhost:3000\nserviceName: orders-service\ncatalogInfo: c.yaml\n';
    const FILES = { 'c.yaml': 'kind: Component\n' };
    const notRecorded = (headers: Record<string, unknown> = {}) => ({
      status: 200,
      data: JSON.stringify({ system: 'orders-service', trunk: false, resources: [], recorded: false }),
      headers,
    });
    const REASON = "no Component named 'orders-service'";

    it('recorded: false prints the reason from the header and exits 0', async () => {
      const config = writeProject(CATALOG_YAML, FILES);

      const run = await runCli(['-c', config, 'catalog'], (axios) =>
        axios.put.mockResolvedValue(notRecorded({ 'sanshain-warning': REASON })),
      );

      expect(run.exitCode).toBeUndefined();
      expect(run.err).toContain(`⚠ ${REASON}`);
      expect(run.out).not.toContain('Catalog recorded');
    });

    it('recorded: false without a header still warns', async () => {
      const config = writeProject(CATALOG_YAML, FILES);

      const run = await runCli(['-c', config, 'catalog'], (axios) => axios.put.mockResolvedValue(notRecorded()));

      expect(run.exitCode).toBeUndefined();
      expect(run.err).toContain(`⚠ Sanshain did not record ${path.join(projectDir, 'c.yaml')}`);
    });

    it('recorded: false under strict fails', async () => {
      const config = writeProject(`${CATALOG_YAML}strict: true\n`, FILES);

      const run = await runCli(['-c', config, 'catalog'], (axios) =>
        axios.put.mockResolvedValue(notRecorded({ 'sanshain-warning': REASON })),
      );

      expect(run.exitCode).toBe(1);
      expect(run.err).toContain(`strict: Sanshain warned: ${REASON}`);
    });

    it('recorded missing counts as recorded', async () => {
      const config = writeProject(CATALOG_YAML, FILES);

      const run = await runCli(['-c', config, 'catalog'], (axios) =>
        axios.put.mockResolvedValue({
          status: 200,
          data: JSON.stringify({ system: 'orders-service', trunk: false, resources: ['resource:default/db'] }),
          headers: {},
        }),
      );

      expect(run.exitCode).toBeUndefined();
      expect(run.out).toContain('Catalog recorded for orders-service (dev): 1 resources');
      expect(run.err).not.toContain('⚠');
    });
  });
});

describe('upgrades', () => {
  const PINNED =
    'sanshainUrl: http://localhost:3000\nserviceName: shop\nrequires:\n  - serviceName: orders # the order API\n    version: 1.0.0\n    outputDirectory: gen\n    endpoints: [{ method: GET, path: /orders }]\n';

  it('a require prints the proposal under the alert cat and still succeeds under strict', async () => {
    const config = writeProject('strict: true\n' + PINNED);
    const run = await runCli(['-c', config, 'require'], (axios) =>
      axios.get.mockResolvedValue({
        status: 200,
        data: Buffer.from('openapi: 3.0.3\n'),
        headers: { 'x-sanshain-upgrade': '1.5.0' },
      }),
    );
    expect(run.exitCode).toBeUndefined();
    expect(run.out).toContain('( o.o )  !  upgrade available');
    expect(run.out).toContain(
      "Sanshain: orders 1.0.0 -> 1.5.0 breaks none of your endpoints. Run 'npx sanshain upgrade' to move sanshain.yaml.",
    );
  });

  it('upgrade moves sanshain.yaml as text and sends every require', async () => {
    const config = writeProject(PINNED);
    const run = await runCli(['-c', config, 'upgrade'], (axios) =>
      axios.post.mockResolvedValue({
        status: 200,
        data: JSON.stringify({
          plan: [{ producername: 'orders', version: '1.0.0', found: true, upgrade: '1.3.0', replaced: [] }],
        }),
        headers: {},
      }),
    );
    expect(run.exitCode).toBeUndefined();
    expect(nthCall(run.axios.post, 0)[0]).toBe('/upgrade-plan');
    expect(nthCall(run.axios.post, 0)[1]).toEqual({
      requires: [
        {
          producername: 'orders',
          api_type: 'openapi',
          version: '1.0.0',
          endpoints: [{ method: 'GET', path: '/orders' }],
        },
      ],
    });
    expect(fs.readFileSync(config, 'utf8')).toBe(PINNED.replace('version: 1.0.0', 'version: 1.3.0'));
    expect(run.out).toContain('orders 1.0.0 -> 1.3.0');
  });

  it('upgrade lists replaced endpoints, and says when nothing moves or nothing is required', async () => {
    const config = writeProject(PINNED);
    const moved = await runCli(['-c', config, 'upgrade'], (axios) =>
      axios.post.mockResolvedValue({
        status: 200,
        data: JSON.stringify({
          plan: [
            {
              producername: 'orders',
              version: '1.0.0',
              found: true,
              upgrade: '1.3.0',
              replaced: [{ method: 'GET', path: '/orders', replaced_by: { method: 'GET', path: '/v2/orders' } }],
            },
          ],
        }),
        headers: {},
      }),
    );
    expect(moved.out).toContain('  GET /orders -> GET /v2/orders');
    expect(fs.readFileSync(config, 'utf8')).toContain('path: /v2/orders');

    const still = await runCli(['-c', config, 'upgrade'], (axios) =>
      axios.post.mockResolvedValue({ status: 200, data: JSON.stringify({ plan: [{ upgrade: null }] }), headers: {} }),
    );
    expect(still.out).toContain('every require is on its newest compatible version');

    const none = writeProject('sanshainUrl: http://localhost:3000\nserviceName: shop\n');
    const empty = await runCli(['-c', none, 'upgrade']);
    expect(empty.out).toContain('has no requires to move');
  });

  it('a failed upgrade plan exits 1', async () => {
    const config = writeProject(PINNED);
    const run = await runCli(['-c', config, 'upgrade'], (axios) =>
      axios.post.mockRejectedValue({ response: { status: 500, data: 'boom', headers: {} } }),
    );
    expect(run.exitCode).toBe(1);
    expect(run.err).toContain('Error during upgrade');
    expect(fs.readFileSync(config, 'utf8')).toBe(PINNED);
  });

  it('an older service leaves the file with a warning', async () => {
    const config = writeProject(PINNED);
    const run = await runCli(['-c', config, 'upgrade'], (axios) =>
      axios.post.mockRejectedValue({ response: { status: 404, data: '', headers: {} } }),
    );
    expect(run.exitCode).toBeUndefined();
    expect(fs.readFileSync(config, 'utf8')).toBe(PINNED);
    expect(run.err).toContain('has no upgrade plan (needs 2.20.0)');
  });
});
