import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';

export type PathZone = 'workspace' | 'scratchpad' | 'outside';

export interface ResolvedPath {
  absolute: string;
  zone: PathZone;
  root?: string;
  display: string;
  sensitive: boolean;
  /** Git, VS Code or OWUI Agent configuration: writing it can make Git or the editor run programs, change the agent's
   * permissions, or plant memory and skills that later sessions load as instructions. */
  control?: boolean;
  /** AGENTS.md, or the file the workspace's AGENTS.md really is (through a link or a hard link, e.g. CLAUDE.md): later
   * sessions load it as project instructions. Always also `control`. */
  instructions?: boolean;
}

const SENSITIVE = [
  /(^|[\\/])\.env(\.[^\\/]*)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks|kdbx)$/i,
  /(^|[\\/])id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|[\\/])\.(npmrc|pypirc|netrc|git-credentials)$/i,
  /(^|[\\/])\.(ssh|aws|gnupg|docker|kube)([\\/]|$)/i,
  /(^|[\\/])(credentials|secrets?)(\.[a-z]+)?$/i,
];

/** Files that configure Git, VS Code or the agent itself, so every change asks. AGENTS.md is loaded into every later
 * session's instructions, so text injected through a file or web page could otherwise persuade the agent to plant
 * instructions for its future sessions. */
const CONTROL = /(^|[\\/])\.(git|vscode|owui)([\\/]|$)/i;
const INSTRUCTIONS = /(^|[\\/])AGENTS\.md$/i;

/** Globs (ripgrep syntax) that keep directory-wide searches away from the files SENSITIVE matches. */
export const SENSITIVE_GLOBS = ['.env', '.env.*', '*.{pem,key,p12,pfx,keystore,jks,kdbx}', 'id_{rsa,dsa,ecdsa,ed25519}', 'id_{rsa,dsa,ecdsa,ed25519}.pub', '.{npmrc,pypirc,netrc,git-credentials}', '.{ssh,aws,gnupg,docker,kube}', '{credentials,secret,secrets}', '{credentials,secret,secrets}.*'];

export function isSensitivePath(p: string): boolean {
  return SENSITIVE.some((re) => re.test(p));
}

export class PathGuard {
  private readonly caseInsensitive: boolean;

  constructor(
    private readonly roots: () => string[],
    private readonly scratchpad: string,
    platform: NodeJS.Platform = process.platform,
  ) {
    this.caseInsensitive = platform === 'win32' || platform === 'darwin';
    this.windows = platform === 'win32';
  }

  private readonly windows: boolean;

  primaryRoot(): string | undefined {
    return this.roots()[0];
  }

  resolve(input: string, base?: string): ResolvedPath {
    const trimmed = input.trim().replace(/^["']|["']$/g, '');
    if (!trimmed) throw new Error('A path is required.');
    const expanded = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\') ? path.join(homeDir(), trimmed.slice(1)) : trimmed;
    // A UNC or device path (\\host\share, //host/share, \\?\UNC\...) makes Windows contact that host as soon as the
    // path is touched, before any approval, and the host name itself can carry data out. Refuse it before any file access.
    if (this.windows && isRemoteOrDevicePath(expanded)) throw new Error(`Network and device paths are not supported: ${input}`);
    const from = base ?? this.primaryRoot() ?? this.scratchpad;
    const absolute = canonical(path.resolve(from, expanded));
    if (this.windows && isRemoteOrDevicePath(absolute)) throw new Error(`Network and device paths are not supported: ${input}`);
    // Windows drops a trailing dot or space from a name when it creates it, so ".vscode." would get past the checks
    // below and still create .vscode.
    if (this.windows && absolute.split(/[\\/]/).some((seg) => seg !== '.' && seg !== '..' && /[. ]$/.test(seg))) {
      throw new Error(`Path names that end in a dot or a space are not supported on Windows: ${input}`);
    }
    // NTFS alternate data streams (file.txt::$DATA, file.txt:hidden) bypass name-based checks.
    if (this.windows && absolute.replace(/^\\\\[?.]\\/, '').slice(2).includes(':')) throw new Error(`Paths with ":" after the drive letter are not supported: ${input}`);
    return this.classify(absolute);
  }

  classify(absolute: string): ResolvedPath {
    const real = realOrNearest(absolute);
    // Check the link target too, so a link named notes.txt that points at .env still counts as sensitive.
    // An AGENTS.md in the scratchpad is the agent's own scratch file: no session loads it, so it only counts when it
    // really is the workspace's (a hard link has its own path in the scratchpad; a symbolic link resolves out of it).
    const flags = (inScratchpad: boolean) => {
      const instructions = (!inScratchpad && (INSTRUCTIONS.test(absolute) || INSTRUCTIONS.test(real))) || this.isLoadedInstructions(real);
      return {
        sensitive: isSensitivePath(absolute) || isSensitivePath(real),
        control: CONTROL.test(absolute) || CONTROL.test(real) || instructions,
        ...(instructions ? { instructions } : {}),
      };
    };
    for (const root of this.roots()) {
      const r = realOrNearest(root);
      if (this.within(real, r)) return { absolute, zone: 'workspace', root, display: this.relativeName(absolute, real, root, r), ...flags(false) };
    }
    const sp = realOrNearest(this.scratchpad);
    if (this.within(real, sp)) {
      return { absolute, zone: 'scratchpad', root: this.scratchpad, display: `<scratchpad>/${this.relativeName(absolute, real, this.scratchpad, sp)}`, ...flags(true) };
    }
    return { absolute, zone: 'outside', display: absolute, ...flags(false) };
  }

  /** Whether `real` is the file a workspace root's AGENTS.md really is: AGENTS.md may be a link to CLAUDE.md, or a
   * hard link to it, and changing CLAUDE.md then changes the instructions later sessions load just the same. */
  private isLoadedInstructions(real: string): boolean {
    for (const root of this.roots()) {
      const agents = realOrNearest(path.join(root, 'AGENTS.md'));
      if (this.within(real, agents) && this.within(agents, real)) return true;
      try {
        // As bigints: NTFS file IDs go beyond what a Number holds exactly, and two files could round to the same one.
        const a = statSync(agents, { bigint: true });
        const b = statSync(real, { bigint: true });
        if (a.isFile() && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev) return true;
      } catch {
        // One of them does not exist: not the same file.
      }
    }
    return false;
  }

  /** The name of a file under `root` relative to it. `absolute` may be spelled through the root as VS Code reports
   * it (/var/…, C:\Users\RUNNER~1\…) or through its real path (/private/var/…); the link's own name is kept when it
   * is inside the root. Only a file reached through a link from elsewhere is named by where it really is. */
  private relativeName(absolute: string, real: string, root: string, realRoot: string): string {
    if (this.within(absolute, root)) return displayPath(absolute, root);
    if (this.within(absolute, realRoot)) return displayPath(absolute, realRoot);
    return displayPath(real, realRoot);
  }

  private within(child: string, parent: string): boolean {
    return isWithin(child, parent, this.caseInsensitive);
  }
}

/** A path that starts with two slashes, other than a long path to a local drive (\\?\C:\…, \\.\C:\…). */
function isRemoteOrDevicePath(p: string): boolean {
  return /^[\\/]{2}/.test(p) && !/^[\\/]{2}[?.][\\/][A-Za-z]:([\\/]|$)/.test(p);
}

function isWithin(child: string, parent: string, caseInsensitive: boolean): boolean {
  const c = caseInsensitive ? child.toLowerCase() : child;
  const p = caseInsensitive ? parent.toLowerCase() : parent;
  if (c === p) return true;
  const rel = path.relative(p, c);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Whether `file`, with links followed, is really inside `root`. Files a repository ships (AGENTS.md, skills, memory)
 * are read without asking, so a link from one of them to ~/.aws/credentials must not be followed out of the root. */
export function isReallyInside(file: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  return isWithin(realPath(file), realPath(root), platform === 'win32' || platform === 'darwin');
}

function homeDir(): string {
  return process.env.USERPROFILE ?? process.env.HOME ?? '/';
}

function canonical(p: string): string {
  const n = path.normalize(p);
  return n.length > 1 && /[\\/]$/.test(n) && !/^[A-Za-z]:\\$/.test(n) ? n.slice(0, -1) : n;
}

/** The one spelling of a file's path: the true case on case-insensitive disks, with links resolved. Two paths to the
 * same file give the same result, also for a file that does not exist yet. */
export function realPath(p: string): string {
  return realOrNearest(canonical(p));
}

/** Links followed before giving up, as the OS does for a cycle. */
const MAX_LINKS = 40;

/** Where `p` really is, or would be once created: the real path of its nearest existing ancestor plus the rest.
 * A dangling link has no real path, but writing through it creates its target, so its target is followed too. */
function realOrNearest(p: string, links = 0): string {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const target = links < MAX_LINKS ? linkTarget(cur) : undefined;
      if (target) return realOrNearest(path.join(target, ...[...tail].reverse()), links + 1);
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function linkTarget(p: string): string | undefined {
  try {
    if (!lstatSync(p).isSymbolicLink()) return undefined;
    return path.resolve(path.dirname(p), readlinkSync(p));
  } catch {
    return undefined;
  }
}

export function toSlash(p: string): string {
  return p.split(path.sep).join('/');
}

export function displayPath(absolute: string, root: string): string {
  const rel = path.relative(root, absolute);
  return rel ? toSlash(rel) : '.';
}
