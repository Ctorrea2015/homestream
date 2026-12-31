import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

export const PROFILES_FILE = path.join(
  process.env.HOMESTREAM_DATA_DIR || path.join(process.cwd(), ".data"),
  "profiles.json",
);
export const MAX_PROFILES = 8;

/** Preset avatars: emoji + matching tile background color. */
export const AVATAR_PRESETS = [
  { emoji: "🦁", color: "#c77d1a" },
  { emoji: "🐼", color: "#3b7ea1" },
  { emoji: "👑", color: "#8e44ad" },
  { emoji: "🦊", color: "#d35400" },
  { emoji: "🐯", color: "#d48806" },
  { emoji: "🐨", color: "#4b7b8c" },
  { emoji: "🦄", color: "#b35c9b" },
  { emoji: "🐙", color: "#7c4d8d" },
  { emoji: "🤖", color: "#3d6b99" },
  { emoji: "👾", color: "#4c9a6a" },
  { emoji: "🎬", color: "#b03a48" },
  { emoji: "⭐", color: "#697586" },
];

const PRESET_EMOJIS = new Set(AVATAR_PRESETS.map((a) => a.emoji));

function defaultProfiles() {
  return [{
    id: "main",
    name: "Main",
    avatar: "🦁",
    color: "#c77d1a",
    createdAt: new Date().toISOString(),
  }];
}

export async function readProfiles() {
  try {
    const raw = JSON.parse(await fs.readFile(PROFILES_FILE, "utf8"));
    const profiles = Array.isArray(raw?.profiles) ? raw.profiles : [];
    if (profiles.length === 0) return { profiles: defaultProfiles(), defaultProfileId: "main" };
    return {
      profiles,
      defaultProfileId: typeof raw.defaultProfileId === "string" && profiles.some((p) => p.id === raw.defaultProfileId)
        ? raw.defaultProfileId
        : profiles[0].id,
    };
  } catch {
    return { profiles: defaultProfiles(), defaultProfileId: "main" };
  }
}

export async function writeProfiles(data) {
  await fs.mkdir(path.dirname(PROFILES_FILE), { recursive: true });
  const tmp = PROFILES_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tmp, PROFILES_FILE);
}

/** Validate one profile's editable fields; never trust client input verbatim. */
export function sanitizeProfile(input, existing = null) {
  const name = String(input?.name ?? existing?.name ?? "").trim().replace(/\s+/g, " ").slice(0, 24);
  if (!name) throw new Error("Give this profile a name");

  let avatar = String(input?.avatar ?? existing?.avatar ?? "🦁").trim();
  const isPhoto = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar)
    || /^https?:\/\/\S+$/.test(avatar);
  if (avatar.length > 400_000 || (!isPhoto && !PRESET_EMOJIS.has(avatar))) {
    avatar = existing?.avatar && (PRESET_EMOJIS.has(existing.avatar) || /^data:image\//.test(existing.avatar))
      ? existing.avatar
      : "🦁";
  }

  const colorRaw = String(input?.color ?? existing?.color ?? "#c77d1a").trim();
  const color = /^#[0-9a-fA-F]{6}$/.test(colorRaw) ? colorRaw : (existing?.color || "#c77d1a");

  return {
    id: existing?.id || "p_" + crypto.randomBytes(6).toString("hex"),
    name,
    avatar,
    color,
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
}
