import fs from "node:fs/promises";
import path from "node:path";
import { readProfiles } from "./profiles.js";

const PROGRESS_FILE = path.join(
  process.env.HOMESTREAM_DATA_DIR || path.join(process.cwd(), ".data"),
  "progress.json",
);
export const MAX_ITEMS = 40;

export async function readProgress() {
  try {
    const raw = JSON.parse(await fs.readFile(PROGRESS_FILE, "utf8"));
    return { items: [], ...raw };
  } catch {
    return { items: [] };
  }
}

export async function writeProgress(data) {
  await fs.mkdir(path.dirname(PROGRESS_FILE), { recursive: true });
  const tmp = PROGRESS_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data), "utf8");
  await fs.rename(tmp, PROGRESS_FILE);
}

/** Default profile id when a caller doesn't specify one (older clients, TV app). */
export async function defaultProfileId() {
  return (await readProfiles()).defaultProfileId;
}

/** Resolve a profile's Continue Watching list, migrating legacy shared progress once. */
export function itemsForProfile(data, profileId) {
  if (!data.byProfile || typeof data.byProfile !== "object" || Array.isArray(data.byProfile)) {
    data.byProfile = {};
  }
  if (!Array.isArray(data.byProfile[profileId])) {
    // First profile to touch progress inherits the old shared row; newer
    // profiles start with their own clean history.
    data.byProfile[profileId] = Object.keys(data.byProfile).length === 0 && Array.isArray(data.items)
      ? data.items.slice(0, MAX_ITEMS)
      : [];
  }
  return data.byProfile[profileId];
}

export async function deleteProfileProgress(profileId) {
  const data = await readProgress();
  if (data.byProfile) delete data.byProfile[profileId];
  await writeProgress(data);
}
