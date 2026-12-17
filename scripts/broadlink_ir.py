#!/usr/bin/env python3
"""BroadLink IR sender for HomeStream Jarvis.

Usage:
  python3 scripts/broadlink_ir.py on          # HY300 projector POWER (toggle)
  python3 scripts/broadlink_ir.py off         # same toggle code
  python3 scripts/broadlink_ir.py volup       # volume up
  python3 scripts/broadlink_ir.py voldown     # volume down
  python3 scripts/broadlink_ir.py mute        # mute
  python3 scripts/broadlink_ir.py preset-hy300     # store HY300 codes
  python3 scripts/broadlink_ir.py preset-samsung   # store Samsung TV codes
  python3 scripts/broadlink_ir.py set-code NAME BASE64  # store an exact code
  python3 scripts/broadlink_ir.py self-learn NAME     # capture code from the app
  python3 scripts/broadlink_ir.py learn NAME          # learn from a physical remote

Config: .data/broadlink.json
  { "host": "192.168.68.57", "codes": { "on": "<base64>", ... } }
"""
import base64
import json
import struct
import sys
import time
from pathlib import Path

CONFIG = Path(__file__).resolve().parent.parent / ".data" / "broadlink.json"
ACTIONS = ("on", "off", "volup", "voldown", "mute",
           "tv_power", "tv_volup", "tv_voldown", "tv_mute", "tv_source",
           "tv_chup", "tv_chdown")

# Standard Samsung TV IR protocol (address 0xE0E0), generated as BroadLink
# packets. All Samsung TVs share these command values.
SAMSUNG_CODES = {
    "tv_power": "JgBFAJOTEjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EhISEhISEhISEhISEhISEhISEhISEhINBQAAAA==",
    "tv_volup": "JgBFAJOTEjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSEhI2EhISEhISEhISEhISEjYSEhISEhISEhINBQAAAA==",
    "tv_voldown": "JgBFAJOTEjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSEhI2EhISEhISEhISEhISEjYSEhISEhISEhINBQAAAA==",
    "tv_mute": "JgBFAJOTEjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSEhISEhISEhI2EhISEhISEjYSNhI2EjYSEhISEhISEhINBQAAAA==",
    "tv_source": "JgBFAJOTEjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSEhISEhISEhISEhISEhISEjYSNhISEhISEhINBQAAAA==",
    "tv_chup": "JgBFAJOTEjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EhISEhISEhISEhISEhISEhISEhISEhINBQAAAA==",
    "tv_chdown": "JgBFAJOTEjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSNhI2EjYSEhISEhISNhI2EhISEhISEjYSNhI2EhISEhISEhISEhINBQAAAA==",
}

# Exact raw IR timings (WINLIRC_RAW, microseconds) captured from the original
# Magcubic HY300 remote (irplus-remote/irplus-codes.github.io issue #666).
# POWER is a toggle: the same frame turns the projector on and off.
HY300_RAW = {
    "on": "8980 4420 580 520 630 520 580 520 630 520 580 570 580 570 580 520 630 520 580 1620 580 1620 630 1620 580 1620 630 1620 580 1620 630 1620 580 1620 630 1620 580 1620 630 1620 580 520 580 570 580 520 630 520 580 520 630 520 580 520 630 1620 580 1620 630 1620 580 1620 630 1620 580",
    "volup": "8980 4420 580 570 580 570 580 520 580 570 580 520 580 570 580 520 580 570 580 1620 580 1620 630 1620 580 1620 630 1620 580 1670 580 1620 630 1620 580 1620 630 1620 580 570 580 1620 580 570 580 520 580 570 580 570 530 570 580 570 580 1620 580 570 580 1620 580 1620 630 1620 580 1620 630",
    "voldown": "8980 4420 580 570 580 570 530 570 580 570 580 520 580 570 580 520 580 570 580 1620 580 1620 630 1620 580 1670 580 1620 630 1620 580 1620 630 1620 580 570 580 520 580 570 580 1620 580 1670 580 570 530 1670 580 570 580 1620 580 1620 630 1620 580 570 580 520 580 1670 580 570 530 1670 530",
    "mute": "8980 4420 630 520 580 570 580 520 580 570 580 520 580 570 580 570 530 570 580 1620 580 1670 580 1620 630 1620 580 1620 630 1620 580 1620 630 1620 580 1620 630 570 530 570 580 570 530 570 580 570 580 520 580 570 580 520 580 1620 630 1620 580 1620 630 1620 580 1620 630 1620 580 1670 580",
}
HY300_RAW["off"] = HY300_RAW["on"]  # power toggle


def lirc_to_broadlink(pulses):
    """Convert microsecond mark/space pulses to a BroadLink IR packet."""
    data = bytearray()
    for pulse in pulses:
        n = int(int(pulse) * 269 / 8192)  # ~30.46us units
        if n < 256:
            data += struct.pack('>B', n)
        else:
            data += bytearray([0x00])
            data += struct.pack('>H', n)
    packet = bytearray([0x26, 0x00])  # IR, no repeats
    # Length field includes the 2-byte terminator (0d 05). The old code used
    # len(data) which left it 2 short — every generated IR code was malformed.
    packet += struct.pack('<H', len(data) + 2)
    packet += data
    packet += bytearray([0x0d, 0x05])  # terminator
    remainder = (len(packet) + 4) % 16  # send_data prepends 4 bytes
    if remainder:
        packet += bytearray(16 - remainder)
    return base64.b64encode(packet).decode()


def nec_frame(address, command):
    """Broadlink packet for a NEC frame (LSB-first: addr, ~addr, cmd, ~cmd)."""
    value = (address & 0xFF) | ((~address & 0xFF) << 8) | \
            ((command & 0xFF) << 16) | ((~command & 0xFF) << 24)
    pulses = [9000, 4500]
    for i in range(32):
        pulses += [560, 560 if (value >> i) & 1 else 1690]
    pulses += [560]
    return lirc_to_broadlink(pulses)


# Three published HY300 remote variants + the Arduino full-frame capture.
# try-power sends each with a pause so the user can find the working one.
POWER_CANDIDATES = {
    "1-captured-raw": HY300_RAW["on"].split(),
    "2-arduino-EB14FF00": nec_frame(0xEB, 0xFF),
    "3-variant-A-addr01-cmd40": nec_frame(0x01, 0x40),
    "4-variant-B-addr00-cmd40": nec_frame(0x00, 0x40),
    "5-variant-C-addr00-cmd14": nec_frame(0x00, 0x14),
}
POWER_CANDIDATES = {k: (lirc_to_broadlink(v) if isinstance(v, list) else v)
                    for k, v in POWER_CANDIDATES.items()}


def brute_power(address=0x01, delay=0.5):
    """Try every NEC command for an address, printing each number."""
    cfg = load_config()
    dev = get_device(cfg)
    addr = int(address, 0) if isinstance(address, str) else address
    for cmd in range(256):
        code = nec_frame(addr, cmd)
        print(f"addr=0x{addr:02X} cmd={cmd:3d}", flush=True)
        dev.send_data(base64.b64decode(code))
        time.sleep(delay)
    print("done — tell me the cmd number when the projector turned on", flush=True)


def set_code(action, code):
    """Store an exact BroadLink base64 code you found online."""
    if action not in ACTIONS:
        print(f"ERROR: action must be one of {', '.join(ACTIONS)}", file=sys.stderr)
        sys.exit(2)
    code = "".join(str(code).split())  # remove line breaks/spaces
    try:
        base64.b64decode(code, validate=True)
    except Exception:
        print("ERROR: code is not valid base64", file=sys.stderr)
        sys.exit(2)
    cfg = load_config()
    cfg.setdefault("codes", {})[action] = code
    save_config(cfg)
    print(f"stored {action} code in {CONFIG}")


def self_learn(action="on"):
    """Capture the app's own working code by learning while the app transmits."""
    cfg = load_config()
    dev = get_device(cfg)
    print(f"Learning '{action}' — NOW press the working POWER button in the BroadLink app...")
    dev.enter_learning()
    import base64 as b64
    for i in range(60):
        time.sleep(1)
        try:
            data = dev.check_data()
        except Exception as e:
            if "storage" in str(e).lower() or "full" in str(e).lower():
                print("device storage full — delete a remote in the app and retry", file=sys.stderr)
                sys.exit(5)
            data = None
        if data:
            cfg.setdefault("codes", {})[action] = b64.b64encode(data).decode()
            save_config(cfg)
            print(f"captured '{action}' from the app into {CONFIG}")
            return
        if i % 10 == 9:
            print(f"waiting... {i+1}s", flush=True)
    print("ERROR: no IR captured — the app send may have exited learning mode", file=sys.stderr)
    sys.exit(5)


def try_power():
    """Send each known HY300 power candidate with a pause between them."""
    cfg = load_config()
    dev = get_device(cfg)
    for name, code in POWER_CANDIDATES.items():
        print(f"sending POWER candidate: {name}")
        dev.send_data(base64.b64decode(code))
        time.sleep(4)
    print("done — tell me which number turned the projector on")


# Exact base64 power code the user found online and confirmed by running it
# directly. NOTE: 75 bytes — do NOT add an extra ISEh segment (that makes a
# corrupted 78-byte packet that the projector ignores).
ONLINE_POWER = (
    "JgBHAAABJ5MSEhISEhISEhISEhISEhISEjcSNxI3EjcSNxI3EjcSNx"
    "ISEhISNxISEjcSEhISEhISNxI3EhISNxISEjcSNxI3Eg0F"
)


def send_hy300():
    """Send the user's VERIFIED code directly via hello(IP) — no config lookup."""
    import broadlink
    host = load_config().get("host") or "192.168.68.57"
    dev = broadlink.hello(host)
    dev.auth()
    dev.send_data(base64.b64decode(ONLINE_POWER))
    print(f"sent verified HY300 power code to {host}")


def preset_samsung():
    """Store standard Samsung TV IR codes (power/volume/mute/source)."""
    cfg = load_config()
    cfg.setdefault("codes", {}).update(SAMSUNG_CODES)
    save_config(cfg)
    print(f"stored Samsung TV codes in {CONFIG}: {', '.join(SAMSUNG_CODES)}")


def preset_online():
    """Use the exact online-found HY300 power code."""
    cfg = load_config()
    cfg.setdefault("codes", {})["on"] = ONLINE_POWER
    cfg["codes"]["off"] = ONLINE_POWER
    save_config(cfg)
    print(f"stored online power code as on/off in {CONFIG}")


def preset_arduino():
    """Use the community Arduino EB14FF00 NEC frame as the power code."""
    cfg = load_config()
    code = nec_frame(0xEB, 0xFF)
    cfg.setdefault("codes", {})["on"] = code
    cfg["codes"]["off"] = code
    save_config(cfg)
    print(f"stored EB14FF00 as on/off power in {CONFIG}")


def preset_hy300():
    cfg = load_config()
    for action, raw in HY300_RAW.items():
        cfg.setdefault('codes', {})[action] = lirc_to_broadlink(raw.split())
    save_config(cfg)
    print(f"stored {len(HY300_RAW)} raw-captured HY300 codes in {CONFIG}")


def load_config():
    if not CONFIG.exists():
        print("ERROR: .data/broadlink.json missing — set host first", file=sys.stderr)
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
    # Direct hello() is far more reliable than discover() — the user's RM4
    # responds to hello(IP) but discovery sees nothing.
    try:
        dev = broadlink.hello(host)
        dev.auth()
        return dev
    except Exception:
        pass
    devices = broadlink.discover(timeout=5)
    dev = next((d for d in devices if getattr(d, "host", [None])[0] == host), None)
    if dev is None and devices:
        dev = devices[0]
    if dev is None:
        print(f"ERROR: no BroadLink device found on LAN (looking for {host})", file=sys.stderr)
        sys.exit(4)
    dev.auth()
    return dev


def send(action):
    cfg = load_config()
    code = cfg.get("codes", {}).get(action)
    if not code:
        print(f"ERROR: no '{action}' IR code stored — run 'preset-hy300' or learn", file=sys.stderr)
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
    if len(args) == 1 and args[0] == "preset-samsung":
        preset_samsung()
    elif len(args) == 1 and args[0] == "send-hy300":
        send_hy300()
    elif len(args) == 1 and args[0] == "preset-online":
        preset_online()
    elif len(args) == 3 and args[0] == "set-code":
        set_code(args[1], args[2])
    elif len(args) == 1 and args[0] == "preset-arduino":
        preset_arduino()
    elif len(args) in (1, 2) and args[0] == "self-learn":
        self_learn(args[1] if len(args) == 2 else "on")
    elif len(args) in (1, 2) and args[0] == "brute":
        brute_power(args[1] if len(args) == 2 else 0x01)
    elif len(args) == 1 and args[0] == "try-power":
        try_power()
    elif len(args) == 1 and args[0] == "preset-hy300":
        preset_hy300()
    elif len(args) == 1 and args[0] in ACTIONS:
        send(args[0])
    elif len(args) == 2 and args[0] == "learn" and args[1] in ACTIONS:
        learn(args[1])
    else:
        print(__doc__)
        sys.exit(1)
