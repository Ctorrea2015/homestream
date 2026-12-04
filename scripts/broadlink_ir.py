#!/usr/bin/env python3
"""BroadLink IR sender for HomeStream Jarvis.

Usage:
  python3 broadlink_ir.py on     # send the stored POWER ON IR code
  python3 broadlink_ir.py off    # send the stored POWER OFF IR code
  python3 broadlink_ir.py learn on    # learn + store the ON code (hold remote)
  python3 broadlink_ir.py learn off   # learn + store the OFF code

Config: .data/broadlink.json (created by 'learn' or by hand):
  {
    "host": "192.168.68.XX",
    "codes": { "on": "<base64 learned code>", "off": "<base64 learned code>" }
  }
"""
import json
import os
import sys
import time
from pathlib import Path

CONFIG = Path(__file__).resolve().parent.parent / ".data" / "broadlink.json"


def load_config():
    if not CONFIG.exists():
        print("ERROR: .data/broadlink.json missing — run 'python3 scripts/broadlink_ir.py learn on' first", file=sys.stderr)
        sys.exit(2)
    return json.loads(CONFIG.read_text())


def save_config(cfg):
    CONFIG.parent.mkdir(parents=True, exist_ok=True)
    CONFIG.write_text(json.dumps(cfg, indent=2))


def get_device(cfg):
    try:
        import broadlink
    except ImportError:
        print("ERROR: broadlink package missing — run: pip3 install broadlink", file=sys.stderr)
        sys.exit(3)
    host = cfg.get("host")
    if not host:
        print("ERROR: no 'host' in broadlink.json — set your BroadLink IP", file=sys.stderr)
        sys.exit(2)
    # Discover the device by IP (single device assumed)
    devices = broadlink.discover(timeout=5)
    dev = next((d for d in devices if getattr(d, "host", [None])[0] == host), None)
    if dev is None and devices:
        dev = devices[0]  # fallback: only one on LAN
    if dev is None:
        print(f"ERROR: no BroadLink device found on LAN (looking for {host})", file=sys.stderr)
        sys.exit(4)
    dev.auth()
    return dev


def send(action):
    cfg = load_config()
    code = cfg.get("codes", {}).get(action)
    if not code:
        print(f"ERROR: no '{action}' IR code stored — run 'python3 scripts/broadlink_ir.py learn {action}'", file=sys.stderr)
        sys.exit(2)
    import base64
    dev = get_device(cfg)
    dev.send_data(base64.b64decode(code))
    print(f"sent {action} IR code")


def learn(action):
    cfg = load_config()
    dev = get_device(cfg)
    print(f"Learning '{action}' — point your remote at the BroadLink and press the button now...")
    dev.enter_learning()
    import base64
    for _ in range(30):
        time.sleep(1)
        data = dev.check_data()
        if data:
            cfg.setdefault("codes", {})[action] = base64.b64encode(data).decode()
            save_config(cfg)
            print(f"learned '{action}' code and saved to {CONFIG}")
            return
    print(f"ERROR: no IR data received for '{action}' (timeout)", file=sys.stderr)
    sys.exit(5)


if __name__ == "__main__":
    args = sys.argv[1:]
    if len(args) == 1 and args[0] in ("on", "off"):
        send(args[0])
    elif len(args) == 2 and args[0] == "learn" and args[1] in ("on", "off"):
        learn(args[1])
    else:
        print(__doc__)
        sys.exit(1)
