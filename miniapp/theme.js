function luminance(hex) {
  const channels = hex
    .slice(1)
    .match(/../g)
    .map((c) => parseInt(c, 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
export function applyTheme(root) {
  const host = window.Telegram?.WebApp,
    mode = host?.colorScheme || document.documentElement.dataset.theme,
    dark = mode === "dark";
  const valid = (v) => /^#[\da-f]{6}$/i.test(v);
  const { button_color: color, button_text_color: label } = host?.themeParams || {};
  const accent = valid(color) ? color : dark ? "#69dace" : "#08726e";
  const lum = luminance(accent);
  const text =
    valid(label) && ratio(lum, luminance(label)) >= 4.5
      ? label
      : ratio(lum, luminance("#fafffe")) >= 4.5
        ? "#fafffe"
        : ratio(lum, luminance("#071822")) >= 4.5
          ? "#071822"
          : lum > 0.179
            ? "#010202"
            : "#fefefe";
  root.dataset.theme = mode;
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--on-accent", text);
}
