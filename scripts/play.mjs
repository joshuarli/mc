import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const fail = (message) => { throw new Error(message); };
export const sha1Hex = (bytes) => createHash('sha1').update(bytes).digest('hex');
export const sha512Hex = (bytes) => createHash('sha512').update(bytes).digest('hex');

const LOCK_KEYS = ['lockFormat', 'minecraft', 'minecraftManifestSha1', 'fabricLoader',
  'settingsRevision', 'settings', 'mods', 'optionalMods', 'profiles'];
const SETTING_KEYS = ['heapMinMiB', 'heapMaxMiB', 'gc', 'windowWidth', 'windowHeight', 'options'];
const OPTION_KEYS = ['renderDistance', 'simulationDistance', 'maxFps', 'enableVsync',
  'entityDistanceScaling', 'fullscreen'];
const ENTRY_KEYS = ['id', 'projectId', 'version', 'filename', 'url', 'size', 'sha1', 'sha512', 'requires'];

function exactKeys(value, keys, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail(label + ' must be an object');
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    fail(label + ' has unexpected fields: ' + actual.join(','));
}

function validateEntry(entry, slug) {
  exactKeys(entry, ENTRY_KEYS, 'mod ' + slug);
  if (!/^[A-Za-z0-9]+$/.test(entry.id) || !/^[A-Za-z0-9]+$/.test(entry.projectId))
    fail('Malformed Modrinth ids for ' + slug);
  if (typeof entry.version !== 'string' || entry.version.length === 0 || entry.version.length > 64)
    fail('Malformed version for ' + slug);
  if (!/^[A-Za-z0-9_.+-]+\.jar$/.test(entry.filename) || basename(entry.filename) !== entry.filename)
    fail('Unsafe filename for ' + slug);
  const url = new URL(entry.url);
  if (url.protocol !== 'https:' || url.origin !== 'https://cdn.modrinth.com' ||
      !url.pathname.startsWith('/data/' + entry.projectId + '/versions/' + entry.id + '/'))
    fail('Artifact URL does not match pinned ids for ' + slug);
  if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > 128 * 1024 * 1024)
    fail('Unsafe size for ' + slug);
  if (!/^[a-f0-9]{40}$/.test(entry.sha1) || !/^[a-f0-9]{128}$/.test(entry.sha512))
    fail('Malformed hashes for ' + slug);
  if (!Array.isArray(entry.requires) || entry.requires.some(r => typeof r !== 'string'))
    fail('Malformed requires for ' + slug);
}

export function validateLock(lock) {
  exactKeys(lock, LOCK_KEYS, 'play.lock.json');
  if (lock.lockFormat !== 2) fail('Unsupported play lock format: ' + lock.lockFormat);
  if (!/^\d+\.\d+\.\d+$/.test(lock.minecraft)) fail('Malformed Minecraft version in lock');
  if (!/^[a-f0-9]{40}$/.test(lock.minecraftManifestSha1)) fail('Malformed Minecraft manifest hash in lock');
  if (!/^\d+\.\d+\.\d+$/.test(lock.fabricLoader)) fail('Malformed Fabric Loader version in lock');
  if (!Number.isSafeInteger(lock.settingsRevision) || lock.settingsRevision < 1)
    fail('Malformed settingsRevision in lock');
  exactKeys(lock.settings, SETTING_KEYS, 'lock settings');
  const s = lock.settings;
  if (!Number.isSafeInteger(s.heapMinMiB) || !Number.isSafeInteger(s.heapMaxMiB) ||
      s.heapMinMiB < 256 || s.heapMaxMiB > 32768 || s.heapMinMiB > s.heapMaxMiB)
    fail('Malformed heap settings in lock');
  if (!['g1', 'zgc'].includes(s.gc)) fail('Unknown GC in lock: ' + s.gc);
  if (!Number.isSafeInteger(s.windowWidth) || !Number.isSafeInteger(s.windowHeight) ||
      s.windowWidth < 640 || s.windowHeight < 480 ||
      s.windowWidth > 7680 || s.windowHeight > 4320)
    fail('Malformed window settings in lock');
  exactKeys(s.options, OPTION_KEYS, 'lock options');
  const o = s.options;
  if (!Number.isSafeInteger(o.renderDistance) || o.renderDistance < 2 || o.renderDistance > 32 ||
      !Number.isSafeInteger(o.simulationDistance) || o.simulationDistance < 2 || o.simulationDistance > 32 ||
      !Number.isSafeInteger(o.maxFps) || o.maxFps < 10 || o.maxFps > 1000 ||
      typeof o.enableVsync !== 'boolean' || typeof o.fullscreen !== 'boolean' ||
      typeof o.entityDistanceScaling !== 'number' ||
      o.entityDistanceScaling < 0.5 || o.entityDistanceScaling > 5)
    fail('Malformed option values in lock');
  for (const group of ['mods', 'optionalMods']) {
    if (lock[group] === null || typeof lock[group] !== 'object' || Array.isArray(lock[group]))
      fail('Lock group must be an object: ' + group);
    for (const [slug, entry] of Object.entries(lock[group])) validateEntry(entry, slug);
  }
  const known = new Set([...Object.keys(lock.mods), ...Object.keys(lock.optionalMods)]);
  const filenames = new Set();
  for (const [slug, entry] of Object.entries({ ...lock.mods, ...lock.optionalMods })) {
    if (filenames.has(entry.filename)) fail('Duplicate artifact filename in lock: ' + entry.filename);
    filenames.add(entry.filename);
    for (const req of entry.requires)
      if (!known.has(req)) fail('Mod ' + slug + ' requires unknown mod ' + req);
  }
  if (lock.profiles === null || typeof lock.profiles !== 'object' || Array.isArray(lock.profiles) ||
      Object.keys(lock.profiles).length === 0)
    fail('Lock profiles must be a nonempty object');
  for (const [profile, slugs] of Object.entries(lock.profiles)) {
    if (!Array.isArray(slugs) || slugs.some(x => typeof x !== 'string'))
      fail('Malformed profile ' + profile);
    for (const slug of slugs)
      if (!Object.hasOwn(lock.mods, slug)) fail('Profile ' + profile + ' uses unpinned mod ' + slug);
  }
  return lock;
}

export function artifactsForProfile(lock, profile, extraSlugs = []) {
  if (!Object.hasOwn(lock.profiles, profile)) fail('Unknown play profile: ' + profile);
  const slugs = [...lock.profiles[profile]];
  for (const slug of extraSlugs) {
    if (!Object.hasOwn(lock.optionalMods, slug)) fail('Unknown optional mod: ' + slug);
    if (!slugs.includes(slug)) slugs.push(slug);
  }
  const selected = new Set(slugs);
  const artifacts = slugs.map(slug => ({ slug, ...(lock.mods[slug] ?? lock.optionalMods[slug]) }));
  for (const a of artifacts)
    for (const req of a.requires)
      if (!selected.has(req)) fail('Unpinned required dependency ' + req + ' for ' + a.slug);
  return artifacts;
}

export function instanceId(lock, profile) {
  return 'play-' + lock.minecraft + '-' + profile + '-s' + lock.settingsRevision;
}

export function signatureFor(lock, artifacts) {
  const canonical = {
    minecraft: lock.minecraft,
    fabricLoader: artifacts.length > 0 ? lock.fabricLoader : null,
    settings: lock.settings,
    artifacts: artifacts.map(a => ({ slug: a.slug, id: a.id, filename: a.filename,
      size: a.size, sha1: a.sha1, sha512: a.sha512 })).sort((x, y) => x.slug.localeCompare(y.slug))
  };
  return sha512Hex(Buffer.from(JSON.stringify(canonical), 'utf8'));
}

export function verifyBytes(bytes, entry) {
  return bytes.length === entry.size && sha1Hex(bytes) === entry.sha1 && sha512Hex(bytes) === entry.sha512;
}

export function jvmArgsFor(settings) {
  return settings.gc === 'zgc' ? '-XX:+UseZGC' : '-XX:+UseG1GC';
}

export function offlineProfileUuid(name) {
  const digest = Buffer.from(createHash('md5').update('OfflinePlayer:' + name, 'utf8').digest());
  digest[6] = (digest[6] & 0x0f) | 0x30;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.toString('hex');
  return '{' + hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) +
    '-' + hex.slice(16, 20) + '-' + hex.slice(20) + '}';
}

export function offlineAccountJson(name, nowSeconds) {
  return JSON.stringify({
    formatVersion: 3,
    accounts: [{
      type: 'Offline',
      active: true,
      ygg: { token: '0', iat: nowSeconds, extra: { userName: name } },
      profile: {
        id: offlineProfileUuid(name), name,
        skin: { id: '', url: '', variant: '' }, capes: []
      },
      entitlement: { ownsMinecraft: true, canPlayMinecraft: true }
    }]
  }, null, 2) + '\n';
}

export function withWizardSkipSettings(cfgText) {
  const required = {
    Language: 'en_US', IgnoreJavaWizard: 'true', UserAskedAboutAutomaticJavaDownload: 'true'
  };
  const lines = cfgText.split('\n');
  let section = null;
  const seen = new Set();
  const out = [];
  let inserted = false;
  for (const line of lines) {
    const header = /^\[(.+)\]\s*$/.exec(line);
    if (header) {
      if (section === 'General' && !inserted) {
        for (const [k, v] of Object.entries(required))
          if (!seen.has(k)) out.push(k + '=' + v);
        inserted = true;
      }
      section = header[1];
      out.push(line);
      continue;
    }
    const kv = /^([^=;#\s][^=]*)=/.exec(line);
    if (kv && section === 'General') {
      const key = kv[1].trim();
      if (Object.hasOwn(required, key)) {
        const value = line.slice(line.indexOf('=') + 1).trim();
        if ((key === 'Language' && value !== '') || value === required[key]) {
          seen.add(key);
          out.push(line);
          continue;
        }
        seen.add(key);
        out.push(key + '=' + required[key]);
        continue;
      }
    }
    out.push(line);
  }
  if (section === 'General' && !inserted) {
    for (const [k, v] of Object.entries(required))
      if (!seen.has(k)) out.push(k + '=' + v);
    inserted = true;
  }
  let result = out.join('\n');
  if (!inserted) {
    if (!result.endsWith('\n')) result += '\n';
    result += '[General]\n' + Object.entries(required).map(([k, v]) => k + '=' + v).join('\n') + '\n';
  }
  return result;
}

export function optionsText(options) {
  return OPTION_KEYS.map(k => {
    const v = options[k];
    return k + ':' + (typeof v === 'boolean' ? String(v) : String(v));
  }).join('\n') + '\n';
}

export function instanceConfigText(lock, javaPath) {
  const s = lock.settings;
  return [
    'InstanceType=OneSix', 'ConfigVersion=1.3', 'name=Vanilla ' + lock.minecraft,
    'OverrideJavaLocation=true', 'AutomaticJava=false', 'JavaPath=' + javaPath,
    'OverrideMemory=true', 'MinMemAlloc=' + s.heapMinMiB, 'MaxMemAlloc=' + s.heapMaxMiB,
    'OverrideJavaArgs=true', 'JvmArgs=' + jvmArgsFor(s),
    'OverrideWindow=true', 'MinecraftWinWidth=' + s.windowWidth, 'MinecraftWinHeight=' + s.windowHeight
  ].join('\n') + '\n';
}

const root = fileURLToPath(new URL('../', import.meta.url));
const userAgent = 'joshuarli-mc-play/1.0 (https://github.com/joshuarli/mc)';

export function cleanStaleStages(playDir) {
  if (!existsSync(playDir)) return;
  for (const name of readdirSync(playDir)) {
    if (!name.startsWith('.stage-')) continue;
    const path = join(playDir, name);
    const st = lstatSync(path);
    if (st.isDirectory() && !st.isSymbolicLink())
      rmSync(path, { recursive: true, force: true });
  }
}

function directory(path) {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink()) fail('Not a real directory: ' + path);
}

async function download(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(120000)
  });
  if (!response.ok) fail('HTTP ' + response.status + ': ' + url);
  const final = new URL(response.url);
  if (final.protocol !== 'https:' || final.hostname !== new URL(url).hostname)
    fail('Unexpected download redirect: ' + response.url);
  return Buffer.from(await response.arrayBuffer());
}

function verifyInstance(instance, signature, artifacts) {
  const manifest = JSON.parse(readFileSync(join(instance, 'play-manifest.json'), 'utf8'));
  if (manifest.signature !== signature)
    fail('Client pins changed; create a new instance or migrate explicitly.');
  const mods = join(instance, '.minecraft', 'mods');
  directory(mods);
  const expected = artifacts.map(a => a.filename).sort();
  const actual = readdirSync(mods).filter(n => n.endsWith('.jar')).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) fail('Managed mod set changed: ' + mods);
  for (const item of artifacts) {
    const bytes = readFileSync(join(mods, item.filename));
    if (!verifyBytes(bytes, item)) fail('Modified or corrupt mod: ' + join(mods, item.filename));
  }
}

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    fail('Run on native macOS arm64 (not Rosetta).');
  const lock = validateLock(JSON.parse(readFileSync(join(root, 'play.lock.json'), 'utf8')));
  const [profile = 'metal', mode = 'launch'] = process.argv.slice(2);
  if (!Object.hasOwn(lock.profiles, profile) || !['launch', 'setup'].includes(mode))
    fail('Usage: node scripts/play.mjs [' + Object.keys(lock.profiles).join('|') + '] [launch|setup]');
  const extraSlugs = (process.env.PLAY_EXTRA_MODS ?? '').split(',').map(x => x.trim()).filter(Boolean);
  const artifacts = artifactsForProfile(lock, profile, extraSlugs);
  const offlineName = process.env.PLAY_OFFLINE || null;
  if (offlineName && !/^[A-Za-z0-9_]{3,16}$/.test(offlineName))
    fail('PLAY_OFFLINE must be a 3-16 character player name');
  const worldName = process.env.PLAY_WORLD || null;
  if (worldName && !/^[A-Za-z0-9_.-]+$/.test(worldName))
    fail('PLAY_WORLD must be a plain world folder name');
  const prism = process.env.PRISM_LAUNCHER || [
    '/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher',
    join(homedir(), 'Applications/Prism Launcher.app/Contents/MacOS/prismlauncher')
  ].find(existsSync);
  if (!prism || !existsSync(prism))
    fail('Install native Prism Launcher from https://prismlauncher.org/download/macos/ (no Homebrew required), or set PRISM_LAUNCHER.');
  const java = execFileSync(join(root, 'arena'), ['java-path'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  if (!java || /[\r\n\\,;]/.test(java)) fail('Unsupported Java path for Prism INI: ' + java);
  const work = join(root, '.work');
  directory(work);
  const tmp = join(work, 'tmp');
  directory(tmp);
  const play = join(work, 'play');
  directory(play);
  const prismRoot = join(play, 'prism');
  directory(prismRoot);
  const instances = join(prismRoot, 'instances');
  directory(instances);
  const id = instanceId(lock, profile);
  const instance = join(instances, id);
  const signature = signatureFor(lock, artifacts);
  if (!existsSync(instance)) {
    cleanStaleStages(play);
    const stage = mkdtempSync(join(play, '.stage-'));
    try {
      const game = join(stage, '.minecraft');
      directory(game);
      const mods = join(game, 'mods');
      directory(mods);
      for (const a of artifacts) {
        const bytes = await download(a.url);
        if (!verifyBytes(bytes, a)) fail('Download hash mismatch: ' + a.filename);
        writeFileSync(join(mods, a.filename), bytes, { flag: 'wx', mode: 0o600 });
      }
      const components = [{ uid: 'net.minecraft', version: lock.minecraft, important: true }];
      if (artifacts.length > 0)
        components.push({ uid: 'net.fabricmc.fabric-loader', version: lock.fabricLoader });
      writeFileSync(join(stage, 'mmc-pack.json'),
        JSON.stringify({ formatVersion: 1, components }, null, 2) + '\n');
      writeFileSync(join(stage, 'instance.cfg'), instanceConfigText(lock, java));
      writeFileSync(join(game, 'options.txt'), optionsText(lock.settings.options));
      writeFileSync(join(stage, 'play-manifest.json'),
        JSON.stringify({ signature, artifacts }, null, 2) + '\n', { mode: 0o600 });
      if (existsSync(instance)) fail('Instance appeared during preparation; retry.');
      renameSync(stage, instance);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  directory(instance);
  verifyInstance(instance, signature, artifacts);
  const cfgPath = join(prismRoot, 'prismlauncher.cfg');
  const cfgText = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '[General]\n';
  const newCfgText = withWizardSkipSettings(cfgText);
  if (newCfgText !== cfgText) writeFileSync(cfgPath, newCfgText, { mode: 0o600 });
  if (offlineName) {
    const accountsPath = join(prismRoot, 'accounts.json');
    if (!existsSync(accountsPath))
      writeFileSync(accountsPath,
        offlineAccountJson(offlineName, Math.floor(Date.now() / 1000)), { flag: 'wx', mode: 0o600 });
    else {
      const existing = JSON.parse(readFileSync(accountsPath, 'utf8'));
      if (existing.formatVersion !== 3 || !Array.isArray(existing.accounts))
        fail('Existing Prism accounts.json has an unsupported format; refusing to modify it');
    }
  }
  console.error('Minecraft ' + lock.minecraft + ' / ' + profile + ': ' + instance);
  if (mode === 'setup')
    console.error('Add your licensed Microsoft Minecraft account in Prism, then use make play.');
  const args = ['--dir', prismRoot];
  if (mode === 'launch') {
    args.push('--launch', id);
    if (offlineName) args.push('--offline', offlineName);
    if (worldName) args.push('--world', worldName);
  }
  const child = spawn(prism, args, { stdio: 'inherit', env: { ...process.env, TMPDIR: tmp } });
  child.on('error', e => { console.error('play: ' + e.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1); });
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly)
  main().catch(e => { console.error('play: ' + e.message); process.exitCode = 1; });
