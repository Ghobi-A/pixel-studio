export const THEME_COOKIE = "pixel-studio-theme";
export type Theme = "dark" | "light";

/** Dark is the studio default; light stays available and is remembered in a cookie so the server renders it without a flash. */
export function parseTheme(value: string | undefined): Theme {
  return value === "light" ? "light" : "dark";
}
