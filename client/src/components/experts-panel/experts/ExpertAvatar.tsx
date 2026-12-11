import { avatarTextColor } from "@/lib/avatar-color";

export const EXPERT_AVATAR_PRESETS: { bg: string; emoji: string }[] = [
  { bg: "#FF6B9D", emoji: "🌸" },
  { bg: "#4FC3F7", emoji: "☀️" },
  { bg: "#81C784", emoji: "🌿" },
  { bg: "#BA68C8", emoji: "⚡" },
  { bg: "#FFB74D", emoji: "🔆" },
  { bg: "#4DB6AC", emoji: "🌊" },
  { bg: "#FF8A80", emoji: "🔴" },
  { bg: "#5C6BC0", emoji: "💎" },
  { bg: "#D4E157", emoji: "🍋" },
  { bg: "#AED581", emoji: "🍀" },
  { bg: "#F06292", emoji: "🌹" },
  { bg: "#7986CB", emoji: "💠" },
  { bg: "#A1887F", emoji: "🪵" },
  { bg: "#90A4AE", emoji: "⚙️" },
  { bg: "#AED581", emoji: "🍃" },
  { bg: "#FFD54F", emoji: "🌟" },
  { bg: "#4DD0E1", emoji: "💧" },
  { bg: "#BA68C8", emoji: "🦄" },
  { bg: "#FF8A65", emoji: "🦊" },
  { bg: "#81D4FA", emoji: "🐬" },
];

export function ExpertAvatar({
  index, name, size = 40, image,
}: {
  index?: number;
  name: string;
  size?: number;
  image?: string;
}) {
  const initial = (name || "?").charAt(0).toUpperCase();
  const presetIndex = (index ?? 0) - 1;
  const preset = presetIndex >= 0 && presetIndex < EXPERT_AVATAR_PRESETS.length ? EXPERT_AVATAR_PRESETS[presetIndex] : null;
  const bg = preset?.bg ?? "#888";
  if (image) return <img className="capability-catalog-portrait" src={image} alt="" width={size} height={size} loading="lazy" />;
  return (
    <span className="colleague-avatar" style={{ width: size, height: size }}>
      <span
        className="colleague-avatar-face"
        style={{ background: bg, color: avatarTextColor(bg), fontSize: size * 0.42, width: size, height: size }}
        title={name}
      >
        {initial}
      </span>
    </span>
  );
}
