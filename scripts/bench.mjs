import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { artifactsForProfile, sha1Hex, sha512Hex, validateLock, verifyBytes } from './play.mjs';

export const fail = (message) => { throw new Error(message); };

const SERVER_JAR = {
  sha1: '20079a472e74225dc17f924ae69eb7710b372f58',
  size: 64187408,
  url: 'https://piston-data.mojang.com/v1/objects/20079a472e74225dc17f924ae69eb7710b372f58/server.jar'
};
const BENCH_SEED = '-4953692208966999560';
const PM_TAG = 'v1.3.2';
const root = fileURLToPath(new URL('../', import.meta.url));
const userAgent = 'joshuarli-mc-play/1.0 (https://github.com/joshuarli/mc)';

export function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

export function summarizeFrameDeltas(nsDeltas) {
  if (!nsDeltas || nsDeltas.length === 0) return null;
  const ms = nsDeltas.map(ns => ns / 1e6).sort((a, b) => a - b);
  const totalNs = nsDeltas.reduce((a, b) => a + b, 0);
  const worstCount = Math.max(1, Math.floor(ms.length * 0.01));
  const worstMeanMs = ms.slice(-worstCount).reduce((a, b) => a + b, 0) / worstCount;
  return {
    frames: ms.length,
    avgFps: +(1000 / (totalNs / ms.length / 1e6)).toFixed(2),
    medianMs: +percentile(ms, 50).toFixed(3),
    p95Ms: +percentile(ms, 95).toFixed(3),
    p99Ms: +percentile(ms, 99).toFixed(3),
    onePctLowFps: +(1000 / worstMeanMs).toFixed(2),
    worstMs: +ms[ms.length - 1].toFixed(3)
  };
}

export function parseRecorderCsv(text) {
  const frameDeltas = [];
  const tickDeltas = [];
  let section = null;
  let heapUsedBytes = null;
  let scene = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('# scene=')) {
      const m = /scene=(\S+).*heapUsedBytes=(\d+)/.exec(line);
      if (m) { scene = m[1]; heapUsedBytes = Number(m[2]); }
      continue;
    }
    if (line === '# frame_delta_ns') { section = frameDeltas; continue; }
    if (line === '# tick_delta_ns') { section = tickDeltas; continue; }
    if (section && line.trim() !== '') {
      const value = Number(line.trim());
      if (Number.isFinite(value) && value > 0) section.push(value);
    }
  }
  return { scene, heapUsedBytes, frameDeltas, tickDeltas };
}

export function parsePmBench(text) {
  const get = (re) => { const m = re.exec(text); return m ? m[1] : null; };
  return {
    backend: get(/^Backend: (.+)$/m),
    resolution: get(/^Resolution: (.+)$/m),
    frames: get(/^Frames: (\d+) in/m),
    avgFps: get(/^Average FPS: ([\d.]+)$/m),
    medianMs: get(/^Median frame ms: ([\d.]+)$/m),
    onePctLowFps: get(/^1% low FPS: ([\d.]+)$/m),
    pointOnePctLowFps: get(/^0\.1% low FPS: ([\d.]+)$/m),
    worstMs: get(/^Worst frame ms: ([\d.]+)$/m),
    invalid: text.startsWith('INVALID') ? text.split('\n')[0] : null
  };
}

function directory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink()) fail('Not a real directory: ' + path);
}

async function download(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(300000)
  });
  if (!response.ok) fail('HTTP ' + response.status + ': ' + url);
  const final = new URL(response.url);
  if (final.protocol !== 'https:' || final.hostname !== new URL(url).hostname)
    fail('Unexpected download redirect: ' + response.url);
  return Buffer.from(await response.arrayBuffer());
}

function javaHome() {
  const java = execFileSync(join(root, 'arena'), ['java-path'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  return dirname(dirname(java));
}

function prismBinary() {
  const prism = process.env.PRISM_LAUNCHER || [
    '/Applications/Prism Launcher.app/Contents/MacOS/prismlauncher',
    join(homedir(), 'Applications/Prism Launcher.app/Contents/MacOS/prismlauncher')
  ].find(existsSync);
  if (!prism || !existsSync(prism))
    fail('Install native Prism Launcher from https://prismlauncher.org/download/macos/ (no Homebrew required), or set PRISM_LAUNCHER.');
  return prism;
}

function parseArgs(argv) {
  const args = { mode: 'record', config: 'metal', runs: 3, scene: 'traverse',
    backend: 'default', seconds: 30, warmup: 10, extraMods: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) fail('Missing value for ' + a); return argv[++i]; };
    const num = (v, label) => { const n = Number(v); if (!Number.isFinite(n)) fail(label + ' must be a number'); return n; };
    switch (a) {
      case '--mode': args.mode = next(); break;
      case '--config': args.config = next(); break;
      case '--runs': args.runs = num(next(), '--runs'); break;
      case '--scene': args.scene = next(); break;
      case '--backend': args.backend = next(); break;
      case '--seconds': args.seconds = num(next(), '--seconds'); break;
      case '--warmup': args.warmup = num(next(), '--warmup'); break;
      case '--extra-mods': args.extraMods = next().split(',').map(x => x.trim()).filter(Boolean); break;
      case '--render-distance': args.renderDistance = num(next(), '--render-distance'); break;
      case '--sim-distance': args.simDistance = num(next(), '--sim-distance'); break;
      case '--heap-gib': args.heapGiB = num(next(), '--heap-gib'); break;
      case '--gc': args.gc = next(); break;
      case '--metal4': args.metal4 = next(); break;
      case '--render-scale': args.renderScale = num(next(), '--render-scale'); break;
      case '--upscaler': args.upscaler = next(); break;
      case '--terrain-lod': args.terrainLod = next(); break;
      case '--scale-auto': args.scaleAuto = next(); break;
      default: fail('Unknown bench argument: ' + a);
    }
  }
  if (!['record', 'pm-bench'].includes(args.mode)) fail('--mode must be record or pm-bench');
  if (!['traverse', 'stationary', 'entities', 'gen'].includes(args.scene))
    fail('--scene must be traverse, stationary, entities or gen');
  if (!['default', 'vulkan', 'opengl'].includes(args.backend))
    fail('--backend must be default, vulkan or opengl');
  if (!Number.isSafeInteger(args.runs) || args.runs < 1 || args.runs > 10)
    fail('--runs must be an integer in 1..10');
  if (args.metal4 !== undefined && !['on', 'off'].includes(args.metal4))
    fail('--metal4 must be on or off');
  if (args.terrainLod !== undefined && !['on', 'off'].includes(args.terrainLod))
    fail('--terrain-lod must be on or off');
  if (args.upscaler !== undefined && !['METALFX', 'BILINEAR', 'TEMPORAL'].includes(args.upscaler))
    fail('--upscaler must be METALFX, BILINEAR or TEMPORAL');
  if (args.gc !== undefined && !['g1', 'zgc'].includes(args.gc)) fail('--gc must be g1 or zgc');
  return args;
}

const benchRoot = join(root, '.work', 'play', 'bench');
const prismRoot = join(root, '.work', 'play', 'prism');
const worldsRoot = join(benchRoot, 'worlds');
const resultsRoot = join(benchRoot, 'results');

function runLogged(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: options.cwd,
      env: options.env ?? process.env });
    let output = '';
    child.stdout.on('data', d => { output += d; options.onLine?.(d.toString()); });
    child.stderr.on('data', d => { output += d; });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(command + ' ' + args.join(' ') + ' failed (' + code + '): ' + output.slice(-3000)));
    });
    options.stdin?.(child);
    if (options.timeoutMs)
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, options.timeoutMs);
  });
}

async function ensureServerJar() {
  const path = join(benchRoot, 'server.jar');
  if (existsSync(path)) {
    const bytes = readFileSync(path);
    if (bytes.length === SERVER_JAR.size && sha1Hex(bytes) === SERVER_JAR.sha1) return path;
    rmSync(path, { force: true });
  }
  directory(benchRoot);
  const bytes = await download(SERVER_JAR.url);
  if (bytes.length !== SERVER_JAR.size || sha1Hex(bytes) !== SERVER_JAR.sha1)
    fail('Server jar hash mismatch');
  writeFileSync(path, bytes, { mode: 0o600 });
  return path;
}

async function generateWorld(name, extraCommands) {
  const master = join(worldsRoot, name);
  if (existsSync(join(master, 'level.dat'))) return master;
  const serverJar = await ensureServerJar();
  const genDir = join(benchRoot, 'gen-' + name);
  directory(worldsRoot);
  if (!existsSync(genDir)) {
    directory(genDir);
    writeFileSync(join(genDir, 'eula.txt'), 'eula=true\n');
    writeFileSync(join(genDir, 'server.properties'), [
      'level-seed=' + BENCH_SEED, 'online-mode=false', 'difficulty=peaceful',
      'spawn-protection=0', 'gamemode=survival', 'view-distance=10',
      'simulation-distance=8', 'max-players=1', 'server-port=25599', ''
    ].join('\n'));
  }
  const java = join(javaHome(), 'bin', 'java');
  await new Promise((resolve, reject) => {
    const child = spawn(java, ['-Xmx2G', '-jar', serverJar, 'nogui'], { cwd: genDir, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    let done = false;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error('World generation timed out for ' + name)); }, 300000);
    child.stdout.on('data', d => {
      buffer += d.toString();
      if (!done && buffer.includes('Done (')) {
        done = true;
        const finish = () => {
          for (const cmd of extraCommands) child.stdin.write(cmd + '\n');
          if (name === 'BenchWorld') child.stdin.write('forceload remove all\n');
          child.stdin.write('stop\n');
        };
        if (name === 'BenchWorld') {
          child.stdin.write('forceload add -272 -272 272 272\n');
          setTimeout(finish, 90000);
        } else {
          finish();
        }
      }
    });
    child.stderr.on('data', d => { buffer += d.toString(); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('exit', code => {
      clearTimeout(timer);
      if (code === 0 && done) resolve();
      else reject(new Error('Server generation failed (' + code + ') for ' + name + ': ' + buffer.slice(-2000)));
    });
  });
  const generated = join(genDir, 'world');
  if (!existsSync(join(generated, 'level.dat'))) fail('Generated world missing level.dat for ' + name);
  const staging = join(worldsRoot, '.staging-' + name);
  rmSync(staging, { recursive: true, force: true });
  directory(staging);
  for (const entry of readdirSync(generated)) {
    if (entry === 'session.lock') continue;
    execFileSync('cp', ['-R', join(generated, entry), join(staging, entry)]);
  }
  rmSync(master, { recursive: true, force: true });
  execFileSync('mv', [staging, master]);
  return master;
}

async function ensureWorlds(scene) {
  await generateWorld('BenchWorld', ['time set day', 'weather clear']);
  if (scene === 'entities') {
    const commands = ['time set day', 'weather clear', 'difficulty normal'];
    commands.push('fill 14 119 14 34 119 34 minecraft:stone_bricks');
    commands.push('fill 14 120 14 34 120 34 minecraft:stone_bricks');
    for (const [x1, z1, x2, z2] of [[14, 14, 34, 14], [14, 34, 34, 34], [14, 14, 14, 34], [34, 14, 34, 34]])
      commands.push(`fill ${x1} 121 ${z1} ${x2} 121 ${z2} minecraft:oak_fence`);
    for (let x = 18; x <= 30; x += 2) {
      commands.push(`setblock ${x} 121 19 minecraft:sticky_piston[facing=up]`);
      commands.push(`setblock ${x} 122 19 minecraft:slime_block`);
    }
    commands.push('fill 18 121 20 30 121 20 minecraft:redstone_wire');
    commands.push('setblock 20 122 20 minecraft:command_block[facing=down]{Command:"setblock 24 121 20 minecraft:redstone_block",auto:1}');
    commands.push('setblock 28 122 20 minecraft:command_block[facing=down]{Command:"setblock 24 121 20 minecraft:air",auto:1}');
    for (let i = 0; i < 240; i++) commands.push('summon minecraft:cow 24 130 24');
    await generateWorld('LoadWorld', commands);
  }
}

function gradleBuild(projectDir) {
  const env = { ...process.env, JAVA_HOME: javaHome(), TMPDIR: join(root, '.work', 'tmp') };
  directory(join(root, '.work', 'tmp'));
  return runLogged(join(projectDir, 'gradlew'), ['build', '--console=plain', '-q'],
    { cwd: projectDir, env, timeoutMs: 600000 });
}

async function ensureRecorderJar() {
  const project = join(root, 'scripts', 'bench-recorder');
  const jar = join(project, 'build', 'libs', 'bench-recorder-1.0.0.jar');
  if (!existsSync(jar)) await gradleBuild(project);
  if (!existsSync(jar)) fail('Recorder jar missing after build');
  return jar;
}

async function ensurePmBenchJar(lock) {
  const src = join(benchRoot, 'pure-metal-src');
  const jar = join(src, 'build', 'libs', 'pure-metal-1.3.2-benchmark.jar');
  if (existsSync(jar)) return jar;
  if (!existsSync(join(src, 'build.gradle'))) {
    directory(src);
    await runLogged('git', ['clone', '--depth', '1', '--branch', PM_TAG,
      'https://github.com/imCinq/pure-metal', src], { timeoutMs: 300000 });
  }
  const env = { ...process.env, JAVA_HOME: javaHome(), TMPDIR: join(root, '.work', 'tmp') };
  await runLogged(join(src, 'gradlew'), ['benchmarkJar', '--console=plain', '-q'],
    { cwd: src, env, timeoutMs: 600000 });
  if (!existsSync(jar)) fail('Pure Metal benchmark jar missing after build');
  return jar;
}

function variantSpec(lock, args) {
  return {
    mode: args.mode,
    config: args.config,
    backend: args.backend,
    extraMods: [...args.extraMods].sort(),
    renderDistance: args.renderDistance ?? lock.settings.options.renderDistance,
    simulationDistance: args.simDistance ?? lock.settings.options.simulationDistance,
    heapGiB: args.heapGiB ?? (lock.settings.heapMaxMiB / 1024),
    gc: args.gc ?? lock.settings.gc,
    metal4: args.metal4 ?? null,
    renderScale: args.renderScale ?? null,
    upscaler: args.upscaler ?? null,
    terrainLod: args.terrainLod ?? null,
    scaleAuto: args.scaleAuto ?? null
  };
}

async function obtainArtifact(lock, artifact) {
  const profileInstance = join(prismRoot, 'instances',
    'play-' + lock.minecraft + '-metal-s' + lock.settingsRevision);
  const cached = join(profileInstance, '.minecraft', 'mods', artifact.filename);
  if (existsSync(cached) && verifyBytes(readFileSync(cached), artifact)) return cached;
  const bytes = await download(artifact.url);
  if (!verifyBytes(bytes, artifact)) fail('Download hash mismatch: ' + artifact.filename);
  directory(join(benchRoot, 'artifact-cache'));
  const path = join(benchRoot, 'artifact-cache', artifact.filename);
  writeFileSync(path, bytes, { mode: 0o600 });
  return path;
}

async function prepareInstance(lock, args, spec) {
  const hash = sha512Hex(Buffer.from(JSON.stringify(spec), 'utf8')).slice(0, 8);
  const id = 'bench-' + args.config + '-' + hash;
  const instance = join(prismRoot, 'instances', id);
  const game = join(instance, '.minecraft');
  const modsDir = join(game, 'mods');
  if (existsSync(join(instance, 'mmc-pack.json'))) return { id, instance, game };
  rmSync(instance, { recursive: true, force: true });

  try {
    return await prepareInstanceFresh(lock, args, spec, id, instance, game, modsDir);
  } catch (e) {
    rmSync(instance, { recursive: true, force: true });
    throw e;
  }
}

async function prepareInstanceFresh(lock, args, spec, id, instance, game, modsDir) {
  let artifacts = artifactsForProfile(lock, args.config, args.extraMods);
  if (args.mode === 'record' && !artifacts.some(a => a.slug === 'fabric-api'))
    artifacts = [{ slug: 'fabric-api', ...lock.mods['fabric-api'] }, ...artifacts];
  directory(modsDir);
  const benchJar = args.mode === 'pm-bench' ? await ensurePmBenchJar(lock) : null;
  const recorderJar = args.mode === 'record' ? await ensureRecorderJar() : null;
  for (const artifact of artifacts) {
    if (args.mode === 'pm-bench' && artifact.slug === 'pure-metal') {
      copyFileSync(benchJar, join(modsDir, 'pure-metal-1.3.2-benchmark.jar'));
      continue;
    }
    copyFileSync(await obtainArtifact(lock, artifact), join(modsDir, artifact.filename));
  }
  if (recorderJar) copyFileSync(recorderJar, join(modsDir, 'bench-recorder-1.0.0.jar'));
  const components = [{ uid: 'net.minecraft', version: lock.minecraft, important: true }];
  if (artifacts.length > 0)
    components.push({ uid: 'net.fabricmc.fabric-loader', version: lock.fabricLoader });
  writeFileSync(join(instance, 'mmc-pack.json'),
    JSON.stringify({ formatVersion: 1, components }, null, 2) + '\n');
  directory(join(game, 'config'));
  return { id, instance, game };
}

function writeBenchInstanceFiles(prepared, lock, args, spec, outCsvPath) {
  const { instance, game } = prepared;
  const java = join(javaHome(), 'bin', 'java');
  const heapMiB = Math.round(spec.heapGiB * 1024);
  const gcFlag = spec.gc === 'zgc' ? '-XX:+UseZGC' : '-XX:+UseG1GC';
  const benchProps = args.mode === 'record'
    ? ` -Dbench.out=${outCsvPath} -Dbench.scene=${args.scene} -Dbench.seconds=${args.seconds} -Dbench.warmup=${args.warmup}`
    : '';
  writeFileSync(join(instance, 'instance.cfg'), [
    'InstanceType=OneSix', 'ConfigVersion=1.3', 'name=Bench ' + args.config + ' ' + args.mode,
    'OverrideJavaLocation=true', 'AutomaticJava=false', 'JavaPath=' + java,
    'OverrideMemory=true', 'MinMemAlloc=1024', 'MaxMemAlloc=' + heapMiB,
    'OverrideJavaArgs=true', 'JvmArgs=' + gcFlag + benchProps,
    'OverrideWindow=true', 'MinecraftWinWidth=1920', 'MinecraftWinHeight=1080', ''
  ].join('\n'));
  const optionLines = [
    'renderDistance:' + spec.renderDistance,
    'simulationDistance:' + spec.simulationDistance,
    'maxFps:' + (args.mode === 'record' ? 261 : lock.settings.options.maxFps),
    'enableVsync:false',
    'entityDistanceScaling:' + lock.settings.options.entityDistanceScaling,
    'fullscreen:true',
    'pauseOnLostFocus:false',
    'preferredGraphicsBackend:"' + spec.backend + '"'
  ];
  writeFileSync(join(game, 'options.txt'), optionLines.join('\n') + '\n');
  const pmLines = [];
  if (spec.metal4) pmLines.push('metal4=' + (spec.metal4 === 'on' ? 'true' : 'false'));
  if (spec.renderScale !== null) pmLines.push('renderScale=' + spec.renderScale);
  if (spec.upscaler) pmLines.push('upscaler=' + spec.upscaler);
  if (spec.scaleAuto) pmLines.push('renderScaleAuto=' + (spec.scaleAuto === 'on' ? 'true' : 'false'));
  if (spec.terrainLod) pmLines.push('terrainLod=' + (spec.terrainLod === 'on' ? 'true' : 'false'));
  const pmPath = join(game, 'config', 'puremetal.properties');
  if (pmLines.length > 0) writeFileSync(pmPath, pmLines.join('\n') + '\n');
  else if (existsSync(pmPath)) rmSync(pmPath, { force: true });
}

function resetWorld(prepared, worldName) {
  const target = join(prepared.game, 'saves', worldName);
  rmSync(target, { recursive: true, force: true });
  directory(join(prepared.game, 'saves'));
  execFileSync('cp', ['-R', join(worldsRoot, worldName), target]);
  rmSync(join(target, 'session.lock'), { force: true });
}

function acPower() {
  try {
    return execFileSync('pmset', ['-g', 'ps'], { encoding: 'utf8' }).includes('AC Power');
  } catch { return null; }
}

async function runOnce(prepared, args, spec, runIndex, sessionDir) {
  const worldName = args.scene === 'entities' && args.mode === 'record' ? 'LoadWorld' : 'BenchWorld';
  resetWorld(prepared, worldName);
  const outCsv = join(sessionDir, `run-${runIndex + 1}.csv`);
  writeBenchInstanceFiles(prepared, currentLock, args, spec, outCsv);
  const logPath = join(sessionDir, `run-${runIndex + 1}.log`);
  rmSync(join(prepared.game, 'puremetal-benchmark.txt'), { force: true });
  const timeoutMs = args.mode === 'pm-bench' ? 420000 : (180 + args.warmup + args.seconds + 120) * 1000;
  const started = Date.now();
  await new Promise((resolve, reject) => {
    const child = spawn(prismBinary(), ['--dir', prismRoot, '--launch', prepared.id, '--world', worldName],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: true,
        env: { ...process.env, TMPDIR: join(root, '.work', 'tmp') } });
    const logStream = [];
    child.stdout.on('data', d => logStream.push(d));
    child.stderr.on('data', d => logStream.push(d));
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 10000);
    }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('exit', code => {
      clearTimeout(timer);
      writeFileSync(logPath, Buffer.concat(logStream));
      if (args.mode === 'pm-bench' || code === 0 || existsSync(outCsv)) resolve();
      else reject(new Error('Bench launch failed (' + code + '), see ' + logPath));
    });
  });
  const wallSeconds = Math.round((Date.now() - started) / 1000);
  const meta = { run: runIndex + 1, mode: args.mode, config: args.config, scene: args.scene,
    spec, world: worldName, wallSeconds, acPower: acPower(), timeoutMs };
  if (args.mode === 'pm-bench') {
    const benchTxt = join(prepared.game, 'puremetal-benchmark.txt');
    if (!existsSync(benchTxt)) fail('pm-bench run produced no result file; see ' + logPath);
    const parsed = parsePmBench(readFileSync(benchTxt, 'utf8'));
    if (parsed.invalid) fail('pm-bench invalid: ' + parsed.invalid);
    const result = { ...meta, csv: null,
      avgFps: Number(parsed.avgFps), onePctLowFps: Number(parsed.onePctLowFps),
      medianMs: Number(parsed.medianMs), worstMs: Number(parsed.worstMs),
      frames: Number(parsed.frames), resolution: parsed.resolution, backend: parsed.backend };
    return result;
  }
  if (!existsSync(outCsv)) fail('Recorder run produced no CSV; see ' + logPath);
  const parsed = parseRecorderCsv(readFileSync(outCsv, 'utf8'));
  const frames = summarizeFrameDeltas(parsed.frameDeltas);
  if (!frames) fail('Recorder CSV has no frames; see ' + logPath);
  const ticksMs = parsed.tickDeltas.map(ns => ns / 1e6).sort((a, b) => a - b);
  return { ...meta, csv: basename(outCsv), scene: parsed.scene,
    heapUsedMiB: parsed.heapUsedBytes ? Math.round(parsed.heapUsedBytes / 1048576) : null,
    avgFps: frames.avgFps, onePctLowFps: frames.onePctLowFps, medianMs: frames.medianMs,
    p95Ms: frames.p95Ms, p99Ms: frames.p99Ms, worstMs: frames.worstMs, frames: frames.frames,
    tickP95Ms: ticksMs.length ? +percentile(ticksMs, 95).toFixed(3) : null,
    tickMedianMs: ticksMs.length ? +percentile(ticksMs, 50).toFixed(3) : null };
}

let currentLock = null;

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    fail('Run on native macOS arm64 (not Rosetta).');
  const args = parseArgs(process.argv.slice(2));
  const lock = validateLock(JSON.parse(readFileSync(join(root, 'play.lock.json'), 'utf8')));
  currentLock = lock;
  if (!Object.hasOwn(lock.profiles, args.config)) fail('Unknown bench config (play profile): ' + args.config);
  if (args.mode === 'pm-bench' && args.config !== 'metal' && args.config !== 'metal-only')
    fail('pm-bench mode requires the metal or metal-only config');
  const spec = variantSpec(lock, args);
  directory(resultsRoot);
  directory(join(root, '.work', 'tmp'));
  await ensureWorlds(args.scene);
  const prepared = await prepareInstance(lock, args, spec);
  const sessionDir = join(resultsRoot, new Date().toISOString().replace(/[:.]/g, '-'));
  directory(sessionDir);
  const results = [];
  for (let i = 0; i < args.runs; i++) {
    console.error(`bench ${args.mode} ${args.config} scene=${args.scene} backend=${args.backend} run ${i + 1}/${args.runs}`);
    const result = await runOnce(prepared, args, spec, i, sessionDir);
    results.push(result);
    console.log(JSON.stringify(result));
    if (i + 1 < args.runs) {
      console.error('cooling down 15s');
      await new Promise(r => setTimeout(r, 15000));
    }
  }
  const median = (key) => {
    const values = results.map(r => r[key]).filter(v => Number.isFinite(v)).sort((a, b) => a - b);
    return values.length ? values[Math.floor(values.length / 2)] : null;
  };
  const summary = { spec, resultsCount: results.length,
    medianAvgFps: median('avgFps'), medianOnePctLowFps: median('onePctLowFps'),
    medianP99Ms: median('p99Ms'), sessionDir };
  writeFileSync(join(sessionDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ summary }));
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly)
  main().catch(e => { console.error('bench: ' + e.message); process.exitCode = 1; });

