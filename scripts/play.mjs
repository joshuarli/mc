// Native macOS client, deliberately independent of the Arena Node workspace.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pins = JSON.parse(readFileSync(join(root, 'play.lock.json'), 'utf8'));
const [profile = 'metal', mode = 'launch'] = process.argv.slice(2);
const fail = (message) => { throw new Error(message); };
const ua = 'joshuarli-mc-play/1.0 (https://github.com/joshuarli/mc)';
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const hash = (bytes) => createHash('sha512').update(bytes).digest('hex');
function directory(path) {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink()) fail('Not a real directory: ' + path);
}
async function request(url, type) {
  const response = await fetch(url, {
    headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(120000)
  });
  if (!response.ok) fail('HTTP ' + response.status + ': ' + url);
  const final = new URL(response.url);
  if (final.protocol !== 'https:' || final.hostname !== new URL(url).hostname)
    fail('Unexpected download redirect: ' + response.url);
  return type === 'json' ? response.json() : Buffer.from(await response.arrayBuffer());
}
function artifact(v, project) {
  const candidates = v.files.filter(f => f.primary && f.filename.endsWith('.jar'));
  if (candidates.length !== 1) fail('Expected one primary jar for ' + project);
  const f = candidates[0];
  if (!/^[A-Za-z0-9_.+-]+\.jar$/.test(f.filename) || basename(f.filename) !== f.filename ||
      !/^[a-f0-9]{128}$/.test(f.hashes.sha512) ||
      !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > 128 * 1024 * 1024 ||
      new URL(f.url).origin !== 'https://cdn.modrinth.com')
    fail('Unsafe artifact metadata: ' + project);
  return { project, version: v.version_number, id: v.id, projectId: v.project_id,
    filename: f.filename, url: f.url, size: f.size, sha512: f.hashes.sha512,
    dependencies: v.dependencies.filter(d => d.dependency_type === 'required') };
}
async function resolve(project) {
  const pin = pins.mods[project];
  // Exact published release; do not select the newest file on each invocation.
  const versions = await request('https://api.modrinth.com/v2/project/' + project + '/version', 'json');
  const candidates = versions.filter(v => (pin.id ? v.id === pin.id : v.version_number === pin.version) &&
    v.loaders.includes('fabric') && v.version_type === 'release' &&
    (v.game_versions.includes(pins.minecraft) || v.game_versions.includes('26.4')));
  if (candidates.length !== 1) fail('Pinned Fabric release missing/ambiguous: ' + project + ' ' + pin.version);
  return artifact(candidates[0], project);
}
function verify(path, item) {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || st.size !== item.size ||
      hash(readFileSync(path)) !== item.sha512) fail('Modified or corrupt mod: ' + path);
}
function verifyInstance(instance, signature) {
  const manifest = json(join(instance, 'play-manifest.json'));
  if (manifest.signature !== signature) fail('Client pins changed; create a new instance or migrate explicitly.');
  const mods = join(instance, '.minecraft', 'mods');
  directory(mods);
  const expected = manifest.artifacts.map(a => a.filename).sort();
  const actual = readdirSync(mods).filter(n => n.endsWith('.jar')).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) fail('Managed mod set changed: ' + mods);
  for (const item of manifest.artifacts) verify(join(mods, item.filename), item);
}
async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    fail('Run on native macOS arm64 (not Rosetta).');
  if (!Object.hasOwn(pins.profiles, profile) || !['launch', 'setup'].includes(mode))
    fail('Usage: node scripts/play.mjs [metal|metal-only|sodium|vanilla] [launch|setup]');
  const prism = process.env.PRISM_LAUNCHER || [
    '/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher',
    join(homedir(), 'Applications/Prism Launcher.app/Contents/MacOS/prismlauncher')
  ].find(existsSync);
  if (!prism || !existsSync(prism))
    fail('Install native Prism Launcher from https://prismlauncher.org/download/macos/ (no Homebrew required), or set PRISM_LAUNCHER.');
  const java = execFileSync(join(root, 'arena'), ['java-path'], { encoding: 'utf8', stdio: ['ignore','pipe','inherit'] }).trim();
  if (!java || /[\r\n\\,;]/.test(java)) fail('Unsupported Java path for Prism INI: ' + java);
  const work = join(root, '.work');
  directory(work);
  const play = join(work, 'play');
  directory(play);
  const prismRoot = join(play, 'prism');
  directory(prismRoot);
  const instances = join(prismRoot, 'instances');
  directory(instances);
  const id = 'play-' + pins.minecraft + '-' + profile;
  const instance = join(instances, id);
  const selected = pins.profiles[profile];
  const signature = JSON.stringify({ minecraft: pins.minecraft, loader: profile === 'vanilla' ? null : pins.fabricLoader,
    mods: selected.map(p => [p, pins.mods[p]]) });
  if (!existsSync(instance)) {
    const stage = mkdtempSync(join(play, '.stage-'));
    try {
      const game = join(stage, '.minecraft');
      directory(game);
      const mods = join(game, 'mods');
      directory(mods);
      const artifacts = await Promise.all(selected.map(resolve));
      if (new Set(artifacts.map(a => a.filename)).size !== artifacts.length) fail('Duplicate mod filenames');
      for (const a of artifacts) for (const dep of a.dependencies) {
        if (!artifacts.some(b => (dep.version_id ? b.id === dep.version_id : dep.project_id && b.projectId === dep.project_id)))
          fail('Unpinned required dependency for ' + a.project + ': ' + JSON.stringify(dep));
      }
      for (const a of artifacts) {
        const bytes = await request(a.url, 'bytes');
        if (bytes.length !== a.size || hash(bytes) !== a.sha512) fail('Download hash mismatch: ' + a.filename);
        writeFileSync(join(mods, a.filename), bytes, { flag: 'wx', mode: 0o600 });
      }
      const components = [{ uid: 'net.minecraft', version: pins.minecraft, important: true }];
      if (profile !== 'vanilla') components.push({ uid: 'net.fabricmc.fabric-loader', version: pins.fabricLoader });
      writeFileSync(join(stage, 'mmc-pack.json'), JSON.stringify({ formatVersion: 1, components }, null, 2) + '\n');
      writeFileSync(join(stage, 'instance.cfg'), [
        'InstanceType=OneSix', 'ConfigVersion=1.3', 'name=Vanilla ' + pins.minecraft + ' (' + profile + ')',
        'OverrideJavaLocation=true', 'AutomaticJava=false', 'JavaPath=' + java,
        'OverrideMemory=true', 'MinMemAlloc=1024', 'MaxMemAlloc=4096',
        'OverrideJavaArgs=true', 'JvmArgs=-XX:+UseG1GC',
        'OverrideWindow=true', 'MinecraftWinWidth=1920', 'MinecraftWinHeight=1080'
      ].join('\n') + '\n');
      // Seed options only once. Missing/new option keys remain Minecraft defaults.
      writeFileSync(join(game, 'options.txt'), [
        'renderDistance:16', 'simulationDistance:8', 'maxFps:120', 'enableVsync:false',
        'entityDistanceScaling:1.0', 'fullscreen:false'
      ].join('\n') + '\n');
      writeFileSync(join(stage, 'play-manifest.json'), JSON.stringify({ signature, artifacts }, null, 2) + '\n', { mode: 0o600 });
      // Same-filesystem rename, never update a world or instance in place.
      if (existsSync(instance)) fail('Instance appeared during preparation; retry.');
      renameSync(stage, instance);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  directory(instance);
  verifyInstance(instance, signature);
  console.error('Minecraft ' + pins.minecraft + ' / ' + profile + ': ' + instance);
  if (mode === 'setup') console.error('Add your licensed Microsoft Minecraft account in Prism, then use make play.');
  const args = ['--dir', prismRoot];
  if (mode === 'launch') args.push('--launch', id);
  const child = spawn(prism, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: join(work, 'tmp') } });
  child.on('error', e => { console.error('play: ' + e.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1); });
}
main().catch(e => { console.error('play: ' + e.message); process.exitCode = 1; });
