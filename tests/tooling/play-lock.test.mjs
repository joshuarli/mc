import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { artifactsForProfile, cleanStaleStages, instanceConfigText, instanceId, jvmArgsFor,
  offlineAccountJson, offlineProfileUuid, optionsText, sha1Hex, sha512Hex, signatureFor,
  validateLock, verifyBytes, withWizardSkipSettings } from "../../scripts/play.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const realLock = () => JSON.parse(readFileSync(join(root, "play.lock.json"), "utf8"));

function fixtureEntry(slug, bytes, requires = []) {
  return {
    id: "AbC123", projectId: "XyZ987", version: "1.0.0",
    filename: slug + "-1.0.0.jar",
    url: "https://cdn.modrinth.com/data/XyZ987/versions/AbC123/" + slug + "-1.0.0.jar",
    size: bytes.length, sha1: sha1Hex(bytes), sha512: sha512Hex(bytes), requires
  };
}

function fixtureLock() {
  const api = Buffer.from("fake fabric api jar bytes");
  const sodium = Buffer.from("fake sodium jar bytes");
  const lock = {
    lockFormat: 2,
    minecraft: "26.4.1",
    minecraftManifestSha1: "2e78ccd27d8b41f8450ba452a9d47689ee544578",
    fabricLoader: "0.20.1",
    settingsRevision: 3,
    settings: {
      heapMinMiB: 1024, heapMaxMiB: 4096, gc: "g1",
      windowWidth: 1920, windowHeight: 1080,
      options: { renderDistance: 16, simulationDistance: 8, maxFps: 120,
        enableVsync: false, entityDistanceScaling: 1, fullscreen: false }
    },
    mods: {
      "fabric-api": fixtureEntry("fabric-api", api),
      "sodium": fixtureEntry("sodium", sodium, ["fabric-api"])
    },
    optionalMods: {},
    profiles: { metal: ["fabric-api", "sodium"], vanilla: [] }
  };
  lock.mods.sodium.id = "AbC124";
  lock.mods.sodium.url = "https://cdn.modrinth.com/data/XyZ987/versions/AbC124/sodium-1.0.0.jar";
  return lock;
}

test("checked-in play lock validates and pure-metal 1.3.2 is pinned by exact id", () => {
  const lock = validateLock(realLock());
  assert.equal(lock.mods["pure-metal"].id, "CIg5cKgN");
  assert.equal(lock.mods["pure-metal"].version, "1.3.2");
  assert.equal(lock.minecraft, "26.4.1");
  assert.deepEqual(artifactsForProfile(lock, "metal").map(a => a.slug),
    ["fabric-api", "sodium", "lithium", "ferrite-core", "pure-metal"]);
  assert.deepEqual(artifactsForProfile(lock, "vanilla"), []);
});

test("lock validation rejects tampered urls, hashes, fields and settings", () => {
  const mutations = [
    lock => { lock.extra = true; },
    lock => { lock.mods.sodium.url = "https://evil.example/sodium.jar"; },
    lock => { lock.mods.sodium.url = "https://cdn.modrinth.com/data/other/versions/Q5eO2uNw/x.jar"; },
    lock => { lock.mods.sodium.sha512 = "zz"; },
    lock => { lock.mods.sodium.sha1 = "0".repeat(39); },
    lock => { lock.mods.sodium.size = 0; },
    lock => { lock.mods.sodium.filename = "../escape.jar"; },
    lock => { lock.mods.sodium.requires = ["missing-mod"]; },
    lock => { lock.settings.gc = "parallel"; },
    lock => { lock.settings.heapMaxMiB = 128; },
    lock => { lock.settings.options.renderDistance = 99; },
    lock => { lock.settings.options.unexpected = 1; },
    lock => { lock.profiles.metal = ["entityculling"]; },
    lock => { lock.lockFormat = 1; }
  ];
  for (const mutate of mutations) {
    const lock = fixtureLock();
    mutate(lock);
    assert.throws(() => validateLock(lock));
  }
});

test("duplicate artifact filenames across mods and optional mods are rejected", () => {
  const lock = fixtureLock();
  const dup = fixtureEntry("sodium", Buffer.from("other bytes"));
  dup.filename = lock.mods.sodium.filename;
  lock.optionalMods["sodium-copy"] = dup;
  assert.throws(() => validateLock(lock), /Duplicate artifact filename/);
});

test("profile artifacts enforce the requires closure of the lock", () => {
  const lock = fixtureLock();
  lock.profiles.broken = ["sodium"];
  assert.throws(() => artifactsForProfile(lock, "broken"), /fabric-api/);
  assert.throws(() => artifactsForProfile(lock, "nope"), /Unknown play profile/);
  assert.throws(() => artifactsForProfile(lock, "metal", ["nope"]), /Unknown optional mod/);
  const real = validateLock(realLock());
  const withOptional = artifactsForProfile(real, "metal", ["entityculling", "immediatelyfast"]);
  assert.equal(withOptional.length, 7);
  const ecOnly = { ...real, profiles: { broken: ["sodium"] } };
  assert.throws(() => artifactsForProfile(ecOnly, "broken", ["entityculling"]), /fabric-api/);
});

test("instance signature is stable for identical inputs and changes with any pin", () => {
  const lock = validateLock(fixtureLock());
  const a = artifactsForProfile(lock, "metal");
  const sig = signatureFor(lock, a);
  assert.equal(sig, signatureFor(lock, artifactsForProfile(lock, "metal")));
  const tampered = fixtureLock();
  tampered.mods.sodium.sha512 = "0".repeat(128);
  assert.notEqual(sig, signatureFor(tampered, artifactsForProfile(tampered, "metal")));
  const vanillaSig = signatureFor(lock, artifactsForProfile(lock, "vanilla"));
  assert.notEqual(sig, vanillaSig);
  assert.equal(instanceId(lock, "metal"), "play-26.4.1-metal-s3");
});

test("verifyBytes requires exact size, sha1 and sha512", () => {
  const bytes = Buffer.from("artifact bytes");
  const entry = fixtureEntry("fabric-api", bytes);
  assert.equal(verifyBytes(bytes, entry), true);
  assert.equal(verifyBytes(Buffer.from("artifact bytez"), entry), false);
  assert.equal(verifyBytes(Buffer.from("short"), entry), false);
  const wrongSha1 = { ...entry, sha1: "0".repeat(40) };
  assert.equal(verifyBytes(bytes, wrongSha1), false);
});

test("stale staging cleanup removes only our stage directories", (context) => {
  const dir = mkdtempSync(join(root, ".work", "tmp", "play-stage-test-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".stage-abc123", "inner"), { recursive: true });
  mkdirSync(join(dir, "instances"), { recursive: true });
  writeFileSync(join(dir, "instances", "keep.txt"), "keep");
  writeFileSync(join(dir, ".stage-abc123", "inner", "partial.jar"), "partial");
  cleanStaleStages(dir);
  assert.equal(existsSync(join(dir, ".stage-abc123")), false);
  assert.equal(readFileSync(join(dir, "instances", "keep.txt"), "utf8"), "keep");
  cleanStaleStages(join(dir, "does-not-exist"));
});

test("offline account seeding matches Prism v3 account format", () => {
  const uuid = offlineProfileUuid("BenchUser");
  assert.match(uuid, /^\{[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\}$/);
  assert.equal(uuid, offlineProfileUuid("BenchUser"));
  assert.notEqual(uuid, offlineProfileUuid("OtherUser"));
  const parsed = JSON.parse(offlineAccountJson("BenchUser", 1700000000));
  assert.equal(parsed.formatVersion, 3);
  assert.equal(parsed.accounts.length, 1);
  const account = parsed.accounts[0];
  assert.equal(account.type, "Offline");
  assert.equal(account.active, true);
  assert.equal(account.profile.name, "BenchUser");
  assert.equal(account.profile.id, uuid);
  assert.deepEqual(account.entitlement, { ownsMinecraft: true, canPlayMinecraft: true });
  assert.equal(account.ygg.token, "0");
  assert.equal(account.ygg.iat, 1700000000);
});

test("wizard skip settings are added idempotently without clobbering choices", () => {
  const fresh = withWizardSkipSettings("[General]\n");
  assert.match(fresh, /^Language=en_US$/m);
  assert.match(fresh, /^IgnoreJavaWizard=true$/m);
  assert.match(fresh, /^UserAskedAboutAutomaticJavaDownload=true$/m);
  assert.equal(withWizardSkipSettings(fresh), fresh);
  const existing = withWizardSkipSettings("[General]\nLanguage=de_DE\nIgnoreJavaWizard=false\n[Other]\nKey=keep\n");
  assert.match(existing, /^Language=de_DE$/m);
  assert.match(existing, /^IgnoreJavaWizard=true$/m);
  assert.match(existing, /^Key=keep$/m);
  const emptyLanguage = withWizardSkipSettings("[General]\nLanguage=\n");
  assert.match(emptyLanguage, /^Language=en_US$/m);
  const noSection = withWizardSkipSettings("");
  assert.match(noSection, /^\[General\]$/m);
  assert.match(noSection, /^IgnoreJavaWizard=true$/m);
});

test("generated instance config and options carry lock settings and no secrets", () => {
  const lock = validateLock(fixtureLock());
  const cfg = instanceConfigText(lock, "/opt/java/bin/java");
  assert.match(cfg, /MaxMemAlloc=4096/);
  assert.match(cfg, /JvmArgs=-XX:\+UseG1GC/);
  assert.match(cfg, /JavaPath=\/opt\/java\/bin\/java/);
  assert.equal(jvmArgsFor({ gc: "g1" }), "-XX:+UseG1GC");
  assert.equal(jvmArgsFor({ gc: "zgc" }), "-XX:+UseZGC");
  assert.equal(optionsText(lock.settings.options),
    "renderDistance:16\nsimulationDistance:8\nmaxFps:120\nenableVsync:false\nentityDistanceScaling:1\nfullscreen:false\n");
});
