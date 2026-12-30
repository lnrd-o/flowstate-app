// App colour themes: one list for settings validation, the menu, the settings dialog and the setup wizard.
// Each id is a [data-theme="<id>"] block in styles/tokens.css, theme-gold.css or theme-extra.css. Label keys: settings.theme<Id>, menu.theme<Id>.
export const THEMES = Object.freeze(['dark', 'light', 'graphite', 'gold', 'ocean', 'forest', 'crimson', 'tokyo', 'mocha', 'nord']);
export const isTheme = (v) => THEMES.includes(v);
/** 'tokyo' -> 'themeTokyo' (i18n leaf key). */
export const themeKey = (id) => 'theme' + id[0].toUpperCase() + id.slice(1);
