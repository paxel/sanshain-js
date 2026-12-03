import { applyYamlMoves, upgradeNotice, yamlMoves } from '../src/upgrade';
import type { PlannedReplacement } from '../src/api';

const PINS =
  '# the pins\nserviceName: shop\nrequires:\n  - serviceName: orders   # the order API\n    version: "1.0.0"\n    outputDirectory: gen\n    endpoints:\n      - method: GET\n        path: /v1/orders\n      - { method: GET, path: "/v1/orders/{id}" }\n  - serviceName: billing\n    version: 2.0.0\n    outputDirectory: gen\n    endpoints: [{ method: POST, path: /invoices }]\n';

const replacement = (method: string, path: string, toMethod: string, toPath: string): PlannedReplacement => ({
  method,
  path,
  replaced_by: { method: toMethod, path: toPath },
});

describe('the upgrade of sanshain.yaml', () => {
  it('changes only the values, keeping comments and quotes', () => {
    const moved = applyYamlMoves(PINS, [
      { index: 0, version: '1.4.0', endpoints: [replacement('GET', '/v1/orders/{id}', 'POST', '/v2/orders/lookup')] },
    ]);
    expect(moved).toBe(
      PINS.replace('version: "1.0.0"', 'version: "1.4.0"').replace(
        '{ method: GET, path: "/v1/orders/{id}" }',
        '{ method: POST, path: "/v2/orders/lookup" }',
      ),
    );
    const block = applyYamlMoves(PINS, [
      { index: 0, version: '1.4.0', endpoints: [replacement('GET', '/v1/orders', 'POST', '/v2/orders')] },
    ]);
    expect(block).toContain('      - method: POST\n        path: /v2/orders\n');
    expect(applyYamlMoves(PINS, [{ index: 1, version: '2.1.0', endpoints: [] }])).toContain('    version: 2.1.0\n');
  });

  it('keeps CRLF and refuses what the file lacks', () => {
    const crlf = 'requires:\r\n  - serviceName: a\r\n    version: 1.0.0\r\n';
    expect(applyYamlMoves(crlf, [{ index: 0, version: '1.1.0', endpoints: [] }])).toBe(
      'requires:\r\n  - serviceName: a\r\n    version: 1.1.0\r\n',
    );
    expect(() => applyYamlMoves(crlf, [{ index: 2, version: '1.1.0', endpoints: [] }])).toThrow(/require 3/);
    expect(() =>
      applyYamlMoves(crlf, [{ index: 0, version: '1.1.0', endpoints: [replacement('GET', '/nope', 'GET', '/new')] }]),
    ).toThrow(/GET \/nope is not in require/);
  });

  it('leaves keys after requires alone and refuses a method far from its path', () => {
    const text = 'requires:\n  - serviceName: a\n    version: 1.0.0\n    endpoints:\n      - path: /x\nstrict: true\n';
    expect(applyYamlMoves(text, [{ index: 0, version: '1.1.0', endpoints: [] }])).toBe(
      text.replace('version: 1.0.0', 'version: 1.1.0'),
    );
    expect(() =>
      applyYamlMoves(text, [{ index: 0, version: '1.1.0', endpoints: [replacement('GET', '/x', 'POST', '/y')] }]),
    ).toThrow(/GET \/x is not in require/);
  });

  it('picks the endpoint by method and path and skips comments', () => {
    const text =
      'requires:\n  - serviceName: a\n    # version: 0.0.1\n    version: 1.0.0\n    endpoints:\n      - method: GET\n        path: /orders\n      - method: POST\n        # path: /orders\n        path: /orders\n      - { method: GET, path: /x }\n      - { path: /x, method: PUT }\n';
    const moved = applyYamlMoves(text, [
      {
        index: 0,
        version: '1.1.0',
        endpoints: [replacement('POST', '/orders', 'PUT', '/v2/orders'), replacement('PUT', '/x', 'PATCH', '/y')],
      },
    ]);
    expect(moved).toBe(
      text
        .replace('    version: 1.0.0', '    version: 1.1.0')
        .replace(
          '      - method: POST\n        # path: /orders\n        path: /orders\n',
          '      - method: PUT\n        # path: /orders\n        path: /v2/orders\n',
        )
        .replace('{ path: /x, method: PUT }', '{ path: /y, method: PATCH }'),
    );
    expect(() =>
      applyYamlMoves(text, [
        { index: 0, version: '1.1.0', endpoints: [replacement('DELETE', '/orders', 'GET', '/z')] },
      ]),
    ).toThrow(/DELETE \/orders is not in require/);
    for (const open of ['    endpoints: [{ path: /x }]\n', '    endpoints: [{ path: /x\n']) {
      const flow = 'requires:\n  - serviceName: a\n    version: 1.0.0\n' + open;
      expect(() =>
        applyYamlMoves(flow, [{ index: 0, version: '1.1.0', endpoints: [replacement('GET', '/x', 'GET', '/y')] }]),
      ).toThrow(/is not in require/);
    }
  });

  it('skips the pins that stay and words the notice', () => {
    expect(
      yamlMoves([
        { producername: 'a', version: '1.0.0', found: true, upgrade: null, replaced: [] },
        { producername: 'b', version: '1.0.0', found: true, upgrade: '1.2.0', replaced: [] },
      ]),
    ).toEqual([{ index: 1, version: '1.2.0', endpoints: [] }]);
    expect(upgradeNotice({ producer: 'b', version: '1.0.0', upgrade: '1.2.0' })).toBe(
      "Sanshain: b 1.0.0 -> 1.2.0 breaks none of your endpoints. Run 'npx sanshain upgrade' to move sanshain.yaml.",
    );
  });
});
