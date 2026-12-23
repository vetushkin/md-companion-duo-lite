<img align="right" width="96" height="96" alt="MD Companion" src="apps/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png">

# MD Companion — Duo Lite performance fork

An unofficial performance-focused fork of [MDCompanion/md-companion](https://github.com/MDCompanion/md-companion), based on version 0.70 and tested on the Retroid Pocket Duo Lite running GammaOS Next. It retains the upstream dual-screen companion features, widescreen modes and game compatibility work.

**Duo 0.5 Experimental** adds compiled WebAssembly raster and FM-audio kernels, optional SIMD/shared frame buffers, optimized tile and sprite rendering, cycle-preserving 68000 dispatch and partial GPU map updates. The experimental paths have independent fallback switches under Advanced.

[Performance changes, testing, and build instructions](docs/DUO-LITE.md) · [Original project and releases](https://github.com/MDCompanion/md-companion) · [GPL-3.0 license](LICENSE)

This repository is source-only; you must supply your own ROMs. It contains no game ROMs, device backups or signing keys. The original project and contributors retain credit. The following sections are the upstream README, retained for context.

---

## MD Companion (upstream)

**A free, open-source Mega Drive/Genesis emulator for Android and Windows, with enhancements or quality of life improvements for 62 games.**

## Why does this exist?

This started as a personal project in November 2026. I wanted to play the Mega Drive version of *Starflight* on my PC. I also wanted to build a companion app for it.

I’d seen what [Gold Box Companion](https://gbc.zorbus.net/) could do with the classic *Dungeons & Dragons* games from TSR and SSI. I knew it was possible to pull information straight from a game’s memory in real time, so I tried it with *Starflight*.

That first version was pretty rough, but it was great fun to play with so much more information in front of me.

Then I got my Retroid Pocket Duo. I’ve been using Retroid devices for a while and I’ve had my Pocket Flip 2 for well over a year, but now I had a second screen.

When I saw [GBA DS](https://github.com/kyannon/gba-ds), I thought, “Why not bring the companion to Android?” About a week into development, I came across [RetroDS](https://github.com/iosue-iulianus/retro-ds) and knew there was some interest in this sort of thing in the community.

Why 0.70? Because although this is the first public release, it is the 70th version of the app I have made and tested since I started.

I’m a full-time, professional game developer. I am all for AI-assisted development, coding and bug fixing with human oversight and steering. I used AI tools extensively throughout the development and testing of MD Companion.

[Currently supported games](docs/SUPPORTED-GAMES.md) · [Install and update](docs/INSTALL.md) · [Save backups](docs/INSTALL.md#export-your-saves) · [What’s new](docs/CHANGELOG.md)

## What kind of enhancements are there?

For this first release I’ve picked a bunch of my favourite games, along with a few I always wanted to play but never really had the chance to get into back in the ’90s when I had my Mega Drive.

**Phantasy Star IV** has probably had the most work:

* You can play in the original aspect ratio or in widescreen, with several zoom levels.
* On the second screen you can drag the map around, pinch to zoom and hide places you haven’t explored yet.
* In battle, you can see your party’s commands alongside each enemy’s health and the weaknesses you’ve discovered.
* One thing I’m very happy to finally have in a *Phantasy Star* game is the shop comparison. Highlight an item you are thinking of buying and you can see what each character would gain or lose before you spend any meseta.
* There's also the option to walk twice as fast because back in the day traversal was sometimes extremely slow in these old JRPGs
* You can also reduce the grind by changing the rate at which random encounters happen and proportionately increasing the experience and meseta rewards. Boss rewards stay the same.

Some enhancements to other games:

- **Desert Strike** has a live map that follows your helicopter and shows mission objectives, fuel, ammunition and other pickups. You can switch between a simple map and the game’s own artwork.
- In **Ecco the Dolphin**, zoom out to see the whole level and plan your route through the caves. Tap **Tip** for advice when you’re running low on air or health.
- You can play **Dune: The Battle for Arrakis** by touch. Tap a unit, then tap where you want it to go or which enemy to attack. You can also choose what to build and where to put it.

An optional time-saver in **Starflight**, **Shining Force II** and a few other games is being able to type a name on the device’s keyboard. Tap **Done** and MD Companion speeds up to do the name entry on the Mega Drive for you

Most games have **Tweaks** you can mix and match. They’re all off by default.

You can try games that aren’t on the [list](docs/SUPPORTED-GAMES.md) too. MD Companion has its own emulator core. If it doesn’t recognise your ROM, it’ll try to run it without game-specific panels.

## Getting started

Both downloads are under **Releases**.

| Device | Download | First launch |
| --- | --- | --- |
| Android 11 or later | APK | Open the APK on your device and follow the prompts. |
| Windows x64 | Portable ZIP | Extract the ZIP and open `MDCompanion.exe`. Choose **Change ROM folder** or put your games in the `ROMs` folder next to the app. |

1. Choose **Add games**. On Android, pick your ROM folder and allow access if asked. ZIP and 7z files can stay compressed.
2. Tick the games you want and choose **Add selected**.
3. Select a game from the list.

You’ll need your own Mega Drive or Genesis ROMs.

## Do I need two screens?

No. I’ve tested some of these games on my Retroid Pocket Flip 2. The same panels you’d see on the Duo’s lower screen appear over the game on single-screen devices. By default, the game pauses until you close the panel.

| Where you play | How to see the panels |
| --- | --- |
| Retroid Pocket Duo | The game plays on the upper screen and the panels stay on the lower one. |
| Single-screen Android handheld | Tap either trigger to open a panel. Use L2 and R2 to flick through the panels. Press B to close the panel. If a prompt is open, B cancels it first. |
| Android touchscreen | Tap the panel button. |
| Windows | Press **F9** for a panel over the game. For a window you can move, choose **Display → Second screen → Panels → In its own window**. |

Where widescreen is available, **Fill** shows more of the level by default. For the original Mega Drive view, choose **Display → View → Original**.

## Backing up your saves

If you’re switching devices or just want a spare copy, choose **Export or import saves → Export saves** from the game list.

A normal Android update keeps your saves. Export them before you uninstall the app or clear its storage.

[How to restore a backup](docs/INSTALL.md#restore-a-backup)

## Feedback and source

If you spot a bug, open an issue and I’ll try to get to it. Let me know which game you were playing and on what device.

If there’s a game you’d love me to work on, I’d especially like to hear what you’d put on the second screen or what tweaks or modern QoL improvements you'd want

You’ll find the source code for each version under **Releases**.

<details>
<summary>Building MD Companion and contributing</summary>

Use Node.js 24.24.0 or later. Run `npm ci` from the project folder, then `npm start` to open the player in your browser.

- **Windows** — Run `npm run desktop` to try the app. To make a portable ZIP, run `npm run desktop:pack -- --out=release --zip` with a new or empty `release` folder.
- **Android** — Use JDK 17, Android SDK 35 and Build Tools 35.0.0. Set `JAVA_HOME` and `ANDROID_HOME`. Run `npm run android` for a debug build or `npm run android:release` for an unsigned APK.
- **Tests** — Run `npm test`. Game tests are skipped if the ROM they need is missing.

If you’re planning a big change, open an issue first. Tell me what you changed, how you tested it and where you used AI tools. Please review the code yourself. Only submit work you can share under GPL-3.0-only. Keep third-party credits intact and leave out ROMs, game assets, saves and personal information.

</details>

Copyright © 2026 The MD Companion authors · [GNU GPL version 3 only](LICENSE) · [Third-party credits](docs/THIRD_PARTY.md)
