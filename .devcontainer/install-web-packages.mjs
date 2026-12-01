import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// This is a container lifecycle overlay, never a standalone app install path.
const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const app = process.env.SPELEODB_WEB_ROOT ?? '/app';
// Every service already mounts this persistent volume at the identical path.
const installation = process.env.SPELEODB_WEB_INSTALL_ROOT ?? '/monorepo-python-build-cache/web-packages';
if (process.argv.slice(2).some(arg => arg !== '--install-locked')) {
    throw new Error('This installer consumes apps/web/bun.lock. Run bun run lock from apps/web to update it.');
}
mkdirSync(installation, { recursive: true });
if (!process.argv.includes('--install-locked')) {
    // Linux flock serializes metadata, install and publication across containers.
    // The descriptor lives in the parent process until the complete child exits.
    const result = Bun.spawnSync(['flock', '--exclusive', join(installation, '.install.lock'),
        process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2), '--install-locked'], {
        stdout: 'inherit', stderr: 'inherit',
    });
    process.exit(result.exitCode);
}

function writeChanged(path, content) {
    if (existsSync(path) && readFileSync(path, 'utf8') === content) return;
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, content);
    renameSync(temporary, path);
}

function linkTo(path, target) {
    const previous = lstatSync(path, { throwIfNoEntry: false });
    if (previous?.isSymbolicLink() && readlinkSync(path) === target) return;
    if (previous && !previous.isSymbolicLink()) {
        throw new Error(`Expected a symlink at ${path}; refusing to replace existing files.`);
    }
    const temporary = `${path}.${process.pid}.tmp`;
    rmSync(temporary, { force: true });
    symlinkSync(target, temporary);
    renameSync(temporary, path);
}

// Resolve the standalone web graph away from host node_modules. The only
// project lifecycle script used here, web's postinstall, runs from /app below.
const root = join(installation, 'web');
const web = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
const { scripts, ...manifest } = web;
const lock = readFileSync(join(app, 'bun.lock'), 'utf8');
if (!lock.trim()) throw new Error('apps/web/bun.lock is empty.');
mkdirSync(root, { recursive: true });
writeChanged(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
writeChanged(join(root, 'bunfig.toml'), readFileSync(join(app, 'bunfig.toml'), 'utf8'));
writeChanged(join(root, 'bun.lock'), lock);
// A frozen install can leave removed dependencies in the persistent cache.
for (const args of [['install', '--frozen-lockfile'], ['prune']]) {
    const result = Bun.spawnSync([process.execPath, ...args], {
        cwd: root, stdout: 'inherit', stderr: 'inherit',
    });
    if (result.exitCode !== 0) process.exit(result.exitCode);
}

// Publish web's isolated dependency links through its existing volume. Absolute
// targets work at both /app and /workspace/apps/web, regardless of mount depth.
// Preserve directories from the previous hoisted installation as local backups.
const modules = join(app, 'node_modules');
function backUp(path) {
    renameSync(path, `${path}.before-workspace-${Date.now()}`);
}
function publish(source, destination) {
    const previous = lstatSync(destination, { throwIfNoEntry: false });
    if (previous && !previous.isSymbolicLink()) {
        backUp(destination);
    }
    linkTo(destination, realpathSync(source));
}
// Overlay live first-party exports without modifying registry packages or
// exposing a host package's node_modules to Linux tooling.
const livePackages = new Map();
for (const name of ['api', 'map-core', 'map-viewer']) {
    const source = join(workspace, 'packages/typescript', name);
    realpathSync(join(source, 'src/index.ts'));
    const overlay = join(installation, 'live', name);
    mkdirSync(overlay, { recursive: true });
    for (const entry of ['package.json', 'src', 'assets', 'openapi-source.json']) {
        if (existsSync(join(source, entry))) linkTo(join(overlay, entry), join(source, entry));
    }
    livePackages.set(`@speleodb/${name}`, overlay);
}
function publishPackages(source, destination, scope = '') {
    const installed = new Set(readdirSync(source).filter(name => !name.startsWith('.') || name === '.bin'));
    for (const entry of readdirSync(destination, { withFileTypes: true })) {
        // Keep tool caches and backups, but remove old names from package resolution.
        const toolState = entry.name.startsWith('.') && entry.name !== '.bin';
        if (installed.has(entry.name) || toolState || /\.before-workspace-\d+$/.test(entry.name)) continue;
        const path = join(destination, entry.name);
        if (entry.isSymbolicLink()) rmSync(path);
        else if (entry.isDirectory()) backUp(path);
    }
    for (const name of installed) {
        const target = join(destination, name);
        if (!scope && name.startsWith('@')) {
            // A scope is a directory we manage. Never write through an old scope link.
            if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(target);
            mkdirSync(target, { recursive: true });
            publishPackages(join(source, name), target, name);
        } else {
            publish(livePackages.get(`${scope}/${name}`) ?? join(source, name), target);
        }
    }
}
publishPackages(join(root, 'node_modules'), modules);
for (const [name, overlay] of livePackages) {
    const installed = realpathSync(join(modules, name, 'src'));
    const expected = realpathSync(join(overlay, 'src'));
    if (installed !== expected) throw new Error(`Local ${name} must resolve to live source: ${installed} != ${expected}`);
}
if (scripts?.postinstall) {
    const lifecycle = Bun.spawnSync([process.execPath, 'run', 'postinstall'], {
        cwd: app, stdout: 'inherit', stderr: 'inherit',
    });
    if (lifecycle.exitCode !== 0) process.exit(lifecycle.exitCode);
}
console.log('SpeleoDB web dependencies: OK (apps/web/bun.lock, live local TypeScript sources)');
