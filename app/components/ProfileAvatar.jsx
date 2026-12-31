"use client";

/** Renders a profile avatar: a photo/data URL or a preset emoji on its color tile. */
export default function ProfileAvatar({ profile, size = 96, className = "", style = {} }) {
  const avatar = String(profile?.avatar || "🦁");
  const isPhoto = avatar.startsWith("data:image/") || /^https?:\/\//.test(avatar);
  const base = {
    width: size,
    height: size,
    borderRadius: "18%",
    overflow: "hidden",
    background: isPhoto ? "#262626" : (profile?.color || "#c77d1a"),
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "0 0 auto",
    boxShadow: "0 6px 20px rgba(0,0,0,.45)",
    ...style,
  };
  return (
    <div className={className} style={base}>
      {isPhoto ? (
        <img src={avatar} alt={profile?.name || ""} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
      ) : (
        <span style={{ fontSize: Math.round(size * 0.52), lineHeight: 1, userSelect: "none" }}>{avatar}</span>
      )}
    </div>
  );
}
