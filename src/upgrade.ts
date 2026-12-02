/**
 * The upgrade command (sanjs-1012): moves the pinned versions of sanshain.yaml
 * by editing its text, so comments, order and formatting stay. It never
 * commits; the change is a diff to review.
 */
import type { PlannedReplacement, PlannedUpgrade, UpgradeProposal } from './api';

/** Printed once before the upgrade notices of a run and before what `upgrade` moves. */
export const ALERT_CAT = ' /\\_/\\   !\n( o.o )  !  upgrade available\n > ^ <   !';

/** The line the require command prints for a proposal. */
export function upgradeNotice(proposal: UpgradeProposal): string {
  return `Sanshain: ${proposal.producer} ${proposal.version} -> ${proposal.upgrade} breaks none of your endpoints. Run 'npx sanshain upgrade' to move sanshain.yaml.`;
}

/** A require that moves: its index in `requires`, the new version and the endpoints that move. */
export interface YamlMove {
  index: number;
  version: string;
  endpoints: PlannedReplacement[];
}

/** The moves of an upgrade plan, by the index of each require. */
export function yamlMoves(plan: PlannedUpgrade[]): YamlMove[] {
  const moves: YamlMove[] = [];
  plan.forEach((planned, index) => {
    if (planned.upgrade) moves.push({ index, version: planned.upgrade, endpoints: planned.replaced });
  });
  return moves;
}

const TOP_LEVEL_KEY = /^[A-Za-z_][\w-]*\s*:/;
const VALUE_END = /["' ,}#\t]/;

/** The [first, last) line ranges of the items of the top-level `requires`. */
function requireItems(lines: string[]): [number, number][] {
  const header = lines.findIndex((line) => TOP_LEVEL_KEY.test(line) && line.startsWith('requires'));
  const items: [number, number][] = [];
  if (header < 0) return items;
  let itemIndent = -1;
  let current = -1;
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trimStart();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (TOP_LEVEL_KEY.test(line)) {
      end = i;
      break;
    }
    if (trimmed.startsWith('-')) {
      const indent = line.length - trimmed.length;
      if (itemIndent < 0) itemIndent = indent;
      if (indent === itemIndent) {
        if (current >= 0) items.push([current, i]);
        current = i;
      }
    }
  }
  if (current >= 0) items.push([current, end]);
  return items;
}

/** Where the value of `key:` starts and ends on a line; with `old`, only that literal value. */
function valueSpan(line: string, key: string, old?: string): [number, number] | null {
  let from = 0;
  for (;;) {
    const at = line.indexOf(key, from);
    if (at < 0) return null;
    from = at + key.length;
    if (at > 0 && /\w/.test(line.charAt(at - 1))) continue;
    const rest = line.slice(from).trimStart();
    if (!rest.startsWith(':')) continue;
    let value = rest.slice(1).trimStart();
    if (value.startsWith('"') || value.startsWith("'")) value = value.slice(1);
    const start = line.length - value.length;
    let length: number;
    if (old !== undefined) {
      if (!value.startsWith(old)) continue;
      const next = value.charAt(old.length);
      if (next !== '' && !VALUE_END.test(next)) continue;
      length = old.length;
    } else {
      const stop = value.search(VALUE_END);
      length = stop < 0 ? value.length : stop;
    }
    if (length === 0) continue;
    return [start, start + length];
  }
}

function replaceValue(lines: string[], range: [number, number], key: string, value: string, old?: string): number {
  for (let i = range[0]; i < range[1]; i++) {
    const line = lines[i] ?? '';
    const span = valueSpan(line, key, old);
    if (span) {
      lines[i] = line.slice(0, span[0]) + value + line.slice(span[1]);
      return i;
    }
  }
  throw new Error(`${key}${old ? ` ${old}` : ''} is not in require ${(lines[range[0]] ?? '').trim()}`);
}

function replaceMethodNear(lines: string[], range: [number, number], at: number, method: string, value: string): void {
  for (const i of [at, at - 1, at + 1, at - 2, at + 2]) {
    if (i < range[0] || i >= range[1]) continue;
    const line = lines[i] ?? '';
    const span = valueSpan(line, 'method');
    if (span && line.slice(span[0], span[1]).toUpperCase() === method.toUpperCase()) {
      lines[i] = line.slice(0, span[0]) + value + line.slice(span[1]);
      return;
    }
  }
  throw new Error(`method ${method} next to path is not in require ${(lines[range[0]] ?? '').trim()}`);
}

/** sanshain.yaml's text with the moves applied: only the values change. */
export function applyYamlMoves(text: string, moves: YamlMove[]): string {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  const items = requireItems(lines);
  for (const move of moves) {
    const range = items[move.index];
    if (!range) throw new Error(`require ${String(move.index + 1)} is not in sanshain.yaml`);
    replaceValue(lines, range, 'version', move.version);
    for (const endpoint of move.endpoints) {
      const at = replaceValue(lines, range, 'path', endpoint.replaced_by.path, endpoint.path);
      if (endpoint.method.toUpperCase() !== endpoint.replaced_by.method.toUpperCase()) {
        replaceMethodNear(lines, range, at, endpoint.method, endpoint.replaced_by.method);
      }
    }
  }
  return lines.join(newline);
}
