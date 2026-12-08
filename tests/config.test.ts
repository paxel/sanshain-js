import {
  RequireConfig,
  UnknownFieldsError,
  envFlag,
  gitHead,
  loadConfig,
  requireFileName,
  requiresHash,
  resolveOrigin,
  resolveStability,
  resolveStream,
  streamDeclared,
} from '../src/config';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

describe('Configuration parsing', () => {
  const testYamlPath = path.resolve(__dirname, 'test-sanshain.yaml');

  const writeConfig = (yamlContent: string) => {
    fs.writeFileSync(testYamlPath, yamlContent);
  };

  afterEach(() => {
    if (fs.existsSync(testYamlPath)) {
      fs.unlinkSync(testYamlPath);
    }
  });

  it('should parse a valid 2.0 sanshain.yaml', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
compression: true
provide:
  openApiFile: spec.yaml
requires:
  - serviceName: other-service
    version: 1.2.0
    outputDirectory: gen
    endpoints:
      - method: GET
        path: /api
`);

    const config = loadConfig(testYamlPath);
    expect(config.sanshainUrl).toBe('http://localhost:3000');
    expect(config.serviceName).toBe('test-service');
    expect(config.compression).toBe(true);
    expect(config.provide?.openApiFile).toBe('spec.yaml');
    expect(config.requires?.[0]?.serviceName).toBe('other-service');
    expect(config.requires?.[0]?.version).toBe('1.2.0');
  });

  it('should resolve merge keys, so requires entries can share settings through an anchor', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
requires:
  - &other
    serviceName: other-service
    version: 1.2.0
    outputDirectory: gen
    endpoints:
      - method: GET
        path: /api
  - <<: *other
    outputDirectory: gen2
`);

    const config = loadConfig(testYamlPath);
    expect(config.requires?.[1]?.serviceName).toBe('other-service');
    expect(config.requires?.[1]?.version).toBe('1.2.0');
    expect(config.requires?.[1]?.outputDirectory).toBe('gen2');
  });

  it('should throw error on missing required field', () => {
    writeConfig(`
serviceName: test-service
`);

    expect(() => loadConfig(testYamlPath)).toThrow('Missing required field: sanshainUrl');
  });

  it('should reject a requires entry without a version pin, with a migration hint', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
requires:
  - serviceName: user-service
    outputDirectory: gen
    endpoints:
      - method: GET
        path: /api
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "requires[0] (user-service): missing 'version' — Sanshain 2.0 pins exact versions; add e.g. version: 1.2.0 (list available: GET /producers/user-service/versions)",
    );
  });

  it('should reject an unknown requires apiType, and take every provide spelling', () => {
    const entry = (apiType: string) => `
sanshainUrl: http://localhost:3000
serviceName: test-service
requires:
  - serviceName: user-service
    apiType: ${apiType}
    version: 1.0.0
    outputDirectory: gen
    endpoints:
      - method: GET
        path: /api
`;
    writeConfig(entry('graphql'));
    expect(() => loadConfig(testYamlPath)).toThrow(
      "requires[0] (user-service): unsupported apiType 'graphql' — use openapi, asyncapi or proto (grpc means proto)",
    );
    for (const apiType of ['openapi', 'asyncapi', 'proto', 'grpc']) {
      writeConfig(entry(apiType));
      expect(loadConfig(testYamlPath).requires?.[0]?.apiType).toBe(apiType);
    }
  });

  it('should reject an unknown provide apiType, also on a retired entry', () => {
    writeConfig(
      'sanshainUrl: http://localhost:3000\nserviceName: test-service\nprovides:\n  - file: api.raml\n    apiType: raml\n',
    );
    expect(() => loadConfig(testYamlPath)).toThrow(
      "provides[0]: unsupported apiType 'raml' — use openapi, asyncapi or proto (grpc means proto)",
    );
    writeConfig(
      'sanshainUrl: http://localhost:3000\nserviceName: test-service\nprovide:\n  retired: true\n  apiType: soap\n',
    );
    expect(() => loadConfig(testYamlPath)).toThrow("provide: unsupported apiType 'soap'");
    for (const apiType of ['openapi', 'asyncapi', 'proto', 'grpc']) {
      writeConfig(
        `sanshainUrl: http://localhost:3000\nserviceName: test-service\nprovides:\n  - file: spec\n    apiType: ${apiType}\n`,
      );
      expect(loadConfig(testYamlPath).provides?.[0]?.apiType).toBe(apiType);
    }
  });

  it('should reject a non-exact version pin', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
requires:
  - serviceName: user-service
    version: latest
    outputDirectory: gen
    endpoints:
      - method: GET
        path: /api
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "requires[0] (user-service): version 'latest' is not a version — pin MAJOR[.MINOR[.PATCH]], optionally v-prefixed (no ranges, no 'latest')",
    );
  });

  it('should reject a branch field in requires by name, with a migration hint', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
requires:
  - serviceName: user-service
    branch: main
    version: 1.2.0
    outputDirectory: gen
    endpoints:
      - method: GET
        path: /api
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "requires[0] (user-service): 'branch' is no longer supported — the branch model was removed in Sanshain 2.0; replace with an exact 'version' pin",
    );
  });

  it('should reject a timeout field in requires by name', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
requires:
  - serviceName: user-service
    version: 1.2.0
    timeout: 30
    outputDirectory: gen
    endpoints:
      - method: GET
        path: /api
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "requires[0] (user-service): 'timeout' is no longer supported — Sanshain 2.0 resolves immediately (no long-polling); remove it",
    );
  });

  it('should reject a top-level timeout by name', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
timeout: 60
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "'timeout' is no longer supported — Sanshain 2.0 resolves immediately (no long-polling); remove it",
    );
  });

  it('should reject a baseVersion field in provide by name, with a migration hint', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
provide:
  file: spec.yaml
  baseVersion: 5
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "provide: 'baseVersion' is no longer supported — Sanshain 2.0 removed optimistic concurrency; the version is read from the spec file (info.version); remove it",
    );
  });

  it('should reject a branch field in provides by name', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
provides:
  - file: spec.yaml
    branch: main
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "provides[0]: 'branch' is no longer supported — the branch model was removed in Sanshain 2.0; remove it",
    );
  });

  it('should reject releaseBranches by name, pointing at the ga switch', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
releaseBranches:
  - main
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "'releaseBranches' is no longer supported — stability is 'snapshot' by default; pass --ga or set SANSHAIN_GA=true for GA builds",
    );
  });

  it('should reject a stability field in provide, pointing at the ga switch', () => {
    writeConfig(`
sanshainUrl: http://localhost:3000
serviceName: test-service
provide:
  file: spec.yaml
  stability: ga
`);

    expect(() => loadConfig(testYamlPath)).toThrow(
      "provide: 'stability' does not belong in sanshain.yaml — the default is 'snapshot'; pass --ga or set SANSHAIN_GA=true for GA builds",
    );
  });
  it('should name what an entry that is no mapping lacks', () => {
    writeConfig('sanshainUrl: http://localhost:3000\nprovides:\n  - null\n');
    expect(() => loadConfig(testYamlPath)).toThrow(
      'At least one of file, openApiFile, asyncApiFile, or protoFile must be specified in provides[0]',
    );

    writeConfig('sanshainUrl: http://localhost:3000\nrequires:\n  - null\n');
    expect(() => loadConfig(testYamlPath)).toThrow('Missing serviceName in requires[0]');

    writeConfig(
      'sanshainUrl: http://localhost:3000\nrequires:\n  - serviceName: auth\n    version: 1.2.0\n' +
        '    outputDirectory: gen\n    endpoints:\n      - null\n',
    );
    expect(() => loadConfig(testYamlPath)).toThrow('Missing method in requires[0].endpoints[0]');
  });

  it('should name a mapping in the place of a name or a version without tripping over its fields', () => {
    writeConfig('sanshainUrl: http://localhost:3000\nrequires:\n  - serviceName: { toString: 1 }\n');
    expect(() => loadConfig(testYamlPath)).toThrow("requires[0] ([object Object]): missing 'version'");

    writeConfig('sanshainUrl: http://localhost:3000\nprovide:\n  apiType: { toString: 1, valueOf: 2 }\n');
    expect(() => loadConfig(testYamlPath)).toThrow("provide: unsupported apiType '[object Object]'");
  });
});

describe('outputFile in requires', () => {
  const testYamlPath = path.resolve(__dirname, 'test-output-file.yaml');
  const entry = (serviceName: string, extra = '', outputDirectory = 'gen', endpoints = 1) =>
    [
      `  - serviceName: ${serviceName}`,
      '    version: 1.0.0',
      `    outputDirectory: ${outputDirectory}`,
      ...(extra ? [extra] : []),
      '    endpoints:',
      ...Array.from({ length: endpoints }, (_, i) => `      - method: GET\n        path: /p${String(i)}`),
    ].join('\n');
  const head = 'sanshainUrl: http://localhost:3000\nserviceName: svc\nstrict: true\nrequires:\n';
  const load = (...entries: string[]) => {
    fs.writeFileSync(testYamlPath, `${head}${entries.join('\n')}\n`);
    return loadConfig(testYamlPath);
  };

  afterEach(() => {
    if (fs.existsSync(testYamlPath)) {
      fs.unlinkSync(testYamlPath);
    }
  });

  it('is a known field, read as written', () => {
    const config = load(entry('users', '    outputFile: users-api.yaml'));
    expect(config.requires?.[0]?.outputFile).toBe('users-api.yaml');
  });

  it('names the file of a single require and of a bundle; left out, the names stay', () => {
    const req = (fields: Partial<RequireConfig>): RequireConfig => ({
      serviceName: 'users',
      version: '1.0.0',
      outputDirectory: 'gen',
      endpoints: [{ method: 'GET', path: '/users' }],
      ...fields,
    });
    const two = [
      { method: 'GET', path: '/users' },
      { method: 'POST', path: '/users' },
    ];
    expect(requireFileName(req({}))).toBe('users.yaml');
    expect(requireFileName(req({ endpoints: two }))).toBe('users_bundle.yaml');
    expect(requireFileName(req({ apiType: 'grpc' }))).toBe('users.proto');
    expect(requireFileName(req({ apiType: 'proto', endpoints: two }))).toBe('users_bundle.proto');
    expect(requireFileName(req({ outputFile: 'users-api' }))).toBe('users-api');
    expect(requireFileName(req({ apiType: 'proto', endpoints: two, outputFile: 'users.txt' }))).toBe('users.txt');
  });

  it.each([
    ['a/b.yaml', 'a/b.yaml'],
    ["'a\\b.yaml'", 'a\\b.yaml'],
    ["'.'", '.'],
    ["'..'", '..'],
    ["''", ''],
    ["'  '", '  '],
    ['42', '42'],
    ['[a.yaml]', 'a.yaml'],
    ['{name: a.yaml}', '[object Object]'],
  ])('refuses outputFile %s before any call, naming the entry', (written, shown) => {
    expect(() => load(entry('users', `    outputFile: ${written}`))).toThrow(
      `requires[0] (users): outputFile '${shown}' is not a file name — ` +
        "name the file alone, such as api.yaml: not blank, no '/' or '\\', not '.' or '..'",
    );
  });

  it('with no value counts as left out: the name stays', () => {
    const config = load(entry('users', '    outputFile:'), entry('orders', '    outputFile: ~', 'gen', 2));
    expect(config.requires?.[0]?.outputFile).toBeUndefined();
    expect(config.requires?.map((req) => requireFileName(req))).toEqual(['users.yaml', 'orders_bundle.yaml']);
  });

  it('refuses two entries with the same outputFile in the same directory, naming both', () => {
    const file = path.resolve(__dirname, 'gen', 'api.yaml');
    const orders = entry('orders', '    outputFile: api.yaml');
    const billing = entry('billing', '    outputFile: api.yaml', './gen');
    expect(() => load(orders, billing)).toThrow(
      `requires[1] (billing): writes ${file}, which requires[0] (orders) writes too — ` +
        'give one of them another outputFile or outputDirectory',
    );
  });

  it('refuses an outputFile that is the name another entry writes without one', () => {
    const file = path.resolve(__dirname, 'gen', 'users_bundle.yaml');
    const users = entry('users', '', 'gen', 2);
    const orders = entry('orders', '    outputFile: users_bundle.yaml');
    expect(() => load(users, orders)).toThrow(
      `requires[1] (orders): writes ${file}, which requires[0] (users) writes too`,
    );
  });

  it('takes the same outputFile in other directories, and the same producer under other names', () => {
    const config = load(
      entry('orders', '    outputFile: api.yaml'),
      entry('billing', '    outputFile: api.yaml', 'gen/billing'),
      entry('orders', '    outputFile: orders-v2.yaml'),
      entry('orders', '', 'gen', 2),
    );
    expect(config.requires?.map((req) => requireFileName(req))).toEqual([
      'api.yaml',
      'api.yaml',
      'orders-v2.yaml',
      'orders_bundle.yaml',
    ]);
  });
});

describe('Stability resolution (ga switch)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SANSHAIN_GA;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('defaults to snapshot', () => {
    expect(resolveStability()).toBe('snapshot');
    expect(resolveStability(false)).toBe('snapshot');
  });

  it('returns ga when the --ga flag is set', () => {
    expect(resolveStability(true)).toBe('ga');
  });

  it('returns ga when SANSHAIN_GA=true', () => {
    process.env.SANSHAIN_GA = 'true';
    expect(resolveStability(false)).toBe('ga');
  });

  it('reads SANSHAIN_GA as trimmed, case-insensitive true or 1', () => {
    for (const on of ['1', 'TRUE', ' true ', 'True']) {
      process.env.SANSHAIN_GA = on;
      expect(resolveStability()).toBe('ga');
    }
    for (const off of ['false', 'yes', '0', '']) {
      process.env.SANSHAIN_GA = off;
      expect(resolveStability()).toBe('snapshot');
    }
  });

  it('the flag wins regardless of the environment', () => {
    process.env.SANSHAIN_GA = 'false';
    expect(resolveStability(true)).toBe('ga');
  });

  it('autoGa makes a build that declares a stream GA', () => {
    expect(resolveStability(undefined, true, true)).toBe('ga');
    expect(resolveStability(false, true, true)).toBe('ga');
  });

  it('autoGa without a declared stream stays a snapshot', () => {
    expect(resolveStability(undefined, true, false)).toBe('snapshot');
  });

  it('a declared stream without autoGa stays a snapshot', () => {
    expect(resolveStability(undefined, false, true)).toBe('snapshot');
  });

  it('an explicit SANSHAIN_GA=false beats autoGa, a blank one does not', () => {
    process.env.SANSHAIN_GA = 'false';
    expect(resolveStability(undefined, true, true)).toBe('snapshot');
    // Any non-blank value is set and read like every switch: off.
    process.env.SANSHAIN_GA = 'yes';
    expect(resolveStability(undefined, true, true)).toBe('snapshot');
    process.env.SANSHAIN_GA = '  ';
    expect(resolveStability(undefined, true, true)).toBe('ga');
  });

  it('SANSHAIN_GA=true makes GA without autoGa or a stream', () => {
    process.env.SANSHAIN_GA = 'true';
    expect(resolveStability(undefined, false, false)).toBe('ga');
  });
});

describe('streamDeclared (what autoGa looks at)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SANSHAIN_TRUNK;
    delete process.env.SANSHAIN_TAG;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('is false without trunk or a tag', () => {
    expect(streamDeclared()).toBe(false);
    expect(streamDeclared(false, '  ')).toBe(false);
  });

  it('is true for trunk or a tag, from the flag or the environment', () => {
    expect(streamDeclared(true)).toBe(true);
    expect(streamDeclared(false, 'release-1')).toBe(true);
    process.env.SANSHAIN_TRUNK = '1';
    expect(streamDeclared()).toBe(true);
    delete process.env.SANSHAIN_TRUNK;
    process.env.SANSHAIN_TAG = 'release-1';
    expect(streamDeclared()).toBe(true);
  });

  it('is true for both, although that sends neither', () => {
    expect(streamDeclared(true, 'release-1')).toBe(true);
    expect(resolveStream(true, 'release-1')).toEqual({});
  });
});

describe('SANSHAIN_* boolean switches', () => {
  const originalEnv = process.env;
  const testYamlPath = path.resolve(__dirname, 'test-switches-sanshain.yaml');

  beforeEach(() => {
    process.env = Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !key.startsWith('SANSHAIN_')));
    fs.writeFileSync(testYamlPath, 'sanshainUrl: http://localhost:3000\nserviceName: svc\n');
  });

  afterEach(() => {
    fs.unlinkSync(testYamlPath);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('envFlag: 1, TRUE and " true " are on; yes, false and unset are off', () => {
    expect(envFlag('SANSHAIN_X')).toBe(false);
    for (const on of ['1', 'TRUE', ' true ']) {
      process.env.SANSHAIN_X = on;
      expect(envFlag('SANSHAIN_X')).toBe(true);
    }
    for (const off of ['yes', 'false', '0', 'on']) {
      process.env.SANSHAIN_X = off;
      expect(envFlag('SANSHAIN_X')).toBe(false);
    }
  });

  it('SANSHAIN_TRUNK follows the same rule', () => {
    for (const on of ['1', 'TRUE', ' true ']) {
      process.env.SANSHAIN_TRUNK = on;
      expect(resolveStream()).toEqual({ trunk: true });
    }
    process.env.SANSHAIN_TRUNK = 'yes';
    expect(resolveStream()).toEqual({});
  });

  it.each<[string, 'strict' | 'bestEffort' | 'force' | 'compression']>([
    ['SANSHAIN_STRICT', 'strict'],
    ['SANSHAIN_BEST_EFFORT', 'bestEffort'],
    ['SANSHAIN_FORCE', 'force'],
    ['SANSHAIN_COMPRESSION', 'compression'],
  ])('%s follows the same rule in the loaded config', (name, field) => {
    for (const on of ['1', 'TRUE', ' true ']) {
      process.env[name] = on;
      expect(loadConfig(testYamlPath)[field]).toBe(true);
    }
    process.env[name] = 'yes';
    expect(loadConfig(testYamlPath)[field]).toBe(false);
  });
});

describe('unknown fields (the puzzled cat)', () => {
  const originalEnv = process.env;
  const testYamlPath = path.resolve(__dirname, 'test-unknown-sanshain.yaml');
  let stderr: jest.SpyInstance<void, unknown[]>;

  // Written out literally, not built from the source, so an escaping slip shows.
  const cat = (line: string) => String.raw`   /\_/\  ?` + '\n' + `  ( O_o )   ${line}` + '\n' + ' ---U-U---';

  beforeEach(() => {
    process.env = Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !key.startsWith('SANSHAIN_')));
    stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    stderr.mockRestore();
    if (fs.existsSync(testYamlPath)) fs.unlinkSync(testYamlPath);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const load = (yaml: string, bestEffort?: boolean) => {
    fs.writeFileSync(testYamlPath, yaml);
    return loadConfig(testYamlPath, bestEffort);
  };

  it('prints the cat once for a single unknown field and carries on', () => {
    const config = load('sanshainUrl: http://localhost:3000\nserviceName: svc\ncatalogInf: catalog-info.yaml\n');

    expect(config.serviceName).toBe('svc');
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toBe(cat("sanshain.yaml: unknown field 'catalogInf' - ignored"));
  });

  it('names several unknown fields in file order, with nested paths', () => {
    load(
      [
        'sanshainUrl: http://localhost:3000',
        'serviceName: svc',
        'catalogInf: catalog-info.yaml',
        'provide:',
        '  file: a.yaml',
        '  fiel: b.yaml',
        'provides:',
        '  - file: c.yaml',
        '  - file: d.yaml',
        '    verison: 1',
        'requires:',
        '  - serviceName: users',
        '    version: 1.0.0',
        '    outputDirectory: gen',
        '    outputDirectroy: gen2',
        '    endpoints:',
        '      - method: GET',
        '        path: /a',
        '      - method: GET',
        '        path: /b',
        '      - methd: GET',
        '        method: GET',
        '        path: /c',
        '',
      ].join('\n'),
    );

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toBe(
      cat(
        "sanshain.yaml: unknown fields 'catalogInf', 'provide.fiel', 'provides[1].verison', " +
          "'requires[0].outputDirectroy', 'requires[0].endpoints[2].methd' - ignored",
      ),
    );
  });

  it('strict fails with the cat saying rejected (strict)', () => {
    expect(() => load('sanshainUrl: http://localhost:3000\nserviceName: svc\nstrict: true\ncatalogInf: x\n')).toThrow(
      UnknownFieldsError,
    );
    expect(stderr.mock.calls[0]?.[0]).toBe(cat("sanshain.yaml: unknown field 'catalogInf' - rejected (strict)"));
  });

  it('SANSHAIN_STRICT makes it strict too', () => {
    process.env.SANSHAIN_STRICT = '1';
    expect(() => load('sanshainUrl: http://localhost:3000\nserviceName: svc\ncatalogInf: x\n')).toThrow(
      "sanshain.yaml: unknown field 'catalogInf' - rejected (strict)",
    );
  });

  const typoedVersion = [
    'sanshainUrl: http://localhost:3000',
    'serviceName: svc',
    'requires:',
    '  - serviceName: users',
    '    verison: 1.0.0',
    '    outputDirectory: gen',
    '    endpoints:',
    '      - method: GET',
    '        path: /users',
    '',
  ].join('\n');

  it('the cat shows before a validation error the typo causes', () => {
    expect(() => load(typoedVersion)).toThrow("requires[0] (users): missing 'version'");
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toBe(cat("sanshain.yaml: unknown field 'requires[0].verison' - ignored"));
  });

  it('under strict, unknown fields fail before any other validation', () => {
    expect(() => load(`strict: true\n${typoedVersion}`)).toThrow(
      "sanshain.yaml: unknown field 'requires[0].verison' - rejected (strict)",
    );
  });

  it('under best effort the strict of a file that does not validate does not count', () => {
    expect(() => load(`strict: true\n${typoedVersion}`, true)).toThrow("requires[0] (users): missing 'version'");
    expect(stderr.mock.calls[0]?.[0]).toBe(cat("sanshain.yaml: unknown field 'requires[0].verison' - ignored"));
  });

  it('under best effort SANSHAIN_STRICT still rejects the unknown fields', () => {
    process.env.SANSHAIN_STRICT = 'true';
    expect(() => load(typoedVersion, true)).toThrow(UnknownFieldsError);
    expect(stderr.mock.calls[0]?.[0]).toBe(
      cat("sanshain.yaml: unknown field 'requires[0].verison' - rejected (strict)"),
    );
  });

  it('under best effort strict still rejects the unknown fields of a file that validates', () => {
    expect(() =>
      load('sanshainUrl: http://localhost:3000\nserviceName: svc\nstrict: true\ncatalogInf: x\n', true),
    ).toThrow(UnknownFieldsError);
    expect(stderr.mock.calls[0]?.[0]).toBe(cat("sanshain.yaml: unknown field 'catalogInf' - rejected (strict)"));
  });

  it.each(['~\n', 'just text\n', '- sanshainUrl: http://localhost:3000\n'])(
    'a document that is no mapping (%j) is an error naming the file',
    (yaml) => {
      process.env.SANSHAIN_URL = 'http://localhost:3000';
      expect(() => load(yaml)).toThrow(`${testYamlPath} must be a mapping of settings, such as sanshainUrl: <url>`);
    },
  );

  it('the cat shows even when sanshainUrl is missing', () => {
    expect(() => load('serviceName: svc\nsanshainUrll: http://x\n')).toThrow('Missing required field: sanshainUrl');
    expect(stderr.mock.calls[0]?.[0]).toBe(cat("sanshain.yaml: unknown field 'sanshainUrll' - ignored"));
  });

  it('a legacy field in requires errors by name, before any cat', () => {
    expect(() => load(typoedVersion.replace('    verison: 1.0.0', '    verison: 1.0.0\n    branch: main'))).toThrow(
      "requires[0] (users): 'branch' is no longer supported",
    );
    expect(stderr).not.toHaveBeenCalled();
  });

  it('a legacy field still errors by name, before any cat', () => {
    expect(() =>
      load(
        'sanshainUrl: http://localhost:3000\nserviceName: svc\ncatalogInf: x\nprovide:\n  file: a.yaml\n  baseVersion: 5\n',
      ),
    ).toThrow("provide: 'baseVersion' is no longer supported");
    expect(stderr).not.toHaveBeenCalled();
  });

  it('fields known to other clients but unused here give no cat', () => {
    load(
      [
        'sanshainUrl: http://localhost:3000',
        'serviceName: svc',
        'insecure: true',
        'combine: true',
        'catalogInfo: catalog-info.yaml',
        'autoGa: true',
        'provides:',
        '  - file: a.yaml',
        '    combine: true',
        '',
      ].join('\n'),
    );
    expect(stderr).not.toHaveBeenCalled();
  });
});

describe('annotations in sanshain.yaml', () => {
  const testYamlPath = path.resolve(__dirname, 'test-annotations-sanshain.yaml');
  let stderr: jest.SpyInstance<void, unknown[]>;
  const load = (annotations: string, extra = '') => {
    fs.writeFileSync(
      testYamlPath,
      `sanshainUrl: http://localhost:3000\nserviceName: svc\n${extra}annotations:\n${annotations}`,
    );
    return loadConfig(testYamlPath);
  };

  beforeEach(() => {
    stderr = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    stderr.mockRestore();
    if (fs.existsSync(testYamlPath)) fs.unlinkSync(testYamlPath);
  });

  it('reads the entries as written, placeholders unfilled', () => {
    const config = load(
      '  - scope: version\n    name: requirements\n    value: "http://solar.system/id-{{AREA}}/requirements/{{ID}}"\n' +
        '  - scope: system\n    name: jenkins\n    value: "https://jenkins.corp/job/payments"\n',
    );
    expect(config.annotations).toEqual([
      { scope: 'version', name: 'requirements', value: 'http://solar.system/id-{{AREA}}/requirements/{{ID}}' },
      { scope: 'system', name: 'jenkins', value: 'https://jenkins.corp/job/payments' },
    ]);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('an empty list is fine', () => {
    expect(load('  []\n').annotations).toEqual([]);
  });

  it('a missing field names the entry', () => {
    expect(() => load('  - scope: system\n    name: jenkins\n')).toThrow("annotations[0] (jenkins): missing 'value'");
    expect(() => load('  - scope: system\n    value: x\n')).toThrow("annotations[0]: missing 'name'");
  });

  it('a value that is not a string is an error, not converted', () => {
    expect(() => load('  - scope: system\n    name: build\n    value: 42\n')).toThrow(
      "annotations[0] (build): 'value' must be a string",
    );
    expect(() => load('  - scope: system\n    name: true\n    value: x\n')).toThrow(
      "annotations[0]: 'name' must be a string",
    );
  });

  it('another scope names the entry', () => {
    expect(() =>
      load('  - scope: version\n    name: a\n    value: x\n  - scope: global\n    name: b\n    value: y\n'),
    ).toThrow("annotations[1] (b): scope 'global' is not supported — use version or system");
  });

  it('a list of something else, or no list, is an error', () => {
    expect(() => load('  - just text\n')).toThrow('annotations[0]: must be an entry with scope, name and value');
    expect(() => load('  scope: system\n')).toThrow('Field annotations must be an array');
  });

  it('an extra key in an entry is an unknown field, failing only under strict', () => {
    load('  - scope: system\n    name: a\n    value: x\n    colour: red\n');
    expect(stderr.mock.calls[0]?.[0]).toContain("unknown field 'annotations[0].colour' - ignored");
    expect(() => load('  - scope: system\n    name: a\n    value: x\n    colour: red\n', 'strict: true\n')).toThrow(
      UnknownFieldsError,
    );
  });
});

describe('Origin resolution (why this build provides)', () => {
  it('knows nothing without options, SANSHAIN_* or runner variables', () => {
    expect(resolveOrigin({}, {})).toEqual({});
  });

  it('prefers the option over SANSHAIN_* over the runner, trims and dedupes tickets', () => {
    const env = {
      SANSHAIN_BUILD_URL: 'https://ci/env',
      SANSHAIN_CHANGE_URL: 'https://git/env',
      SANSHAIN_TICKETS: 'ENV-1',
      SANSHAIN_NOTE: 'env',
      BUILD_URL: 'https://jenkins/7',
    };
    expect(
      resolveOrigin(
        { buildUrl: ' https://ci/opt ', changeUrl: 'https://git/opt', tickets: 'A-1, A-2 ,A-1,', note: ' opt ' },
        env,
      ),
    ).toEqual({ build_url: 'https://ci/opt', change_url: 'https://git/opt', tickets: ['A-1', 'A-2'], note: 'opt' });
    expect(resolveOrigin({}, env)).toEqual({
      build_url: 'https://ci/env',
      change_url: 'https://git/env',
      tickets: ['ENV-1'],
      note: 'env',
    });
  });

  it('reads the build and change URL from GitHub Actions, GitLab CI and Jenkins', () => {
    expect(
      resolveOrigin(
        {},
        {
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'acme/orders',
          GITHUB_RUN_ID: '123',
          GITHUB_REF: 'refs/pull/42/merge',
        },
      ),
    ).toEqual({
      build_url: 'https://github.com/acme/orders/actions/runs/123',
      change_url: 'https://github.com/acme/orders/pull/42',
    });
    expect(
      resolveOrigin(
        {},
        {
          CI_JOB_URL: 'https://gitlab/acme/orders/-/jobs/7',
          CI_MERGE_REQUEST_PROJECT_URL: 'https://gitlab/acme/orders',
          CI_MERGE_REQUEST_IID: '12',
        },
      ),
    ).toEqual({
      build_url: 'https://gitlab/acme/orders/-/jobs/7',
      change_url: 'https://gitlab/acme/orders/-/merge_requests/12',
    });
    expect(resolveOrigin({}, { BUILD_URL: 'https://jenkins/job/7/', CHANGE_URL: 'https://bitbucket/pr/5' })).toEqual({
      build_url: 'https://jenkins/job/7/',
      change_url: 'https://bitbucket/pr/5',
    });
    // A push build belongs to no change.
    expect(
      resolveOrigin(
        {},
        { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'a/b', GITHUB_REF: 'refs/heads/main' },
      ),
    ).toEqual({});
  });
});

describe('The git branch of the origin', () => {
  const none = () => undefined;

  it('prefers --branch over SANSHAIN_BRANCH over the runner over git HEAD, trimmed', () => {
    const env = { SANSHAIN_BRANCH: ' env ', GITHUB_REF_NAME: 'runner' };
    const head = () => 'head';
    expect(resolveOrigin({ branch: ' opt ' }, env, head).git_branch).toBe('opt');
    expect(resolveOrigin({ branch: ' ' }, env, head).git_branch).toBe('env');
    expect(resolveOrigin({}, { GITHUB_REF_NAME: 'runner' }, head).git_branch).toBe('runner');
    expect(resolveOrigin({}, {}, head).git_branch).toBe('head');
  });

  it('asks git HEAD only when nothing else names a branch', () => {
    const head = jest.fn(() => 'head');
    resolveOrigin({}, { CI_COMMIT_REF_NAME: 'main' }, head);
    expect(head).not.toHaveBeenCalled();
    expect(resolveOrigin({}, {}, () => ' ')).toEqual({});
  });

  it.each([
    [{ GITHUB_HEAD_REF: 'feature', GITHUB_REF_NAME: '42/merge' }, 'feature'],
    [{ GITHUB_HEAD_REF: '', GITHUB_REF_NAME: 'main' }, 'main'],
    [{ CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'feature', CI_COMMIT_REF_NAME: 'refs/merge' }, 'feature'],
    [{ CI_COMMIT_REF_NAME: 'main' }, 'main'],
    [{ CHANGE_BRANCH: 'feature', BRANCH_NAME: 'PR-7' }, 'feature'],
    [{ BRANCH_NAME: 'main' }, 'main'],
  ])('reads the source branch from the runner: %p', (env, branch) => {
    expect(resolveOrigin({}, env, none).git_branch).toBe(branch);
  });

  it.each([
    [{ GITHUB_BASE_REF: 'main' }, 'main'],
    [{ CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'develop' }, 'develop'],
    [{ CHANGE_TARGET: 'release' }, 'release'],
  ])('reads the target branch from the runner alone: %p', (env, target) => {
    expect(resolveOrigin({ branch: 'feature' }, env, none)).toEqual({
      git_branch: 'feature',
      git_target_branch: target,
    });
  });

  it('has no target branch outside a pull or merge request, and reads no git by default', () => {
    expect(resolveOrigin({}, { GITHUB_REF_NAME: 'main' })).toEqual({ git_branch: 'main' });
    expect(resolveOrigin({}, {})).toEqual({});
  });
});

describe('gitHead (the branch from the repository HEAD file)', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sanshain-git-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }

  it('reads the branch of HEAD, walking up from a sub directory', () => {
    write('.git/HEAD', 'ref: refs/heads/feature/x\n');
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    expect(gitHead(root)).toBe('feature/x');
    expect(gitHead(path.join(root, 'a', 'b'))).toBe('feature/x');
  });

  it('follows the gitdir line of a .git file, relative or absolute', () => {
    write('main/.git/worktrees/wt/HEAD', 'ref: refs/heads/linked\r\n');
    write('wt/.git', 'gitdir: ../main/.git/worktrees/wt\n');
    expect(gitHead(path.join(root, 'wt'))).toBe('linked');
    write('sub/.git', `gitdir: ${path.join(root, 'main', '.git', 'worktrees', 'wt')}\n`);
    expect(gitHead(path.join(root, 'sub'))).toBe('linked');
  });

  it('gives no branch for a detached HEAD, an empty name, a broken .git file or an unreadable HEAD', () => {
    write('detached/.git/HEAD', '0123456789abcdef0123456789abcdef01234567\n');
    expect(gitHead(path.join(root, 'detached'))).toBeUndefined();
    write('empty/.git/HEAD', 'ref: refs/heads/ \n');
    expect(gitHead(path.join(root, 'empty'))).toBeUndefined();
    write('broken/.git', 'not a gitdir line\n');
    expect(gitHead(path.join(root, 'broken'))).toBeUndefined();
    write('missing/.git', 'gitdir: nowhere\n');
    expect(gitHead(path.join(root, 'missing'))).toBeUndefined();
    fs.mkdirSync(path.join(root, 'nohead', '.git'), { recursive: true });
    expect(gitHead(path.join(root, 'nohead'))).toBeUndefined();
  });

  it('gives no branch outside a repository', () => {
    // The file system root holds no repository in any build of this client.
    expect(gitHead(path.parse(root).root)).toBeUndefined();
  });
});

describe('requiresHash (the require-set hash)', () => {
  const req = (fields: Partial<RequireConfig>): RequireConfig => ({
    serviceName: 'orders',
    version: '2.5.0',
    outputDirectory: 'out',
    endpoints: [{ method: 'GET', path: '/orders' }],
    ...fields,
  });

  it('gives the test vector of the service', () => {
    const requires = [
      req({}),
      req({ serviceName: 'billing', version: '1.0.0', endpoints: [{ method: 'POST', path: '/invoices' }] }),
    ];
    expect(requiresHash(requires)).toBe('9ec074b7c58fcb5bf4dae1e12d285a617adf3310785b31d33ac4e0820afa35ca');
    expect(requiresHash(requires)).toBe(
      createHash('sha256')
        .update('billing\topenapi\t1.0.0\tPOST\t/invoices\norders\topenapi\t2.5.0\tGET\t/orders\n')
        .digest('hex'),
    );
  });

  it('does not depend on order, repeats, outputDirectory, outputFile, format or the case of an openapi method', () => {
    const base = requiresHash([req({}), req({ serviceName: 'billing' })]);
    expect(
      requiresHash([
        req({ serviceName: 'billing', outputDirectory: 'elsewhere', outputFile: 'b.yaml', apiType: 'openapi' }),
        req({ endpoints: [{ method: 'get', path: '/orders' }] }),
        req({}),
      ]),
    ).toBe(base);
  });

  it('writes grpc as proto, keeps a non-openapi method and the version as written', () => {
    const proto = req({ apiType: 'proto', endpoints: [{ method: 'Get', path: 'orders.Orders' }] });
    expect(requiresHash([req({ apiType: 'grpc', endpoints: [{ method: 'Get', path: 'orders.Orders' }] })])).toBe(
      requiresHash([proto]),
    );
    expect(requiresHash([proto])).not.toBe(
      requiresHash([req({ apiType: 'proto', endpoints: [{ method: 'GET', path: 'orders.Orders' }] })]),
    );
    expect(requiresHash([req({ version: 'v2' })])).not.toBe(requiresHash([req({ version: '2.0.0' })]));
    expect(requiresHash([req({ apiType: 'asyncapi', format: 'openapi' })])).toBe(
      requiresHash([req({ apiType: 'asyncapi' })]),
    );
  });

  it('sorts by UTF-8 bytes, not by UTF-16 code units', () => {
    // U+FB00 sorts after U+1F600 in UTF-16 (0xFB00 > 0xD83D) but before it in UTF-8 (EF < F0).
    const ligature = 'svc\topenapi\t1\tGET\t/\uFB00\n';
    const emoji = 'svc\topenapi\t1\tGET\t/\u{1F600}\n';
    const endpoints = [
      { method: 'GET', path: '/\u{1F600}' },
      { method: 'GET', path: '/\uFB00' },
    ];
    expect(requiresHash([req({ serviceName: 'svc', version: '1', endpoints })])).toBe(
      createHash('sha256')
        .update(Buffer.from(ligature + emoji, 'utf8'))
        .digest('hex'),
    );
  });

  it('hashes the requires as written in sanshain.yaml: an unquoted version 1.10 is not 1.1', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanshain-hash-'));
    const hashOf = (version: string, method = 'GET') => {
      const file = path.join(dir, 'sanshain.yaml');
      fs.writeFileSync(
        file,
        'sanshainUrl: http://localhost:3000\nserviceName: client\nrequires:\n' +
          `  - serviceName: 42\n    version: ${version}\n    outputDirectory: out\n` +
          `    endpoints:\n      - method: ${method}\n        path: 7\n`,
      );
      const config = loadConfig(file);
      return { hash: requiresHash(config.requires), req: config.requires?.[0] };
    };
    try {
      const unquoted = hashOf('1.10');
      expect(unquoted.req?.version).toBe('1.10');
      expect(unquoted.req?.serviceName).toBe('42');
      expect(unquoted.req?.endpoints[0]?.path).toBe('7');
      expect(unquoted.hash).toBe(hashOf('"1.10"').hash);
      expect(unquoted.hash).not.toBe(hashOf('1.1').hash);
      expect(unquoted.hash).toBe(createHash('sha256').update('42\topenapi\t1.10\tGET\t7\n').digest('hex'));
      expect(hashOf('2.0', 'true').req?.endpoints[0]?.method).toBe('true');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives no hash for a section without endpoints', () => {
    expect(requiresHash()).toBeUndefined();
    expect(requiresHash([])).toBeUndefined();
    expect(requiresHash([req({ endpoints: [] })])).toBeUndefined();
  });
});
