"use client";

import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "homestream.profileId";
export const PROFILE_EVENT = "homestream:profile";

/** Active profile is per-browser (stored locally) so each device picks its own
 *  profile, while the profile list and their progress live on the server. */
export function getActiveProfileId() {
  try { return localStorage.getItem(STORAGE_KEY) || ""; } catch { return ""; }
}

export function setActiveProfileId(id) {
  try { localStorage.setItem(STORAGE_KEY, id); } catch {}
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PROFILE_EVENT, { detail: id }));
  }
}

export function useActiveProfileId() {
  const [id, setId] = useState("");
  useEffect(() => {
    setId(getActiveProfileId());
    const sync = () => setId(getActiveProfileId());
    window.addEventListener(PROFILE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(PROFILE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return id;
}

export function useProfiles() {
  const [profiles, setProfiles] = useState([]);
  const [presets, setPresets] = useState([]);
  const [defaultProfileId, setDefaultProfileId] = useState("");
  const [maxProfiles, setMaxProfiles] = useState(8);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");

  const reload = useCallback(async () => {
    try {
      const res = await fetch("/api/profiles", { cache: "no-store" });
      const d = await res.json();
      if (res.ok) {
        setProfiles(d.profiles || []);
        setLoaded(true);
        setPresets(d.presets || []);
        setDefaultProfileId(d.defaultProfileId || "");
        setMaxProfiles(d.maxProfiles || 8);
        setError("");
        return d;
      }
      setError(d.error || "Couldn't load profiles");
    } catch {
      setError("Couldn't load profiles");
      setLoaded(true);
    }
    return null;
  }, []);

  useEffect(() => { reload(); }, [reload]);

  const saveProfile = useCallback(async (body) => {
    const res = await fetch("/api/profiles", {
      method: body.id ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "Couldn't save profile");
    await reload();
    return d.profile;
  }, [reload]);

  const removeProfile = useCallback(async (id) => {
    const res = await fetch("/api/profiles", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "Couldn't delete profile");
    await reload();
    return d;
  }, [reload]);

  return { profiles, presets, defaultProfileId, maxProfiles, loaded, error, reload, saveProfile, removeProfile };
}
