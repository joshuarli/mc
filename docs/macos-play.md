# Native macOS vanilla play

`make play` launches a separate native macOS client, not Arena's `./arena play`. It requires native arm64 macOS, native arm64 Node, a licensed Microsoft Minecraft account, and native Prism Launcher from https://prismlauncher.org/download/macos/ (no Homebrew). Set `PRISM_LAUNCHER` to override the launcher executable path.

First time, prepare the isolated launcher and add your account:

```sh
make play-setup
make play
```

`make play-setup` opens Prism with state under `.work/play/prism`. Add your licensed Microsoft Minecraft account there and close the launcher, then run `make play`. Subsequent runs launch directly with no manual steps. Prism handles Minecraft client metadata, libraries and assets; Arena's `java-path` supplies the pinned native arm64 JDK 25.

Client state is isolated under `.work/play/prism`, with temporary files under `.work/tmp`. It does not touch the normal Prism launcher or Arena worlds. Never commit credentials, account data, logs or saves.

## Locked artifacts and settings

`play.lock.json` pins Minecraft 26.4.1 (with its manifest SHA-1), Fabric Loader 0.20.1, and exact Modrinth release IDs, URLs, sizes, SHA-1 and SHA-512 hashes for every mod. Profiles select a dependency-closed subset of those pinned mods. First preparation downloads the pinned jars, verifies size, SHA-1 and SHA-512, stages the instance under `.work/play/.stage-*`, and atomically moves it into `.work/play/prism/instances/play-<minecraft>-<profile>-s<settingsRevision>`. Stale stage directories are removed.

Every launch verifies the instance manifest signature, the exact managed jar set and each jar's hashes. Missing, extra or modified jars and changed pins are rejected. Client metadata is not upgraded automatically, and there are no shaders, gameplay mods or changes to Arena pins.

The lock settings start at 1024 MiB minimum / 4096 MiB maximum heap with G1, a 1920x1080 window, 16 render distance, 8 simulation distance, 120 FPS cap, V-Sync off, entity distance scaling 1 and fullscreen off. Settings in `play.lock.json` are part of the instance signature; changes require a new instance or an explicit migration. In-game changes to options and saves are preserved in the existing instance. Leave Graphics API on its default and shaders off; Pure Metal uses Metal 3 by default.

## Profiles

Each profile has its own isolated instance, settings and saves:

- `make play` (`metal`): Pure Metal + Sodium + Lithium + FerriteCore + Fabric API.
- `make play PLAY_PROFILE=metal-only`: Pure Metal without Sodium.
- `make play PLAY_PROFILE=sodium`: Sodium + Lithium + FerriteCore + Fabric API without Pure Metal.
- `make play PLAY_PROFILE=vanilla`: unmodified Minecraft baseline.
- `make play-setup PLAY_PROFILE=...` prepares and opens a profile without launching it.

Optional overrides: `PLAY_WORLD=<world-folder>` launches directly into an existing world in that instance, and `PLAY_OFFLINE=<name>` seeds an offline account only when `.work/play/prism/accounts.json` does not already exist. Existing accounts files are never rewritten.

## Limitations and rollback

Only native macOS arm64 is supported. Pick a profile with `PLAY_PROFILE` to switch renderer stacks; each keeps its own saves. No performance claims are made for any profile.

To reprovision an instance after changing pins or settings, close Minecraft, bump `settingsRevision` when the instance ID should change, and remove the affected `.work/play/prism/instances/play-*` directory; the next run stages a fresh verified instance. Copy out any saves you want first. To reset the entire isolated launcher and accounts, remove `.work/play/prism`; your normal Prism installation and Arena server pins are unaffected.

Upstream: https://www.minecraft.net/en-us/article/minecraft-java-edition-26-4-1 ; https://github.com/imCinq/pure-metal ; https://prismlauncher.org/wiki/getting-started/command-line-interface/ ; https://www.fabricmc.net/2026/12/08/264.html .
