# TECHLURA Freefall Voice — Real-Time Voice Control (Vercel + Local Parakeet v3 + Ollama)

A hybrid real-time voice-controlled desktop assistant:
- **Frontend (Next.js App Router — deployable on Vercel)**: Captures real-time browser microphone audio using Web Audio VAD (hands-free auto-detection or Hold-to-Talk), shows the live transcript, streams Freefall's planned actions, and lets you safely preview in **Dry-Run** mode before clicking **Confirm & Execute Live**.
- **Local Windows Bridge (`bridge/server.py`)**: Runs on your Windows PC using Freefall's bundled Python (`C:\Program Files\Freefall\brain\python\python.exe`). Transcribes speech **100% offline with Parakeet v3** (`CPUExecutionProvider`) and executes tasks locally with **Freefall + Ollama `qwen3.5:2b`**.

---

## 1. Local Quick Start (Windows)

1. Ensure WSL2 `Ubuntu-24.04` Ollama (`qwen3.5:2b`) is running (already automated by `TECHLURA-AUTOSTART`).
2. Start the local voice bridge:
   ```cmd
   bridge\start-bridge.cmd
   ```
   This starts `http://127.0.0.1:8787` and preloads `parakeet:v3` on CPU.
3. Run the web app locally (optional if using your Vercel deployment):
   ```cmd
   npm install
   npm run dev
   ```
   Open `http://localhost:3000`, click **Start Real-Time Mic**, and speak a command such as *"open notepad"*.

---

## 2. Push to GitHub & Deploy to Vercel

1. Initialize and push to GitHub:
   ```bash
   git init
   git add .
   git commit -m "Initial TECHLURA Freefall voice control app"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
2. Import the repository in **Vercel** (`Framework Preset: Next.js`, root directory `./`) and click **Deploy**.
3. Open your deployed `https://<your-app>.vercel.app` on this Windows PC while `bridge\start-bridge.cmd` is running:
   - The bridge sets `Access-Control-Allow-Origin` for `*.vercel.app` and `Access-Control-Allow-Private-Network: true`, so Chrome/Edge on your Windows PC can connect directly to `http://127.0.0.1:8787`.
   - *(Optional remote access)*: If you expose the bridge through an HTTPS tunnel (e.g., Cloudflare Tunnel), set `FREEFALL_BRIDGE_TOKEN` before running `bridge\server.py` and enter the tunnel URL + token in the UI.

---

## 3. Safety Defaults
- **Dry-Run Preview First** is enabled by default: spoken commands plan actions first without clicking or typing until you click **Confirm & Execute Live**.
- **Local Privacy**: Speech recognition stays on-device with `parakeet:v3` and planning stays local with `ollama:qwen3.5:2b`.
