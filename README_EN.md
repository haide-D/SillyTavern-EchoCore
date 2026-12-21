# EchoCore (SillyTavern-EchoCore)

> **AI Auto-Directed Dubbing & Open Immersive Voice Runtime for SillyTavern**
> *(Formerly known as: SillyTavern-GPT-SoVITS)*

[**English**](./README_EN.md) | [**简体中文**](./README.md)

## Listening across messages

Choose a narrator in reading settings. Open the sound bar menu on an assistant message and choose **从这里听** to start or **继续听** to resume. Saved audio resumes by time, synthesized speech by segment. Reading settings control speed, dialogue filtering and whether to read user messages. Select **本卡声音** for voice previews, per-card voices and aliases. During segment playback, select the speaker to edit a single line.

Experimental live dialogue starts synthesizing closed `<echo-say>` lines during a normal one-on-one reply. New installations start in lightweight mode with rule-based narration. Switch to full mode and reload for the phone, workshop, background interactions and prompt injection.

**Latest Release: v4.0.0** — Evolved into an open voice & immersion runtime with **tag-free AI Auto-Director dubbing**, **modular open APIs for character cards, presets & scripts**, and **lightweight on-demand Python runtime setup**.

[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-blue)](./LICENSE) ![Version](https://img.shields.io/badge/version-4.0.0-brightgreen) ![Python](https://img.shields.io/badge/python-3.10+-yellow) ![SillyTavern](https://img.shields.io/badge/SillyTavern-Extension-purple)

**Noncommercial use only.** Starting with 4.0, EchoCore's own code is available under [PolyForm Noncommercial 1.0.0](./LICENSE). When sharing copies or modifications, include the terms or their URL and keep the `Required Notice:` attribution. Earlier MIT releases and third-party components retain their original licenses.

> 🚀 **【EchoCore v4.0 Positioning】**
> EchoCore has evolved from a multi-provider TTS connector into an **AI Auto-Dubbing & Open Voice Interaction Runtime** for **SillyTavern**:
> - **Tag-Free AI Auto-Director**: Turn ordinary chat messages into immersive multi-speaker audio dramas without manually forcing `<tts-body>` or emotion tags, while keeping 100% verbatim text fidelity;
> - **Open Modular Voice Interfaces**: Expose declarative text protocols, native STScript slash commands, the `window.EchoCore` JS SDK, and backend `/api/v1/*` Open APIs so **character cards, system prompt presets, scripts, and other extensions** can directly invoke EchoCore;
> - **Lightweight On-Demand Runtime**: Heavy bundled `runtime/` binaries are removed from Git tracking; local launchers reuse existing Python 3.10+ installations and only download a lightweight embedded runtime on demand when missing.

It features a high-performance Python FastAPI backend manager and a zero-build vanilla ES6 modular frontend extension, uniting **cloud & local TTS providers (ElevenLabs / MiniMax / Fish Audio / Doubao / GPT-SoVITS, etc.)**, **AI Auto-Director**, **Creative Workshop**, **flagship immersive themes**, **non-blocking async queuing**, smart audio caching, and **12 customizable voice bubble UI themes**.

---

## ✨ EchoCore 4.0 Highlights

### 1. 🎬 Tag-Free AI Auto-Director (100% Verbatim Fidelity)
* **Zero-Tag Reading**: Ordinary chat replies and historical messages without `<tts-body>` or `[Speaker, Emotion]` markup can be automatically directed into multi-speaker scripts. Tagged messages continue to use zero-cost deterministic rule parsing.
* **Deterministic Segmentation + Lightweight Acting**: Deterministic code splits and locks the exact original text first; a lightweight LLM only assigns speaker, emotion, and delivery hints per segment ID. Supports both **EchoCore backend LLM** and reusing **SillyTavern's active connection**.
* **Script Drawer & Per-Line Re-Dubbing**: Analyzed scripts are persisted in SQLite by chat, message, swipe and text version, letting you open the Script Drawer to adjust any single line's speaker or emotion and re-synthesize only that line.

### 2. 🔌 Open Voice Interfaces for Character Cards, Presets & Scripts (Open Interface v1)
* **Declarative Protocol (Echo Protocol v1)**: Use `<echo-say speaker="Alice" emotion="whisper">Stay quiet...</echo-say>` and stage cues `[bgm: rain_night]` / `[sfx: knock]` in system prompt presets or character cards, with full backward compatibility for `[Speaker, Emotion] "dialogue"`.
* **Native STScript Slash Commands**: Call `/echo-say`, `/echo-play`, `/echo-direct`, `/echo-bgm`, `/echo-sfx`, `/echo-call`, and `/echo-stop` directly from SillyTavern macros, Quick Replies, and STScripts.
* **`window.EchoCore` v1 SDK** lets extensions on the same page play scripts and subscribe to `speech:start` and `speech:end` events.
* **Backend REST Open API (`/api/v1/*`)**: Integrate external tools or desktop companions via `/api/v1/health`, `/api/v1/voices`, `/api/v1/tts/speak`, and `/api/v1/director/*`.
* 📖 **Integration Guide**: See **[EchoCore Open API & Creator Integration Guide (`docs/EchoCore_Open_API_Guide.md`)](./docs/EchoCore_Open_API_Guide.md)**.

### 3. ⚡ On-Demand Lightweight Runtime, 3-Step Wizard & Performance Governance
* **Lightweight Repo & On-Demand Runtime**: `runtime/` is no longer committed to Git. `start.bat` checks `runtime\python\python.exe`, `.venv\Scripts\python.exe`, and system Python 3.10+ first; only if none are available does it invoke `setup_runtime.bat --auto` to download the lightweight embedded Python archive (~15MB) with automatic PyPI mirror fallback.
* **3-Step First-Run Setup Wizard**: Connectivity self-check → Director LLM source selection → TTS provider & narrator voice setup with instant demo playback.
* **Full-text audio** uses a single browser WAV merge and upload. Batch lookups restore up to 200 recordings per request and account for script revisions.

---

## 🚀 Installation & Quick Start

### Step 1: Clone the Extension into SillyTavern (Default `main` Branch)
Clone the default `main` branch directly into your SillyTavern extensions folder:
```bash
cd SillyTavern/data/default-user/extensions/
git clone https://github.com/haide-D/SillyTavern-EchoCore.git SillyTavern-GPT-SoVITS
```
> 💡 The repository is lightweight with no bundled `runtime/` binaries, while preserving backward-compatible extension folder naming and `st_direct_tts` settings keys.

### Step 2: Start the EchoCore Backend (On-Demand Runtime)
Inside the `SillyTavern-GPT-SoVITS` directory:
* **Windows**: Double-click `start.bat`
  * Reuses `runtime\python\python.exe`, `.venv\Scripts\python.exe`, or system Python 3.10+ automatically without downloading anything. Only if Python 3.10+ is missing will it automatically run `setup_runtime.bat --auto` to download the lightweight embedded Python runtime (~15MB zip) and install dependencies.
* **Linux / macOS / Termux**: Run `./start.sh` (requires Python 3.10+).

### Step 3: Configure & Upgrade
1. Open the Admin Dashboard at `http://localhost:3000/admin` to configure your TTS providers (ElevenLabs, MiniMax, Fish Audio, Doubao, or local GPT-SoVITS).
2. Refresh SillyTavern and complete the 3-step onboarding wizard or click the floating orb to start using EchoCore.
3. **Upgrading from 3.x**. Back up `data/`, `system_settings.json` and `character_mappings.json`. Stop the backend to release the bundled Python files. Use **Check for Updates** in SillyTavern or run `git pull --ff-only origin main` in the extension directory. Restart the backend, refresh SillyTavern and check for **v4.0.0** in the dashboard.

---

## 🚀 Architecture & Feature Branches

This project is built with a highly **modular and extensible** zero-build architecture:

* **`main` branch**: 🔥 **Active Flagship Branch (EchoCore v4.0+)**. Includes AI Auto-Director, Open Interface v1 (`window.EchoCore`, STScript, `/api/v1/*`), Creative Workshop, flagship themes, multi-provider strategy architecture, and smart audio caching.
* **`fe_RealTime` branch**: 🎙️ **Ultra-low Latency Real-time Voice Chat**. Built with WebSockets and VAD (Voice Activity Detection) for interruptible streaming voice conversations.
* **`fe_tg_bot` branch**: 🤖 **Telegram Bot Integration**. Connects the core engine to the Telegram Bot API for remote interactions and scheduling.

---

## ✨ Core Features

### 🎛️ Admin Dashboard
* **📊 System Dashboard**: Access `http://localhost:3000/admin` to monitor system status, audio cache, and version info.
* **🤖 Model Management**: Visually manage and upload GPT/SoVITS `.pth` and `.ckpt` weights directly from the browser.
* **🎵 Reference Audio Manager**: Play, rename, batch-modify emotion prefixes, and delete audio files online without manually touching the file system.
* **⚙️ System Settings & Prompt Presets**: Configure providers, reverse proxy HTTPS endpoints, custom ports, and per-provider prompt presets seamlessly in the web UI.

### 🔄 Auto-Update System
* **Version Detection**: Automatically checks GitHub for the latest releases.
* **One-Click Update**: Supports automatic `git pull` or ZIP downloads for smart user upgrades.
* **Smart Migration Protection**: Safely migrates legacy tracked `data/` and `runtime/` paths out of the Git index without deleting running local files, auto-stashes local edits, and restarts services cleanly.

### 🎧 Ultimate Audiovisual Experience
* **Immersive Voice Bubbles & Full-Text Relay**: Generates voice bars next to chat messages with waveforms and supports full-text narration, paragraph relay playback, and built-in per-chat BGM controls.
* **🎨 12 Built-in Bubble Styles & Flagship Themes**: From Immortal Sword and Sakura Elegance to Cyberpunk Edgerunners and Deathly Hallows.
* **Embedded chat styling** supports speech bubbles in accessible same-origin frames when enabled.

### 🤖 Automation & Performance
* **Dynamic Model Switching**: Automatically switches GPT and SoVITS weights based on the speaking character.
* **⚡ Smart Hash Caching**: Cache hits result in near-zero latency and zero GPU/API usage.
* **🔄 Non-Blocking Async Queue**: Built-in queue scheduler prevents concurrent local VRAM overflow while allowing parallel cloud synthesis.

### 🧠 Live Character Engine, Smart Calls & Creative Workshop
* **🎨 Creative Workshop**: Customize incoming phone calls and private eavesdrop scenarios with JSON presets, AI script generation, dynamic variable slots (`{{speaker}}`, `{{user_name}}`, `{{context}}`), and one-click transcript engraving into chat history.
* **📞 Smart Phone Call System & 👂 Eavesdrop System**: Multi-speaker synthesis with synchronized scrolling subtitles.
* **📡 Remote & Cross-Device**: Run the backend on your PC or server while enjoying SillyTavern smoothly from your smartphone browser, with full HTTPS/WSS reverse proxy support.

---

## 🎨 Visual Styles

12 meticulously crafted CSS voice bubble styles are built-in, ready to adapt to any roleplay scenario:
* 🌿 **Minimalist Green** (Default)
* 💎 **Kawaii Glassmorphism**
* ⚡ **Cyberpunk Neon**
* ✒️ **Ink & Wash** (Wuxia/Ancient)
* 🌸 **Cherry Blossom** (Romance)
* 📜 **Epic Scroll** (D&D/Fantasy)
* 💋 **Rouge Velvet** (Vampire/Mature)
* 🛸 **Holographic Sci-Fi**
* ⚙️ **Steampunk Brass**
* 📼 **Retro Classic**
* 🌑 **Obsidian Dark**
* 🟢 **Tactical HUD**

---

## 💡 Architecture Details (How it Works)

To guarantee fast response times and protect GPU/API resources, EchoCore employs multi-layer optimization:

### 1. Smart Audio Caching
* **Memory/Disk Dual Check**: RAM priority, Disk fallback.
* **Zero Redundant Synthesis**: Cache hits bypass GPU/cloud synthesis immediately.

### 2. Unified `AudioScript` Pipeline & Queuing
* **Rule + AI Auto-Director**: Normalizes tagged replies, tag-free AI-directed text, declarative Echo Protocol, and external SDK calls into a single `AudioScript` schema.
* **Non-Blocking Pipeline**: Local models switch serially to prevent CUDA OOM, while cloud providers prepare upcoming segments ahead of playback.

### 3. Database Persistence
* **SQLite Database**: Persistently stores saved voice clips, full-text recordings (`data/fulltext_audio/`), and AI-directed scripts (`audio_scripts`) keyed by chat, message, swipe and text version.

---

## 🤝 Documentation & Community
* **🔌 Open Interface & Creator Guide**: [docs/EchoCore_Open_API_Guide.md](./docs/EchoCore_Open_API_Guide.md)
* **💬 Community**: [Discord](https://discord.gg/eVYQk6BvSC)

Character card authors, preset creators, and community developers are warmly invited to build upon EchoCore 4.0's open voice interfaces, microkernel hooks, and theme specification! ✨
