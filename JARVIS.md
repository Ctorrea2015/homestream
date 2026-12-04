# Jarvis — voice control for HomeStream

Say **"Jarvis, play Fear Factor"** in the iPhone app and Jarvis will:
1. Search your addons for the title
2. Start the best torrent through HomeStream's engine chain (verified before playing)
3. Turn on the projector (if BroadLink is set up)
4. Launch HomeStream on the Fire TV and open that stream (if ADB is set up)

Everything runs on the Pi. Only three SAFE tools are exposed to Gemini — no arbitrary shell commands.

## 1. Gemini API key

Get a key from [Google AI Studio](https://aistudio.google.com/app/apikey), then on the Pi:

```bash
cd ~/homestream
export GEMINI_API_KEY="your-key-here"     # or put it in .data/jarvis.json
```

For a permanent setup, add to the homestream systemd service:
```bash
sudo systemctl edit homestream
# add: [Service]\nEnvironment=GEMINI_API_KEY=your-key-here
sudo systemctl daemon-reload && sudo systemctl restart homestream
```

Check: `curl -s http://127.0.0.1:3000/api/jarvis` → `"configured": true`

## 2. BroadLink IR blaster (projector on/off) — optional

```bash
sudo apt install -y python3-pip
pip3 install broadlink
cp ~/homestream/.data/jarvis.json.example ~/homestream/.data/jarvis.json
nano ~/homestream/.data/jarvis.json   # set broadlink.host to your IR blaster IP, enabled:true
```

Learn the two remote buttons (point remote at the blaster when prompted):
```bash
cd ~/homestream
python3 scripts/broadlink_ir.py learn on
python3 scripts/broadlink_ir.py learn off
python3 scripts/broadlink_ir.py on     # test
```

The learned codes are stored in `.data/broadlink.json`.

## 3. Fire TV via ADB — optional

On the Fire TV: Settings → My Fire TV → Developer Options → **ADB Debugging: ON**.
Get its IP (Settings → About → Network).

On the Pi:
```bash
sudo apt install -y android-tools-adb
adb connect 192.168.68.XX:5555        # your Fire TV IP
adb devices                            # should list the device
```

Then edit `.data/jarvis.json`: `firetv.enabled: true`, `firetv.host: "192.168.68.XX:5555"`.

**Deep link:** Jarvis launches `homestream://play?url=...`. The Fire TV APK was updated to handle this intent — sideload the latest APK from GitHub Actions so ADB launch opens the player directly.

## 4. How the iPhone app uses it

Open the **Jarvis** tab, type or dictate a command:

- `Jarvis, play Fear Factor`
- `Jarvis, turn on the projector`
- `Jarvis, play Titanic on the TV`

The app POSTs to `/api/jarvis` and shows Jarvis's reply plus what each tool did.

## Safety

- Gemini can only call `play_movie`, `projector_power`, `firetv_play`
- All arguments are validated; `streamUrl` must be http(s)
- Unconfigured hardware returns a clear message instead of crashing
- The API is on your Pi behind Tailscale/LAN (no public exposure)
