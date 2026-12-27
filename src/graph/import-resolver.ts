import fs from 'fs';
import path from 'path';

const LANGUAGE_EXTENSIONS: string[][] = [
  ['.py'],
  ['.go'],
  ['.java', '.kt', '.kts', '.scala'],
  ['.rs'],
  ['.c', '.h', '.cc', '.cpp', '.cxx', '.hh', '.hpp', '.hxx'],
  ['.rb'],
  ['.php'],
  ['.ex', '.exs'],
  ['.hs'],
  ['.lua'],
  ['.dart'],
  ['.cs'],
  ['.swift'],
];

/** Files whose symbols can refer to each other directly. */
export function languageFamily(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return LANGUAGE_EXTENSIONS.find((group) => group.includes(ext))?.[0] ?? 'js';
}

/** Maps non-JavaScript import statements to project files. */
export class ImportResolver {
  /** File stem → files, with package files (__init__.py, mod.rs, index) also listed under their directory name. */
  private byStem = new Map<string, Array<{ file: string; key: string }>>();
  private filesByDir = new Map<string, string[]>();
  private manifests = new Map<string, string | null>();

  constructor(private projectRoot: string, files: Iterable<string>) {
    for (const file of files) {
      const dir = path.dirname(file);
      (this.filesByDir.get(dir) ?? this.filesByDir.set(dir, []).get(dir)!).push(file);
      const rel = path.relative(projectRoot, file).split(path.sep).join('/');
      const key = rel.slice(0, rel.length - path.extname(rel).length);
      this.add(key, file);
      if (/(^|\/)(__init__|mod|lib)$/.test(key)) this.add(key.replace(/(^|\/)[^/]+$/, ''), file);
    }
  }

  private add(key: string, file: string): void {
    const stem = key.split('/').pop()!;
    if (!stem) return;
    (this.byStem.get(stem) ?? this.byStem.set(stem, []).get(stem)!).push({ file, key });
  }

  resolve(module: string, fromFile: string, bindings: string[] = []): string | undefined {
    const fromDir = path.dirname(fromFile);
    switch (languageFamily(fromFile)) {
      case '.py': return this.python(module, fromFile, bindings);
      case '.go': return this.go(module, fromDir);
      case '.rs': return this.rust(module, fromFile);
      case '.c': return this.exact(path.resolve(fromDir, module)) ?? this.bySuffix(module.replace(/\.\w+$/, '').split('/'), fromFile, 1, path.extname(module));
      case '.java': return this.bySuffix(module.split('.'), fromFile, 2);
      case '.hs': return this.bySuffix(module.split('.'), fromFile, 1);
      case '.lua': return this.bySuffix(module.split(/[./]/), fromFile, 1);
      case '.ex': return this.bySuffix(module.split('.').map(snakeCase), fromFile, 1);
      case '.rb': return module.startsWith('.') ? this.exact(path.resolve(fromDir, module), '.rb') : this.bySuffix(module.split('/'), fromFile, 1);
      case '.dart': return module.startsWith('package:')
        ? this.bySuffix(['lib', ...module.replace(/\.dart$/, '').split('/').slice(1)], fromFile, 2)
        : this.exact(path.resolve(fromDir, module));
      case '.php': {
        if (module.startsWith('.')) return this.exact(path.resolve(fromDir, module)) ?? this.exact(path.resolve(this.projectRoot, module));
        // PSR-4 maps a namespace prefix to a directory, so leading segments may not exist on disk.
        const segments = module.split('\\').filter(Boolean);
        for (let drop = 0; drop < segments.length - 1; drop++) {
          const found = this.bySuffix(segments.slice(drop), fromFile, 2);
          if (found) return found;
        }
        return undefined;
      }
      default: return undefined;
    }
  }

  private exact(target: string, extension = ''): string | undefined {
    const candidates = [target, target + extension];
    return this.filesByDir.get(path.dirname(target))?.find((file) => candidates.includes(file));
  }

  /** The file whose path ends with these segments; the one closest to the importer wins. */
  private bySuffix(segments: string[], fromFile: string, minSegments: number, extension?: string): string | undefined {
    if (segments.length < minSegments || segments.some((segment) => !segment)) return undefined;
    const tail = segments.join('/');
    const family = languageFamily(fromFile);
    const matches = (this.byStem.get(segments[segments.length - 1]) ?? []).filter(({ file, key }) =>
      file !== fromFile && languageFamily(file) === family && (!extension || file.endsWith(extension)) && (key === tail || key.endsWith(`/${tail}`)));
    const shared = (file: string) => {
      const a = file.split(path.sep);
      const b = fromFile.split(path.sep);
      let count = 0;
      while (count < a.length && a[count] === b[count]) count++;
      return count;
    };
    return matches.sort((a, b) => shared(b.file) - shared(a.file) || a.key.length - b.key.length)[0]?.file;
  }

  private python(module: string, fromFile: string, bindings: string[]): string | undefined {
    const dots = module.match(/^\.*/)![0].length;
    const segments = module.slice(dots).split('.').filter(Boolean);
    const locate = (parts: string[]): string | undefined => {
      if (dots > 0) {
        let dir = path.dirname(fromFile);
        for (let i = 1; i < dots; i++) dir = path.dirname(dir);
        const target = path.join(dir, ...parts);
        return this.exact(`${target}.py`) ?? this.exact(path.join(target, '__init__.py'));
      }
      if (parts.length > 1) return this.bySuffix(parts, fromFile, 2);
      // A single name is usually the standard library unless it sits next to the importer or at a source root.
      return [path.dirname(fromFile), this.projectRoot, path.join(this.projectRoot, 'src')]
        .map((dir) => this.exact(path.join(dir, `${parts[0]}.py`)) ?? this.exact(path.join(dir, parts[0], '__init__.py')))
        .find(Boolean);
    };
    // `from package import module` names a file through its binding.
    return (bindings.length === 1 ? locate([...segments, bindings[0]]) : undefined) ?? locate(segments);
  }

  /** Go imports name a directory; return the file that best represents the package. */
  private go(module: string, fromDir: string): string | undefined {
    const manifest = this.findUp(fromDir, 'go.mod');
    let dir: string | undefined;
    if (manifest) {
      const name = this.read(manifest).match(/^module\s+(\S+)/m)?.[1];
      if (!name || (module !== name && !module.startsWith(`${name}/`))) return undefined;
      dir = path.join(path.dirname(manifest), module.slice(name.length));
    } else {
      dir = path.join(this.projectRoot, module);
    }
    const files = (this.filesByDir.get(dir) ?? []).filter((file) => file.endsWith('.go') && !file.endsWith('_test.go'));
    return files.find((file) => path.basename(file, '.go') === path.basename(dir!)) ?? files[0];
  }

  private rust(module: string, fromFile: string): string | undefined {
    const segments = module.split('::').filter(Boolean);
    const fromDir = path.dirname(fromFile);
    const stem = path.basename(fromFile, '.rs');
    // Where this file's child modules live: beside mod.rs/lib.rs/main.rs, otherwise in a folder named after it.
    const ownDir = ['mod', 'lib', 'main'].includes(stem) ? fromDir : path.join(fromDir, stem);
    const manifest = this.findUp(fromDir, 'Cargo.toml');
    let base: string;
    if (segments[0] === 'crate') {
      if (!manifest) return undefined;
      base = path.join(path.dirname(manifest), 'src');
      segments.shift();
    } else if (segments[0] === 'self' || segments[0] === 'super') {
      base = ownDir;
      while (segments[0] === 'self' || segments[0] === 'super') {
        if (segments.shift() === 'super') base = path.dirname(base);
      }
    } else {
      // Another crate in the same workspace.
      const crate = this.byStem.get('lib')?.find(({ file }) => {
        const dir = path.basename(path.dirname(path.dirname(file)));
        return dir.replace(/-\d+(\.\d+)+$/, '').replace(/-/g, '_') === segments[0];
      });
      if (!crate) return undefined;
      base = path.dirname(crate.file);
      segments.shift();
    }
    // Trailing segments may be items inside a module, so shorten until a file matches.
    for (let length = segments.length; length > 0; length--) {
      const target = path.join(base, ...segments.slice(0, length));
      const found = this.exact(`${target}.rs`) ?? this.exact(path.join(target, 'mod.rs'));
      if (found && found !== fromFile) return found;
    }
    return ['lib.rs', 'main.rs', 'mod.rs'].map((name) => this.exact(path.join(base, name))).find((file) => file && file !== fromFile);
  }

  private findUp(dir: string, name: string): string | null {
    const cacheKey = `${dir}|${name}`;
    const cached = this.manifests.get(cacheKey);
    if (cached !== undefined) return cached;
    const candidate = path.join(dir, name);
    const parent = path.dirname(dir);
    const found = fs.existsSync(candidate) ? candidate
      : dir === this.projectRoot || parent === dir ? null
      : this.findUp(parent, name);
    this.manifests.set(cacheKey, found);
    return found;
  }

  private contents = new Map<string, string>();
  private read(file: string): string {
    if (!this.contents.has(file)) this.contents.set(file, fs.readFileSync(file, 'utf-8'));
    return this.contents.get(file)!;
  }
}

function snakeCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}
