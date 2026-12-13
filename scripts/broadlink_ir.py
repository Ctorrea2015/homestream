#!/usr/bin/env python3
"""BroadLink IR sender for HomeStream Jarvis.

Usage:
  python3 broadlink_ir.py on          # projector POWER ON
  python3 broadlink_ir.py off         # projector POWER OFF
  python3 broadlink_ir.py volup       # TV volume up
  python3 broadlink_ir.py voldown     # TV volume down
  python3 broadlink_ir.py mute        # TV mute
  python3 broadlink_ir.py learn on    # learn + store a code (repeat for any action)

Config: .data/broadlink.json
  {
    "host": "192.168.68.XX",
    "codes": {
      "on": "<base64>", "off": "<base64>",
      "volup": "<base64>", "voldown": "<base64>", "mute": "<base64>"
    }
  }
"""
import base64
import json
import struct
import sys
import time
from pathlib import Path

CONFIG = Path(__file__).resolve().parent.parent / ".data" / "broadlink.json"
ACTIONS = ("on", "off", "volup", "voldown", "mute")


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
    devices = broadlink.discover(timeout=5)
    dev = next((d for d in devices if getattr(d, "host", [None])[0] == host), None)
    if dev is None and devices:
        dev = devices[0]  # fallback: only one on LAN
    if dev is None:
        print(f"ERROR: no BroadLink device found on LAN (looking for {host})", file=sys.stderr)
        sys.exit(4)
    dev.auth()
    return dev


def nec_code(address, command):
    """Build a BroadLink IR packet for a NEC (38kHz) frame.

    BroadLink stores IR as: 2-byte header + little-endian uint16 durations
    in ~32us units, alternating mark/space, ending with a final mark.
    """
    unit = 32
    def us(n): return int(round(n / unit))

    bits = []
    value = (address & 0xFF) | ((~address & 0xFF) << 8) | \
            (command & 0xFF) | ((~command & 0xFF) << 24)
    for i in range(32):
        bits.append((value >> i) & 1)

    # NEC: 9ms mark, 4.5ms space, 32 bits (560us mark + 560/1690us space),
    # final 560us mark.
    timings = [9000, 4500]
    for bit in bits:
        timings += [560, 560 if bit else 1690]
    timings += [560]

    data = struct.pack('<H', 0)  # BroadLink IR header
    for t in timings:
        data += struct.pack('<H', us(t))
    return base64.b64encode(data).decode()


# Community-captured HY300 / HY300Pro codes (vogello/hy300_pilot_codes).
# On/Off is a toggle; the same code powers on and off.
HY300 = {
    'on': (0x01, 0x40), 'off': (0x01, 0x40),
    'volup': (0x01, 0x18), 'voldown': (0x01, 0x10), 'mute': (0x01, 0x41),
}


def preset_hy300():
    """Store generated HY300 codes without needing the physical remote."""
    cfg = load_config()
    for action, (addr, cmd) in HY300.items():
        cfg.setdefault('codes', {})[action] = nec_code(addr, cmd)
    save_config(cfg)
    print(f"stored {len(HY300)} generated HY300 codes in {CONFIG}")


def send(action):
    cfg = load_config()
    code = cfg.get("codes", {}).get(action)
    if not code:
        print(f"ERROR: no '{action}' IR code stored — run 'python3 scripts/broadlink_ir.py learn {action}'", file=sys.stderr)
        sys.exit(2)
    dev = get_device(cfg)
    dev.send_data(base64.b64decode(code))
    print(f"sent {action} IR code")


def learn(action):
    cfg = load_config()
    dev = get_device(cfg)
    print(f"Learning '{action}' — point your remote at the BroadLink and press the button now...")
    dev.enter_learning()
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
    if len(args) == 1 and args[0] == "preset-hy300":
        preset_hy300()
    elif len(args) == 1 and args[0] in ACTIONS:
        send(args[0])
    elif len(args) == 2 and args[0] == "learn" and args[1] in ACTIONS:
        learn(args[1])
    else:
        print(__doc__)
        sys.exit(1)
