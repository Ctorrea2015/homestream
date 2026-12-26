"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** Live phone view served from HomeStream itself (port 3000 / Tailscale).
 *  No extra viewer port, TLS certs or second service needed. */
export default function PhonePage() {
  const [shot, setShot] = useState("");
  const [natural, setNatural] = useState({ w: 0, h: 0 });
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState("");
  const [text, setText] = useState("");
  const [watcher, setWatcher] = useState({ active: false, swipes: 0 });
  const [waiting, setWaiting] = useState(false);
  const [waitDetail, setWaitDetail] = useState("");
  const [loop, setLoop] = useState({ active: false, cycles: 0, repeat: 0 });
  const [lastAction, setLastAction] = useState(null);
  const [autoPoll, setAutoPoll] = useState(true);
  const alive = useRef(true);

  const call = useCallback(async (body, showBusy = true) => {
    if (showBusy) setBusy(true);
    try {
      const r = await fetch("/api/phone/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (j.watcher) setWatcher(j.watcher);
      if (j.loop) setLoop(j.loop);
      if (j.prepared) { setWaiting(!!j.prepared.active); setWaitDetail(j.prepared.detail || ""); }
      if (body.action && !["status", "start_reels", "stop_reels", "start_loop", "stop_loop", "prepare", "clear_wait", "stop", "screenshot"].includes(body.action)) {
        setLastAction(body);
      }
      if (j.screenshot) setShot(j.screenshot);
      if (j.needsApproval) setToken(j.token || "");
      else if (body.action === "approve" || body.action === "deny" || j.ok) setToken("");
      if (j.error || j.output || j.summary) setReply(j.needsApproval ? j.error : (j.error || j.output || "ok"));
      return j;
    } catch (e) {
      setReply(String(e?.message || e));
      return {};
    } finally {
      if (showBusy) setBusy(false);
    }
  }, []);

  // Poll the screen like a live viewer. Daemon task pause/takeover applies to
  // each call, so pausing the task freezes Missy's actions here too.
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!autoPoll) return;
    const t = setInterval(() => { if (alive.current && !busy) call({ action: "screenshot" }, false); }, 2500);
    return () => clearInterval(t);
  }, [autoPoll, busy, call]);
  useEffect(() => { call({ action: "status" }, false); }, [call]);

  const onImageClick = (e) => {
    if (!natural.w || busy) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.round((e.clientX - rect.left) / rect.width * natural.w);
    const y = Math.round((e.clientY - rect.top) / rect.height * natural.h);
    call({ action: "tap", x, y });
  };

  const btn = (label, body) => (
    <button key={label} disabled={busy} onClick={() => call(body)}
      className="px-3 py-2 rounded-lg text-xs font-semibold border border-orange-500/40 bg-orange-500/10 text-orange-300 hover:bg-orange-500/20 disabled:opacity-40">
      {label}
    </button>
  );

  return (
    <main className="min-h-screen bg-gradient-to-b from-[#1f0a14] to-[#0a0508] text-white p-4 flex flex-col items-center gap-3">
      <div className="w-full max-w-md flex items-center justify-between">
        <div>
          <h1 className="text-lg font-mono font-bold text-orange-400">MISSY · PHONE VIEW</h1>
          <p className="text-[11px] text-white/45">Tap the screen to tap · live over HomeStream</p>
        </div>
        <label className="text-xs text-white/60 flex items-center gap-1.5">
          <input type="checkbox" checked={autoPoll} onChange={(e) => setAutoPoll(e.target.checked)} />
          Live
        </label>
      </div>

      <div className="w-full max-w-md rounded-2xl border border-orange-500/30 bg-white/5 p-3 flex flex-col items-center">
        {shot ? (
          <img src={shot} alt="iPhone screen" onClick={onImageClick}
            onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            className="max-h-[62vh] w-auto rounded-xl border border-orange-500/25 cursor-crosshair select-none" />
        ) : (
          <div className="h-64 flex items-center justify-center text-sm text-white/40">Waiting for phone screenshot…</div>
        )}
      </div>

      {(waiting || waitDetail) && (
        <div className="w-full max-w-md rounded-xl border border-green-500/40 bg-green-500/10 p-3 flex items-center gap-3">
          <div className="flex-1">
            <div className={`text-xs font-bold ${waiting ? "text-green-300" : "text-red-300"}`}>
              {waiting ? "WAITING FOR INSTRUCTIONS" : "PHONE NOT READY"}
            </div>
            {waitDetail && <div className="text-[11px] text-white/60">{waitDetail}</div>}
            <div className="text-[10px] text-white/40 mt-1">Pause the task on the control page to freeze Missy completely.</div>
          </div>
          <button onClick={async () => {
            await call({ action: "clear_wait" }, false);
            setWaiting(false); setWaitDetail("");
          }} className="px-3 py-1.5 rounded-lg text-xs font-bold bg-red-500/80 text-white">Stop</button>
        </div>
      )}

      {loop.active && (
        <div className="w-full max-w-md flex items-center justify-between rounded-lg border border-orange-500/40 bg-orange-500/10 px-3 py-2 text-xs text-orange-300">
          <span>Loop {loop.cycles}/{loop.repeat} · {loop.lastStep || "running"}</span>
          <button onClick={() => call({ action: "stop_loop" }, false)} className="font-bold underline">Stop loop</button>
        </div>
      )}

      {reply && <p className="w-full max-w-md text-xs text-white/70 font-mono break-words">{reply}</p>}

      {token && (
        <div className="w-full max-w-md flex gap-2">
          <button onClick={() => call({ action: "approve", approve: token })}
            className="flex-1 py-2 rounded-lg text-xs font-bold bg-orange-500 text-black">Approve {token}</button>
          <button onClick={() => call({ action: "deny", approve: token })}
            className="flex-1 py-2 rounded-lg text-xs font-bold bg-white/10 text-white">Deny</button>
        </div>
      )}

      <div className="w-full max-w-md flex flex-wrap gap-2">
        {btn("✋ Prepare & wait", { action: "prepare" })}
        {btn("↻ Refresh", { action: "screenshot" })}
        {btn("↑ Swipe", { action: "swipe", direction: "up" })}
        {btn("↓ Swipe", { action: "swipe", direction: "down" })}
        {btn("Home", { action: "press", button: "home" })}
        {btn("Lock", { action: "press", button: "lock" })}
        {btn("Vol +", { action: "press", button: "volume_up" })}
        {btn("Vol −", { action: "press", button: "volume_down" })}
        {watcher.active
          ? btn(`■ Stop Reels (${watcher.swipes})`, { action: "stop_reels" })
          : btn("▶ Auto Reels", { action: "start_reels" })}
        {lastAction && (
          <button disabled={busy || loop.active} onClick={() => call({ action: "start_loop", steps: [lastAction], repeat: 5 })}
            className="px-3 py-2 rounded-lg text-xs font-semibold border border-orange-500/40 bg-orange-500/10 text-orange-300 hover:bg-orange-500/20 disabled:opacity-40">
            ↻ Repeat ×5
          </button>
        )}
      </div>

      <form className="w-full max-w-md flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          call({ action: "tap", text: text.trim() });
          setText("");
        }}>
        <input value={text} onChange={(e) => setText(e.target.value)}
          placeholder="Tap element by text, or type below…"
          className="flex-1 px-3 py-2 rounded-lg text-xs bg-white/10 border border-white/15 outline-none" />
        <button type="submit" disabled={busy || !text.trim()}
          className="px-3 py-2 rounded-lg text-xs font-bold bg-orange-500 text-black disabled:opacity-40">Tap</button>
        <button type="button" disabled={busy || !text.trim()}
          onClick={() => { call({ action: "type", text: text.trim() }); setText(""); }}
          className="px-3 py-2 rounded-lg text-xs font-bold border border-orange-500/40 text-orange-300 disabled:opacity-40">Type</button>
      </form>
    </main>
  );
}
