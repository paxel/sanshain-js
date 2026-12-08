import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { load, CORE_SCHEMA, FAILSAFE_SCHEMA, mergeTag } from 'js-yaml';
import { Annotation, Stability, Stream, Origin } from './api';

export interface EndpointConfig {
  method: string;
  path: string;
}

export interface RequireConfig {
  serviceName: string;
  apiType?: string;
  /** Only 'openapi', only with apiType asyncapi: the channel rendered as OpenAPI. */
  format?: 'openapi';
  version: string;
  outputDirectory: string;
  /**
   * The name of the file the require writes inside outputDirectory, used as
   * written; left out, the name follows the number of endpoints (see requireFileName).
   */
  outputFile?: string;
  endpoints: EndpointConfig[];
}

export interface ProvideConfig {
  file?: string;
  apiType?: string;
  /**
   * The project no longer provides this family. Deleting the entry says
   * nothing — Sanshain cannot tell a dropped protocol from a pipeline that
   * merely stopped running — so keeping it and marking it retired is the
   * explicit act. The provide command turns this into a retire call.
   */
  retired?: boolean;
  // Backward compatibility
  openApiFile?: string;
  asyncApiFile?: string;
  protoFile?: string;
  serviceName?: string; // removed from top level in doc, but keeping for compatibility
}

export interface SanshainConfig {
  sanshainUrl: string;
  serviceName: string;
  clientName?: string; // alias
  compression?: boolean;
  bestEffort?: boolean;
  force?: boolean;
  strict?: boolean;
  /**
   * A provide is GA whenever the build declares a stream (trunk or a tag),
   * unless the --ga flag or SANSHAIN_GA says otherwise.
   */
  autoGa?: boolean;
  /** Annotations as written, `{{NAME}}` placeholders unfilled (see fillAnnotations). */
  annotations?: Annotation[];
  /** Path to the Backstage catalog-info.yaml the catalog command pushes. */
  catalogInfo?: string;
  provide?: ProvideConfig;
  provides?: ProvideConfig[];
  requires?: RequireConfig[];
}

/**
 * Read a SANSHAIN_* boolean switch: trimmed, case-insensitive `true` or `1`
 * means on; anything else — including unset — means off.
 */
export function envFlag(name: string): boolean {
  const value = (process.env[name] ?? '').trim().toLowerCase();
  return value === 'true' || value === '1';
}

/**
 * Decide the stability of a Provide. The first of these that is set decides:
 *  1. the --ga flag (it can only say true; false or absent is unset);
 *  2. SANSHAIN_GA when not blank, read like every switch, so an explicit
 *     `false` counts;
 *  3. `autoGa: true` in sanshain.yaml on a build that declares a stream
 *     (trunk, a tag, or both — see streamDeclared);
 *  4. otherwise 'snapshot'.
 * There is no git or branch detection: CI declares trunk and tag on its
 * protected pipelines, so only those builds become GA through autoGa.
 */
export function resolveStability(gaFlag?: boolean, autoGa = false, streamIsDeclared = false): Stability {
  if (gaFlag) {
    return 'ga';
  }
  if ((process.env.SANSHAIN_GA ?? '').trim() !== '') {
    return envFlag('SANSHAIN_GA') ? 'ga' : 'snapshot';
  }
  return autoGa && streamIsDeclared ? 'ga' : 'snapshot';
}

/** The first value that is not blank, trimmed; undefined when there is none. */
function firstOf(...values: (string | undefined)[]): string | undefined {
  for (const v of values) {
    const t = (v ?? '').trim();
    if (t) return t;
  }
  return undefined;
}

/** Where this build ran, from the runner's own variables (GitHub Actions, GitLab CI, Jenkins). */
function runnerBuildUrl(env: NodeJS.ProcessEnv): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run } = env;
  if (server?.trim() && repo?.trim() && run?.trim()) {
    return `${server.trim()}/${repo.trim()}/actions/runs/${run.trim()}`;
  }
  return firstOf(env.CI_JOB_URL, env.BUILD_URL);
}

/** The pull or merge request this build belongs to, from the runner's own variables. */
function runnerChangeUrl(env: NodeJS.ProcessEnv): string | undefined {
  const server = env.GITHUB_SERVER_URL?.trim();
  const repo = env.GITHUB_REPOSITORY?.trim();
  const ref = env.GITHUB_REF?.trim() ?? '';
  if (server && repo && ref.startsWith('refs/pull/')) {
    const number = ref.split('/')[2];
    if (number) return `${server}/${repo}/pull/${number}`;
  }
  const project = env.CI_MERGE_REQUEST_PROJECT_URL?.trim();
  const iid = env.CI_MERGE_REQUEST_IID?.trim();
  if (project && iid) return `${project}/-/merge_requests/${iid}`;
  return firstOf(env.CHANGE_URL);
}

/**
 * The source branch the runner names: on GitHub Actions GITHUB_HEAD_REF for a
 * pull request, else GITHUB_REF_NAME; on GitLab CI the merge request's
 * CI_MERGE_REQUEST_SOURCE_BRANCH_NAME, else CI_COMMIT_REF_NAME; on Jenkins
 * CHANGE_BRANCH, else BRANCH_NAME.
 */
function runnerBranch(env: NodeJS.ProcessEnv): string | undefined {
  return firstOf(
    env.GITHUB_HEAD_REF,
    env.GITHUB_REF_NAME,
    env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME,
    env.CI_COMMIT_REF_NAME,
    env.CHANGE_BRANCH,
    env.BRANCH_NAME,
  );
}

/** The branch a pull or merge request targets, from the runner's own variables. */
function runnerTargetBranch(env: NodeJS.ProcessEnv): string | undefined {
  return firstOf(env.GITHUB_BASE_REF, env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME, env.CHANGE_TARGET);
}

/** The first line of a file, trimmed. */
function firstLine(file: string): string {
  return (fs.readFileSync(file, 'utf8').split('\n', 1)[0] ?? '').trim();
}

/** The branch HEAD of a git directory names; undefined for a detached HEAD. */
function branchIn(gitDir: string): string | undefined {
  const head = firstLine(path.join(gitDir, 'HEAD'));
  return head.startsWith('ref: refs/heads/') ? firstOf(head.slice('ref: refs/heads/'.length)) : undefined;
}

/**
 * The branch git has checked out in a directory, read from HEAD in the
 * repository's git directory: the last resort for the source branch of a
 * provide. The directory or the closest parent that holds `.git` is the work
 * tree; a `.git` file (a linked work tree, a submodule) names the git
 * directory in its `gitdir:` line. No git program runs. A detached HEAD, a
 * directory outside a repository or an unreadable file give undefined,
 * without a warning.
 */
export function gitHead(directory: string): string | undefined {
  try {
    let dir = path.resolve(directory);
    for (;;) {
      const dotGit = path.join(dir, '.git');
      const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
      if (stat?.isDirectory()) return branchIn(dotGit);
      if (stat?.isFile()) {
        const line = firstLine(dotGit);
        return line.startsWith('gitdir:')
          ? branchIn(path.resolve(dir, line.slice('gitdir:'.length).trim()))
          : undefined;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  } catch {
    return undefined;
  }
}

/**
 * Resolve the origin of this build: an explicit option first, then
 * SANSHAIN_BUILD_URL / SANSHAIN_CHANGE_URL / SANSHAIN_TICKETS / SANSHAIN_NOTE /
 * SANSHAIN_BRANCH, and for the build and change URL and the branch the
 * runner's own variables. Tickets and the note are human intent and never come
 * from the runner. Git is read only for the source branch, and only as the
 * last resort: `gitHead` is asked when nothing else names one (the command
 * passes the HEAD file of the project's repository; by default it is not
 * read). The target branch comes from the runner alone. Only the fields that
 * are known are present.
 */
export function resolveOrigin(
  options: { buildUrl?: string; changeUrl?: string; tickets?: string; note?: string; branch?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
  gitHeadBranch: () => string | undefined = () => undefined,
): Origin {
  const origin: Origin = {};
  const buildUrl = firstOf(options.buildUrl, env.SANSHAIN_BUILD_URL, runnerBuildUrl(env));
  const changeUrl = firstOf(options.changeUrl, env.SANSHAIN_CHANGE_URL, runnerChangeUrl(env));
  const note = firstOf(options.note, env.SANSHAIN_NOTE);
  const branch = firstOf(options.branch, env.SANSHAIN_BRANCH, runnerBranch(env)) ?? firstOf(gitHeadBranch());
  const targetBranch = runnerTargetBranch(env);
  const tickets: string[] = [];
  for (const raw of (firstOf(options.tickets, env.SANSHAIN_TICKETS) ?? '').split(',')) {
    const id = raw.trim();
    if (id && !tickets.includes(id)) tickets.push(id);
  }
  if (buildUrl) origin.build_url = buildUrl;
  if (changeUrl) origin.change_url = changeUrl;
  if (tickets.length) origin.tickets = tickets;
  if (note) origin.note = note;
  if (branch) origin.git_branch = branch;
  if (targetBranch) origin.git_target_branch = targetBranch;
  return origin;
}

/** A require's apiType as the require-set hash writes it: lower case, `grpc` as `proto`, `openapi` when unset. */
function canonicalApiType(apiType?: string): string {
  const type = (apiType ?? 'openapi').toLowerCase();
  return type === 'grpc' ? 'proto' : type;
}

/**
 * The hash of a `requires` section, which Sanshain Service 2.18.0 numbers the
 * Consumer's require-set versions by. One line per endpoint: serviceName,
 * apiType, version, method (upper case for openapi, as written otherwise) and
 * path, joined by a tab and ended by a newline; outputDirectory and format are
 * left out. The lines are sorted by their UTF-8 bytes, a repeated line counts
 * once, and the hash is the SHA-256 of them as 64 lower-case hex digits.
 * Undefined for a section without endpoints.
 */
export function requiresHash(requires: RequireConfig[] = []): string | undefined {
  const lines = new Map<string, Buffer>();
  for (const req of requires) {
    const apiType = canonicalApiType(req.apiType);
    for (const endpoint of req.endpoints) {
      const method = apiType === 'openapi' ? endpoint.method.toUpperCase() : endpoint.method;
      const line = `${req.serviceName}\t${apiType}\t${req.version}\t${method}\t${endpoint.path}\n`;
      lines.set(line, Buffer.from(line, 'utf8'));
    }
  }
  if (lines.size === 0) return undefined;
  const sha256 = createHash('sha256');
  for (const bytes of [...lines.values()].sort((a, b) => Buffer.compare(a, b))) sha256.update(bytes);
  return sha256.digest('hex');
}

/** The environment variables that fill annotation placeholders: SANSHAIN_SET_ID fills {{ID}} when no --set ID=… does. */
export const SET_ENV_PREFIX = 'SANSHAIN_SET_';

// {{NAME}} with NAME of ASCII letters, digits and _ only; anything else
// between double braces ({{ A }}, {{a-b}}, {{}}) is literal text.
const PLACEHOLDER = /\{\{([A-Za-z0-9_]+)\}\}/g;

/** One `--set NAME=value`, split at the first `=` so the value may hold more. */
export function parseSet(arg: string): [string, string] {
  const at = arg.indexOf('=');
  if (at <= 0) {
    throw new Error(`expected NAME=value, got '${arg}'`);
  }
  return [arg.slice(0, at), arg.slice(at + 1)];
}

/**
 * Fill the `{{NAME}}` placeholders of the annotations in sanshain.yaml: the
 * --set value for NAME first, else the environment variable SANSHAIN_SET_NAME
 * (exact case). A placeholder counts as filled only with a non-empty value; an
 * empty --set does not fall through to the environment. An entry with an
 * unfilled placeholder is left out, with a warning naming it and its first
 * unfilled placeholder; the others are kept, in order.
 */
export function fillAnnotations(
  declared: Annotation[] | undefined,
  sets: ReadonlyMap<string, string> = new Map(),
  env: NodeJS.ProcessEnv = process.env,
): { annotations: Annotation[]; warnings: string[] } {
  const annotations: Annotation[] = [];
  const warnings: string[] = [];
  for (const entry of declared ?? []) {
    let missing: string | undefined;
    const value = entry.value.replace(PLACEHOLDER, (_match, name: string) => {
      const flag = sets.get(name);
      const found = flag ?? env[SET_ENV_PREFIX + name] ?? '';
      if (found === '' && missing === undefined) missing = name;
      return found;
    });
    if (missing !== undefined) {
      warnings.push(
        `annotation '${entry.name}' left out: {{${missing}}} is not set (--set ${missing}=… or ${SET_ENV_PREFIX}${missing})`,
      );
      continue;
    }
    // Exactly the three fields: an extra key in sanshain.yaml is only reported as unknown.
    annotations.push({ scope: entry.scope, name: entry.name, value });
  }
  return { annotations, warnings };
}

/** What a build declaring both trunk and a tag is told; it sends neither. */
export const TRUNK_AND_TAG_WARNING = 'trunk and tag are mutually exclusive - this build is recorded in neither';

/**
 * Resolve which dependency graph this build's calls belong to, preferring the
 * explicit flags over SANSHAIN_TRUNK / SANSHAIN_TAG. Declaring both is no
 * error: the graph is informational and never fails a build, so the build is
 * recorded in neither and the warning says so (strict mode makes it fatal).
 */
export function resolveStreamWithWarning(trunkFlag?: boolean, tagFlag?: string): { stream: Stream; warning?: string } {
  const { trunk, tag } = declaredStream(trunkFlag, tagFlag);
  if (trunk && tag) {
    return { stream: {}, warning: TRUNK_AND_TAG_WARNING };
  }
  return { stream: trunk ? { trunk: true } : tag ? { tag } : {} };
}

/** Trunk and the tag as this build declares them, the flags before SANSHAIN_TRUNK / SANSHAIN_TAG. */
function declaredStream(trunkFlag?: boolean, tagFlag?: string): { trunk: boolean; tag?: string } {
  const trunk = Boolean(trunkFlag) || envFlag('SANSHAIN_TRUNK');
  // An empty flag counts as none, and so does a blank tag.
  const tag = (tagFlag === undefined || tagFlag === '' ? (process.env.SANSHAIN_TAG ?? '') : tagFlag).trim();
  return tag === '' ? { trunk } : { trunk, tag };
}

/**
 * Whether the build declares a stream: trunk, a tag, or both — which sends
 * neither (with the warning) but still declared one. This is what makes a
 * provide GA under `autoGa: true`.
 */
export function streamDeclared(trunkFlag?: boolean, tagFlag?: string): boolean {
  const { trunk, tag } = declaredStream(trunkFlag, tagFlag);
  return trunk || tag !== undefined;
}

/** The stream alone, as resolveStreamWithWarning resolves it: both trunk and a tag give neither. */
export function resolveStream(trunkFlag?: boolean, tagFlag?: string): Stream {
  return resolveStreamWithWarning(trunkFlag, tagFlag).stream;
}

/**
 * The directory every relative path in sanshain.yaml resolves against: the one
 * holding the config file, never the working directory — so a build pointed at
 * another config via --config finds the same files as one started next to it.
 */
export function configBaseDir(configPath = 'sanshain.yaml'): string {
  return path.dirname(path.resolve(process.cwd(), configPath));
}

/**
 * Load and validate sanshain.yaml. `bestEffort` is best effort from outside
 * the file (--best-effort or SANSHAIN_BEST_EFFORT): under it a file that does
 * not validate is broken and its own `strict: true` does not count, so its
 * unknown fields are only reported and the validation error is thrown.
 * SANSHAIN_STRICT still counts. Unknown fields rejected by strict in a file
 * that otherwise validates throw UnknownFieldsError, which nothing softens.
 */
export function loadConfig(configPath = 'sanshain.yaml', bestEffort = false): SanshainConfig {
  const fullPath = path.resolve(process.cwd(), configPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Configuration file not found: ${fullPath}`);
  }

  const fileContents = fs.readFileSync(fullPath, 'utf8');
  // js-yaml 5 reads YAML 1.2 without merge keys; `<<` is added back so a
  // sanshain.yaml that shares settings through anchors keeps working.
  const config = load(fileContents, { schema: CORE_SCHEMA.withTags(mergeTag) });
  if (!isObject(config)) {
    throw new Error(`${fullPath} must be a mapping of settings, such as sanshainUrl: <url>`);
  }

  keepRequiresAsWritten(config, fileContents);
  applyEnvOverrides(config);
  // Order matters: removed fields fail by name first, then unknown fields get
  // the cat (so it shows even when a later validation error follows, e.g. a
  // misspelt required field), and only then the validation error is thrown.
  rejectLegacyFields(config);
  let invalid: unknown;
  try {
    validateConfig(config, path.dirname(fullPath));
  } catch (error) {
    invalid = error;
  }
  const broken = invalid !== undefined;
  // Without SANSHAIN_STRICT, strict can only have come from the broken file.
  const strict = Boolean(config.strict) && !(bestEffort && broken && !envFlag('SANSHAIN_STRICT'));
  reportUnknownFields(config, strict);
  if (broken) throw invalid;

  // Validated above: the mapping has the fields of a SanshainConfig.
  return config as unknown as SanshainConfig;
}

/** Strict mode refuses a sanshain.yaml with unknown fields; best-effort does not soften it. */
export class UnknownFieldsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownFieldsError';
  }
}

// Every field any Sanshain client knows. A field another client supports but
// this one does not is still known: one sanshain.yaml serves every client.
const KNOWN_TOP = new Set([
  'sanshainUrl',
  'serviceName',
  'clientName',
  'compression',
  'bestEffort',
  'strict',
  'force',
  'insecure',
  'combine',
  'catalogInfo',
  'autoGa',
  'annotations',
  'provide',
  'provides',
  'requires',
]);
const KNOWN_PROVIDE = new Set(['file', 'apiType', 'retired', 'openApiFile', 'asyncApiFile', 'protoFile', 'combine']);
const KNOWN_REQUIRE = new Set([
  'serviceName',
  'apiType',
  'version',
  'outputDirectory',
  'outputFile',
  'endpoints',
  'format',
]);
const KNOWN_ENDPOINT = new Set(['method', 'path']);
const KNOWN_ANNOTATION = new Set(['scope', 'name', 'value']);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An entry of a list in sanshain.yaml as a mapping; one that is none has no field at all. */
function entryOf(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

/** A value of sanshain.yaml as text, the way a message names it. */
/** The fields of a require, and of its endpoints, that name what is required and go into the require-set hash. */
const REQUIRE_TEXT_FIELDS = ['serviceName', 'apiType', 'version'];
const ENDPOINT_TEXT_FIELDS = ['method', 'path'];

/** Each field of `target` that YAML read as a number or a boolean, as `written` holds its text. */
function keepText(target: unknown, written: unknown, fields: string[]): void {
  if (!isObject(target) || !isObject(written)) return;
  for (const name of fields) {
    const value = target[name];
    const text = written[name];
    if ((typeof value === 'number' || typeof value === 'boolean') && typeof text === 'string') target[name] = text;
  }
}

/**
 * The requires as written in sanshain.yaml: an unquoted `version: 1.10` is the
 * text 1.10, not the number 1.1, so the pinned version and the require-set hash
 * are what the file says, the same in every Sanshain client. The file is read
 * a second time with every scalar as text; a file that does not read that way
 * keeps the values of the first reading.
 */
function keepRequiresAsWritten(config: Record<string, unknown>, fileContents: string): void {
  if (!Array.isArray(config.requires)) return;
  let written: unknown;
  try {
    written = load(fileContents, { schema: FAILSAFE_SCHEMA.withTags(mergeTag) });
  } catch {
    return;
  }
  const writtenRequires = isObject(written) ? written.requires : undefined;
  if (!Array.isArray(writtenRequires)) return;
  config.requires.forEach((req: unknown, index) => {
    const writtenReq: unknown = writtenRequires[index];
    keepText(req, writtenReq, REQUIRE_TEXT_FIELDS);
    const endpoints = isObject(req) ? req.endpoints : undefined;
    const writtenEndpoints = isObject(writtenReq) ? writtenReq.endpoints : undefined;
    if (!Array.isArray(endpoints) || !Array.isArray(writtenEndpoints)) return;
    endpoints.forEach((endpoint: unknown, at) => {
      keepText(endpoint, writtenEndpoints[at], ENDPOINT_TEXT_FIELDS);
    });
  });
}

function shown(value: unknown): string {
  try {
    return String(value);
  } catch {
    // A mapping with a toString or valueOf field of its own, which is no function.
    return Object.prototype.toString.call(value);
  }
}

/** `name[index]`, the way an entry of a list is named in a message. */
function at(name: string, index: number): string {
  return `${name}[${String(index)}]`;
}

/** The paths of all unknown fields, in file order (js-yaml keeps key order). */
export function findUnknownFields(config: unknown): string[] {
  const unknown: string[] = [];
  const scan = (
    node: unknown,
    known: Set<string>,
    prefix: string,
    nested?: (key: string, value: unknown, where: string) => void,
  ) => {
    if (!isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const where = prefix ? `${prefix}.${key}` : key;
      if (!known.has(key)) {
        unknown.push(where);
      } else if (nested) {
        nested(key, value, where);
      }
    }
  };
  scan(config, KNOWN_TOP, '', (key, value, where) => {
    if (key === 'provide') {
      scan(value, KNOWN_PROVIDE, where);
    } else if (key === 'annotations' && Array.isArray(value)) {
      value.forEach((entry: unknown, i) => {
        scan(entry, KNOWN_ANNOTATION, at(where, i));
      });
    } else if ((key === 'provides' || key === 'requires') && Array.isArray(value)) {
      value.forEach((entry: unknown, i) => {
        const entryAt = at(where, i);
        if (key === 'provides') {
          scan(entry, KNOWN_PROVIDE, entryAt);
        } else {
          scan(entry, KNOWN_REQUIRE, entryAt, (reqKey, reqValue, reqAt) => {
            if (reqKey === 'endpoints' && Array.isArray(reqValue)) {
              reqValue.forEach((endpoint: unknown, j) => {
                scan(endpoint, KNOWN_ENDPOINT, at(reqAt, j));
              });
            }
          });
        }
      });
    }
  });
  return unknown;
}

/** The one-line verdict on unknown fields, e.g. "sanshain.yaml: unknown field 'x' - ignored". */
export function unknownFieldsLine(fields: string[], strict: boolean): string {
  const names = fields.map((f) => `'${f}'`).join(', ');
  const noun = fields.length === 1 ? 'field' : 'fields';
  return `sanshain.yaml: unknown ${noun} ${names} - ${strict ? 'rejected (strict)' : 'ignored'}`;
}

/** The puzzled cat around that verdict, printed once to stderr. */
export function puzzledCat(line: string): string {
  return ['   /\\_/\\  ?', `  ( O_o )   ${line}`, ' ---U-U---'].join('\n');
}

function reportUnknownFields(config: unknown, strict: boolean): void {
  const fields = findUnknownFields(config);
  if (fields.length === 0) return;
  const line = unknownFieldsLine(fields, strict);
  console.error(puzzledCat(line));
  if (strict) {
    throw new UnknownFieldsError(line);
  }
}

function applyEnvOverrides(config: Record<string, unknown>): void {
  if (process.env.SANSHAIN_URL) {
    config.sanshainUrl = process.env.SANSHAIN_URL;
  }
  if (process.env.SANSHAIN_SERVICE_NAME) {
    config.serviceName = process.env.SANSHAIN_SERVICE_NAME;
  }
  if (process.env.SANSHAIN_CLIENT_NAME) {
    config.clientName = process.env.SANSHAIN_CLIENT_NAME;
  }
  if (process.env.SANSHAIN_COMPRESSION) {
    config.compression = envFlag('SANSHAIN_COMPRESSION');
  }
  if (process.env.SANSHAIN_BEST_EFFORT) {
    config.bestEffort = envFlag('SANSHAIN_BEST_EFFORT');
  }
  if (process.env.SANSHAIN_FORCE) {
    config.force = envFlag('SANSHAIN_FORCE');
  }
  if (process.env.SANSHAIN_STRICT) {
    config.strict = envFlag('SANSHAIN_STRICT');
  }
}

// What the server will accept: MAJOR[.MINOR[.PATCH]], optionally v-prefixed.
// Deliberately no normalization here — the server canonicalizes to three parts
// and answers with the canonical form; a second normalizer could only ever
// disagree with it about what 'v2.1' means.
const PINNABLE_VERSION = /^v?\d+(\.\d+){0,2}$/;

const BRANCH_HINT = "'branch' is no longer supported — the branch model was removed in Sanshain 2.0";
const TIMEOUT_HINT =
  "'timeout' is no longer supported — Sanshain 2.0 resolves immediately (no long-polling); remove it";
const BASE_VERSION_HINT =
  "'baseVersion' is no longer supported — Sanshain 2.0 removed optimistic concurrency; the version is read from the spec file (info.version); remove it";
const RELEASE_BRANCHES_HINT =
  "'releaseBranches' is no longer supported — stability is 'snapshot' by default; pass --ga or set SANSHAIN_GA=true for GA builds, or set autoGa: true to make trunk and tag builds GA";

/** Branch-era fields are hard errors, by name, before any other check. */
function rejectLegacyFields(config: Record<string, unknown>): void {
  if ('releaseBranches' in config) {
    throw new Error(RELEASE_BRANCHES_HINT);
  }
  if ('branch' in config) {
    throw new Error(`${BRANCH_HINT}; remove it`);
  }
  if ('timeout' in config) {
    throw new Error(TIMEOUT_HINT);
  }

  const rejectInProvide = (p: unknown, index?: number) => {
    if (!isObject(p)) return;
    const context = index !== undefined ? at('provides', index) : 'provide';
    if ('branch' in p) {
      throw new Error(
        `${context}: ${BRANCH_HINT}; remove it — the version is read from the spec file (info.version, or the '// sanshain-version:' comment for proto)`,
      );
    }
    if ('baseVersion' in p) {
      throw new Error(`${context}: ${BASE_VERSION_HINT}`);
    }
    if ('stability' in p) {
      throw new Error(
        `${context}: 'stability' does not belong in sanshain.yaml — the default is 'snapshot'; pass --ga or set SANSHAIN_GA=true for GA builds`,
      );
    }
  };
  rejectInProvide(config.provide);
  if (Array.isArray(config.provides)) {
    config.provides.forEach((p: unknown, index) => {
      rejectInProvide(p, index);
    });
  }

  if (Array.isArray(config.requires)) {
    config.requires.forEach((req: unknown, index) => {
      if (!isObject(req)) return;
      const context = req.serviceName ? `${at('requires', index)} (${shown(req.serviceName)})` : at('requires', index);
      if ('branch' in req) {
        throw new Error(`${context}: ${BRANCH_HINT}; replace with an exact 'version' pin`);
      }
      if ('timeout' in req) {
        throw new Error(`${context}: ${TIMEOUT_HINT}`);
      }
    });
  }
}

/** The apiType spellings provides and requires take; grpc means proto. */
const API_TYPES: unknown[] = ['openapi', 'asyncapi', 'proto', 'grpc'];

function unsupportedApiType(apiType: unknown): string {
  return `unsupported apiType '${shown(apiType)}' — use openapi, asyncapi or proto (grpc means proto)`;
}

/**
 * The name of the file a require writes inside its outputDirectory: outputFile
 * when the entry names one, else `<serviceName>.<ext>` for one endpoint and
 * `<serviceName>_bundle.<ext>` for more, with `proto` for proto and grpc and
 * `yaml` otherwise.
 */
export function requireFileName(req: {
  serviceName: string;
  apiType?: string | undefined;
  endpoints: readonly unknown[];
  outputFile?: string | undefined;
}): string {
  if (req.outputFile !== undefined) return req.outputFile;
  const ext = req.apiType === 'proto' || req.apiType === 'grpc' ? 'proto' : 'yaml';
  return req.endpoints.length === 1 ? `${req.serviceName}.${ext}` : `${req.serviceName}_bundle.${ext}`;
}

/** Whether an outputFile is a plain file name: not blank, no `/` or `\`, not `.` or `..`. */
function isFileName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

function validateConfig(config: Record<string, unknown>, baseDir: string): void {
  if (!config.sanshainUrl) {
    throw new Error('Missing required field: sanshainUrl');
  }
  if (!config.serviceName && config.clientName) {
    config.serviceName = config.clientName;
  }

  const validateProvide = (value: unknown, index?: number) => {
    const p = entryOf(value);
    const context = index !== undefined ? at('provides', index) : 'provide';
    if (p.apiType !== undefined && !API_TYPES.includes(p.apiType)) {
      throw new Error(`${context}: ${unsupportedApiType(p.apiType)}`);
    }
    // A retired entry names its family via apiType alone: the project no
    // longer provides it, so demanding a spec file would force a dead file to
    // stay on disk forever.
    if (p.retired) {
      return;
    }
    if (!p.file && !p.openApiFile && !p.asyncApiFile && !p.protoFile) {
      throw new Error(`At least one of file, openApiFile, asyncApiFile, or protoFile must be specified in ${context}`);
    }
  };

  if (config.provide) {
    validateProvide(config.provide);
  }
  if (config.provides) {
    if (!Array.isArray(config.provides)) {
      throw new Error('Field provides must be an array');
    }
    config.provides.forEach((p: unknown, index) => {
      validateProvide(p, index);
    });
  }

  validateAnnotations(config.annotations);

  if (config.requires) {
    if (!Array.isArray(config.requires)) {
      throw new Error('Field requires must be an array');
    }
    // Each output file, resolved like the require command resolves it, and the entry that writes it.
    const outputFiles = new Map<string, string>();
    config.requires.forEach((value: unknown, index) => {
      const req = entryOf(value);
      const entry = at('requires', index);
      if (!req.serviceName) {
        throw new Error(`Missing serviceName in ${entry}`);
      }
      const serviceName = shown(req.serviceName);
      const context = `${entry} (${serviceName})`;
      if (req.apiType !== undefined && !API_TYPES.includes(req.apiType)) {
        throw new Error(`${context}: ${unsupportedApiType(req.apiType)}`);
      }
      if (req.format !== undefined && (req.format !== 'openapi' || req.apiType !== 'asyncapi')) {
        throw new Error(
          `${context}: format '${shown(req.format)}' with apiType '${shown(req.apiType ?? 'openapi')}' is not supported — ` +
            "the only combination is 'format: openapi' with 'apiType: asyncapi'",
        );
      }
      if (req.version === undefined || req.version === null || req.version === '') {
        throw new Error(
          `${context}: missing 'version' — Sanshain 2.0 pins exact versions; add e.g. version: 1.2.0 (list available: GET /producers/${serviceName}/versions)`,
        );
      }
      const version = shown(req.version);
      req.version = version;
      if (!PINNABLE_VERSION.test(version)) {
        throw new Error(
          `${context}: version '${version}' is not a version — pin MAJOR[.MINOR[.PATCH]], optionally v-prefixed (no ranges, no 'latest')`,
        );
      }
      if (!req.outputDirectory) {
        throw new Error(`Missing outputDirectory in ${entry}`);
      }
      // `outputFile:` with no value is no outputFile: the name follows the endpoints.
      if (req.outputFile === null) {
        delete req.outputFile;
      }
      const outputFile = req.outputFile;
      if (outputFile !== undefined && !isFileName(outputFile)) {
        throw new Error(
          `${context}: outputFile '${shown(outputFile)}' is not a file name — ` +
            "name the file alone, such as api.yaml: not blank, no '/' or '\\', not '.' or '..'",
        );
      }
      if (!req.endpoints || !Array.isArray(req.endpoints) || req.endpoints.length === 0) {
        throw new Error(`Missing or empty endpoints in ${entry}`);
      }
      req.endpoints.forEach((endpointValue: unknown, endpointIndex) => {
        const endpoint = entryOf(endpointValue);
        if (!endpoint.method) {
          throw new Error(`Missing method in ${at(`${entry}.endpoints`, endpointIndex)}`);
        }
        if (!endpoint.path) {
          throw new Error(`Missing path in ${at(`${entry}.endpoints`, endpointIndex)}`);
        }
      });
      const file = path.resolve(
        baseDir,
        shown(req.outputDirectory),
        requireFileName({
          serviceName,
          apiType: typeof req.apiType === 'string' ? req.apiType : undefined,
          endpoints: req.endpoints,
          outputFile,
        }),
      );
      const first = outputFiles.get(file);
      if (first !== undefined) {
        throw new Error(
          `${context}: writes ${file}, which ${first} writes too — give one of them another outputFile or outputDirectory`,
        );
      }
      outputFiles.set(file, context);
    });
  }
}

/**
 * Every annotations entry has the strings scope (version or system), name and
 * value; a violation names its entry. Wrong types are errors, never converted.
 * The size limits are the service's to check, and an extra key is an unknown
 * field, not an error.
 */
function validateAnnotations(annotations: unknown): void {
  if (annotations === undefined || annotations === null) return;
  if (!Array.isArray(annotations)) {
    throw new Error('Field annotations must be an array of entries with scope, name and value');
  }
  annotations.forEach((entry: unknown, index) => {
    const where = at('annotations', index);
    if (!isObject(entry)) {
      throw new Error(`${where}: must be an entry with scope, name and value`);
    }
    const context = typeof entry.name === 'string' ? `${where} (${entry.name})` : where;
    for (const field of KNOWN_ANNOTATION) {
      if (entry[field] === undefined || entry[field] === null) {
        throw new Error(`${context}: missing '${field}'`);
      }
      if (typeof entry[field] !== 'string') {
        throw new Error(`${context}: '${field}' must be a string`);
      }
    }
    if (entry.scope !== 'version' && entry.scope !== 'system') {
      throw new Error(`${context}: scope '${shown(entry.scope)}' is not supported — use version or system`);
    }
  });
}
