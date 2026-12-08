import fs from 'fs';
import path from 'path';

export interface RequireEntry {
  etag: string;
  last_fetched: string;
}

export interface CacheState {
  /** Written by clients before 2.4.0, which skipped unchanged provides; kept as-is and ignored. */
  provides?: unknown;
  requires: Record<string, RequireEntry>;
}

const DEFAULT_CACHE_DIR = path.join('node_modules', '.cache', 'sanshain');
const CACHE_FILE = 'state.json';

export class SanshainCache {
  private cacheFile: string;
  private state: CacheState;

  constructor(cacheDir?: string) {
    // An empty name means the default, as no name does.
    const dir = cacheDir === undefined || cacheDir === '' ? DEFAULT_CACHE_DIR : cacheDir;
    this.cacheFile = path.join(dir, CACHE_FILE);
    this.state = this.load();
  }

  private load(): CacheState {
    try {
      if (fs.existsSync(this.cacheFile)) {
        const data: unknown = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
        // Only a mapping is a state, and only a mapping can hold its requires: anything else
        // in their place could not take the next entry.
        if (isMapping(data)) {
          return { ...data, requires: isMapping(data.requires) ? (data.requires as CacheState['requires']) : {} };
        }
      }
    } catch {
      // Corrupted cache — start fresh
    }
    return { requires: {} };
  }

  save(): void {
    const dir = path.dirname(this.cacheFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(this.cacheFile, JSON.stringify(this.state, null, 2));
  }

  getRequireEntry(key: string): RequireEntry | undefined {
    return this.state.requires[key];
  }

  updateRequireEntry(key: string, etag: string): void {
    this.state.requires[key] = {
      etag,
      last_fetched: new Date().toISOString(),
    };
  }

  // A requested format, the output directory and a set outputFile are part of
  // the key, so neither the two renderings of one entry nor two files it is
  // written to share an ETag; without them the key is unchanged.
  static requireKey(
    serviceName: string,
    version: string,
    method: string,
    apiPath: string,
    format?: string,
    outputDirectory?: string,
    outputFile?: string,
  ): string {
    return `${serviceName}|${version}|${method}|${apiPath}${format ? `|${format}` : ''}${outputSuffix(outputDirectory)}${fileSuffix(outputFile)}`;
  }

  static requireBundleKey(
    serviceName: string,
    version: string,
    format?: string,
    outputDirectory?: string,
    outputFile?: string,
  ): string {
    return `${serviceName}|${version}|bundle${format ? `|${format}` : ''}${outputSuffix(outputDirectory)}${fileSuffix(outputFile)}`;
  }
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The output directory as written in sanshain.yaml, with forward slashes, normalized, no trailing slash. */
function outputSuffix(outputDirectory?: string): string {
  if (!outputDirectory) return '';
  const normalized = path.posix.normalize(outputDirectory.replace(/\\/g, '/'));
  return `|out=${normalized.length > 1 ? normalized.replace(/\/$/, '') : normalized}`;
}

/** A set outputFile as written in sanshain.yaml; without one the key of earlier releases stays. */
function fileSuffix(outputFile?: string): string {
  return outputFile ? `|file=${outputFile}` : '';
}
