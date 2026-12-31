"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import ProfileAvatar from "./ProfileAvatar";
import { setActiveProfileId, useProfiles } from "./profileState";

const CSS = `
.pp { min-height:100vh; background:#141414; color:#fff; position:relative; overflow-x:hidden;
  font-family:"Segoe UI",system-ui,-apple-system,sans-serif; }
.ppHero { position:absolute; top:0; left:0; right:0; height:58vh; background-size:cover;
  background-position:center 22%; opacity:.95; }
.ppHeroFade { position:absolute; inset:0;
  background:linear-gradient(0deg, #141414 1%, rgba(20,20,20,.1) 62%, rgba(0,0,0,.35) 100%),
             linear-gradient(90deg, rgba(0,0,0,.45), transparent 50%); }
.ppContent { position:relative; z-index:1; padding:0 6% 60px; display:flex; flex-direction:column; align-items:center; }
.ppBrand { margin-top:min(50vh, 48vh); color:#e50914; font-weight:900; font-size:22px;
  letter-spacing:1.5px; text-align:center; text-shadow:0 2px 12px rgba(0,0,0,.8); }
.ppFeature { margin-top:12px; color:#eee; font-size:14px; font-weight:700; text-align:center;
  letter-spacing:.3px; text-shadow:0 2px 8px rgba(0,0,0,.9); }
.ppHeading { margin:14px 0 30px; font-size:28px; font-weight:400; color:#ddd; text-align:center; }
.ppGrid { display:flex; flex-wrap:wrap; justify-content:center; gap:22px 26px; max-width:920px; }
.ppTile { width:126px; background:none; border:none; color:#ddd; cursor:pointer; padding:0;
  display:flex; flex-direction:column; align-items:center; gap:10px; font-family:inherit;
  transition:transform .18s ease; position:relative; }
.ppTile:hover { transform:scale(1.07); color:#fff; }
.ppTile .ppAvatarWrap { position:relative; }
.ppTile:hover .ppAvatarWrap::after { content:""; position:absolute; inset:-4px; border:3px solid #fff;
  border-radius:22%; pointer-events:none; }
.ppName { font-size:15px; font-weight:500; max-width:126px; overflow:hidden; text-overflow:ellipsis;
  white-space:nowrap; text-shadow:0 1px 4px rgba(0,0,0,.8); }
.ppPencil { position:absolute; top:-6px; right:-6px; width:30px; height:30px; border-radius:50%;
  background:#e50914; color:#fff; display:flex; alignItems:center; justifyContent:center;
  font-size:14px; border:2px solid #141414; }
.ppAddTile, .ppEditTile { background:none; border:none; cursor:pointer; padding:0; width:126px;
  display:flex; flex-direction:column; align-items:center; gap:10px; color:#ddd; font-family:inherit;
  transition:transform .18s ease; }
.ppAddTile:hover, .ppEditTile:hover { transform:scale(1.07); color:#fff; }
.ppAddIcon { width:100px; height:100px; border-radius:18%; background:#8c7b6b; display:flex;
  alignItems:center; justifyContent:center; font-size:38px; font-weight:300;
  box-shadow:0 6px 20px rgba(0,0,0,.45); }
.ppAddTile:hover .ppAddIcon, .ppEditTile:hover .ppAddIcon { background:#a6917e; }
.ppEditTile .ppName, .ppAddTile .ppName { font-weight:600; }
.ppFooter { margin-top:34px; }
.ppBtn { border:none; border-radius:4px; padding:10px 26px; font-size:14px; font-weight:700;
  cursor:pointer; font-family:inherit; }
.ppBtn.play { background:#fff; color:#141414; }
.ppBtn.ghost { background:#333; color:#fff; margin-left:10px; }
.ppBtn.danger { background:transparent; color:#ff6b6b; border:1px solid #7a2b2b; padding:9px 18px; }
.ppBtn:hover { filter:brightness(1.12); }
.ppError { color:#ff8a8a; background:rgba(120,20,20,.25); border:1px solid #6a2626;
  padding:8px 16px; border-radius:6px; font-size:13px; margin-bottom:18px; }

.ppModal { position:fixed; inset:0; z-index:80; background:rgba(0,0,0,.82); display:flex;
  align-items:center; justify-content:center; padding:18px; overflow-y:auto; }
.ppBox { width:100%; max-width:470px; background:#1c1c1c; border-radius:12px; padding:26px 28px;
  box-shadow:0 24px 80px rgba(0,0,0,.85); }
.ppBox h2 { margin:0 0 18px; font-size:22px; font-weight:800; }
.ppPreview { display:flex; align-items:center; gap:16px; margin-bottom:18px; }
.ppInput { width:100%; box-sizing:border-box; background:#2a2a2a; border:1px solid #444; color:#fff;
  border-radius:6px; padding:11px 14px; font-size:15px; outline:none; font-family:inherit; }
.ppInput:focus { border-color:#e50914; }
.ppLabel { display:block; color:#aaa; font-size:12px; text-transform:uppercase; letter-spacing:1px;
  margin:16px 0 9px; }
.ppAvatars { display:flex; flex-wrap:wrap; gap:9px; }
.ppAvatarOpt { width:50px; height:50px; border-radius:16%; border:2px solid transparent; cursor:pointer;
  display:flex; alignItems:center; justifyContent:center; font-size:25px; padding:0; overflow:hidden; }
.ppAvatarOpt.on { border-color:#fff; transform:scale(1.06); }
.ppAvatarOpt img { width:100%; height:100%; object-fit:cover; }
.ppUpload { display:inline-flex; align-items:center; gap:8px; margin-top:12px; background:#2c2c2c;
  border:1px solid #444; color:#ddd; padding:8px 14px; border-radius:6px; font-size:13px; cursor:pointer; }
.ppUpload:hover { border-color:#888; color:#fff; }
.ppCheck { display:flex; align-items:center; gap:9px; margin-top:18px; color:#bbb; font-size:13px; cursor:pointer; }
.ppActions { display:flex; align-items:center; justify-content:space-between; margin-top:22px; gap:10px; flex-wrap:wrap; }
.ppClose { position:absolute; top:12px; right:14px; background:none; border:none; color:#ccc;
  font-size:22px; cursor:pointer; }
@media (max-width:600px) {
  .ppBrand { margin-top:46vh; }
  .ppHeading { font-size:23px; margin-bottom:24px; }
  .ppGrid { gap:18px 14px; }
  .ppTile, .ppAddTile, .ppEditTile { width:100px; }
  .ppBox { padding:22px 18px; }
}
`;

/** Resize an uploaded image to a small square data URL so profiles.json stays tiny. */
function readImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = c.height = 256;
      const ctx = c.getContext("2d");
      const side = Math.min(img.width, img.height);
      ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read that image")); };
    img.src = url;
  });
}

function Editor({ initial, presets, defaultProfileId, canDelete, busy, onSave, onDelete, onClose }) {
  const [name, setName] = useState(initial?.name || "");
  const [avatar, setAvatar] = useState(initial?.avatar || presets[0]?.emoji || "🦁");
  const [color, setColor] = useState(initial?.color || presets[0]?.color || "#c77d1a");
  const [isDefault, setIsDefault] = useState(!!initial?.id && initial.id === defaultProfileId);
  const [err, setErr] = useState("");
  const fileRef = useRef(null);

  const pickPreset = (p) => { setAvatar(p.emoji); setColor(p.color); };
  const onFile = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      setAvatar(await readImageFile(f));
      setErr("");
    } catch (error) { setErr(error.message); }
  };
  const submit = async (e) => {
    e.preventDefault();
    if (!name.trim()) { setErr("Give this profile a name"); return; }
    setErr("");
    try {
      await onSave({ id: initial?.id, name: name.trim(), avatar, color, default: isDefault });
    } catch (error) { setErr(error.message); }
  };

  return (
    <div className="ppModal" onClick={onClose}>
      <div className="ppBox" style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
        <button className="ppClose" onClick={onClose} aria-label="Close">✕</button>
        <h2>{initial ? "Edit Profile" : "Add Profile"}</h2>
        <form onSubmit={submit}>
          <div className="ppPreview">
            <ProfileAvatar profile={{ avatar, color }} size={88} />
            <input className="ppInput" placeholder="Profile name" value={name}
              onChange={(e) => setName(e.target.value)} maxLength={24} autoFocus />
          </div>
          <span className="ppLabel">Avatar</span>
          <div className="ppAvatars">
            {presets.map((p) => (
              <button type="button" key={p.emoji}
                className={`ppAvatarOpt${avatar === p.emoji ? " on" : ""}`}
                style={{ background: p.color }}
                onClick={() => pickPreset(p)} aria-label={p.emoji}>
                {p.emoji}
              </button>
            ))}
            {(avatar.startsWith("data:image/") || /^https?:\/\//.test(avatar)) && (
              <button type="button" className="ppAvatarOpt on" style={{ background: "#333" }}
                onClick={() => fileRef.current?.click()} title="Current photo">
                <img src={avatar} alt="Custom avatar" />
              </button>
            )}
          </div>
          <input ref={fileRef} type="file" accept="image/*" onChange={onFile} style={{ display: "none" }} />
          <button type="button" className="ppUpload" onClick={() => fileRef.current?.click()}>📷 Upload a photo</button>
          <label className="ppCheck">
            <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
            Use as default profile on TVs &amp; other devices
          </label>
          {err && <div className="ppError" style={{ marginTop: 14, marginBottom: 0 }}>{err}</div>}
          <div className="ppActions">
            <div>
              {canDelete && (
                <button type="button" className="ppBtn danger" disabled={busy} onClick={onDelete}>Delete</button>
              )}
            </div>
            <div>
              <button type="button" className="ppBtn ghost" onClick={onClose}>Cancel</button>
              <button type="submit" className="ppBtn play" disabled={busy}>Save</button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * Netflix-style "Choose Your Profile" screen.
 *  - gate:  shown as a first-run gate on the Home screen until a profile is picked
 *  - next:  where to go after choosing (default "/")
 *  - onSelect: optional callback instead of navigating
 */
export default function ProfilePicker({ gate = false, next = "/", onSelect = null }) {
  const router = useRouter();
  const { profiles, presets, defaultProfileId, maxProfiles, loaded, error: loadError, saveProfile, removeProfile } = useProfiles();
  const [editMode, setEditMode] = useState(false);
  const [editor, setEditor] = useState(undefined); // undefined = closed, null = new, {} = existing
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [hero, setHero] = useState(null);

  useEffect(() => {
    fetch("/api/vod").then((r) => r.json()).then((d) => {
      const items = [...(d?.movies || []), ...(d?.series || [])].filter((x) => x.poster);
      setHero(items[Math.floor(Math.random() * Math.min(items.length, 12))] || null);
    }).catch(() => {});
  }, []);

  const choose = (p) => {
    setActiveProfileId(p.id);
    if (onSelect) onSelect(p);
    else router.push(next || "/");
    router.refresh();
  };

  const doSave = async (body) => {
    setBusy(true);
    try {
      await saveProfile(body);
      setEditor(undefined);
    } finally { setBusy(false); }
  };

  const doDelete = async () => {
    if (!editor?.id) return;
    setBusy(true);
    try {
      await removeProfile(editor.id);
      setEditor(undefined);
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  const message = err || loadError;

  return (
    <div className="pp">
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      {hero?.poster && (
        <div className="ppHero" style={{ backgroundImage: `url(${hero.poster})` }}>
          <div className="ppHeroFade" />
        </div>
      )}
      <div className="ppContent">
        <div className="ppBrand">HOMESTREAM</div>
        {hero?.title && <div className="ppFeature">Now streaming · {hero.title}</div>}
        <h1 className="ppHeading">{editMode ? "Manage Profiles" : "Choose Your Profile"}</h1>
        {message && <div className="ppError">{message}</div>}
        <div className="ppGrid">
          {profiles.map((p) => (
            <button className="ppTile" key={p.id} onClick={() => editMode ? setEditor(p) : choose(p)}
              title={editMode ? `Edit ${p.name}` : `Watch as ${p.name}`}>
              <div className="ppAvatarWrap">
                <ProfileAvatar profile={p} size={100} />
                {editMode && <span className="ppPencil">✎</span>}
              </div>
              <span className="ppName">{p.name}</span>
            </button>
          ))}
          {editMode && profiles.length < maxProfiles && (
            <button className="ppAddTile" onClick={() => setEditor(null)} title="Add profile">
              <div className="ppAddIcon">＋</div>
              <span className="ppName">Add Profile</span>
            </button>
          )}
          {!editMode && (
            <button className="ppEditTile" onClick={() => setEditMode(true)} title="Manage profiles">
              <div className="ppAddIcon">✎</div>
              <span className="ppName">Edit</span>
            </button>
          )}
        </div>
        {editMode && (
          <div className="ppFooter">
            <button className="ppBtn play" onClick={() => setEditMode(false)}>Done</button>
          </div>
        )}
        {!editMode && gate && (
          <div className="ppFooter" style={{ color: "#777", fontSize: 12 }}>
            {defaultProfileId ? "Pick a profile to start watching" : "Add your first profile"}
          </div>
        )}
      </div>
      {loaded && profiles.length === 0 && (
        <div className="ppFooter">
          <button className="ppBtn play" onClick={() => setEditor(null)}>＋ Add your first profile</button>
        </div>
      )}
      {editor !== undefined && (
        <Editor initial={editor} presets={presets} defaultProfileId={defaultProfileId}
          canDelete={!!editor?.id && profiles.length > 1}
          busy={busy} onSave={doSave} onDelete={doDelete} onClose={() => setEditor(undefined)} />
      )}
    </div>
  );
}
