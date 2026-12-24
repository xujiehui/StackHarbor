'use strict';

(() => {
  const storageKey = 'nightshift-theme';
  const defaultTheme = 'jade';
  const schemes = { paper: 'light', sage: 'light', sand: 'light', jade: 'dark', midnight: 'dark', ocean: 'dark', dusk: 'dark' };
  const legacyThemes = { emerald: 'midnight', amber: 'sand' };
  const root = document.documentElement;

  function applyTheme(theme) {
    root.dataset.theme = theme;
    root.dataset.scheme = schemes[theme];
  }

  // Restore before styles are applied, so alternate themes do not flash the default palette.
  try {
    const savedTheme = localStorage.getItem(storageKey);
    const migratedTheme = Object.hasOwn(legacyThemes, savedTheme) ? legacyThemes[savedTheme] : savedTheme;
    applyTheme(Object.hasOwn(schemes, migratedTheme) ? migratedTheme : defaultTheme);
  } catch {
    applyTheme(defaultTheme);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const themeSelect = document.getElementById('themeSelect');
    const previews = document.getElementById('themePreviews');
    for (const option of themeSelect.options) {
      const preview = document.createElement('button');
      preview.type = 'button';
      preview.dataset.preview = option.value;
      preview.title = `${option.parentElement.label} · ${option.textContent}`;
      preview.setAttribute('aria-label', preview.title);
      const miniature = document.createElement('span');
      miniature.className = 'harbor-theme-preview';
      miniature.setAttribute('aria-hidden', 'true');
      for (let index = 0; index < 3; index++) miniature.append(document.createElement('i'));
      const label = document.createElement('span');
      label.className = 'harbor-theme-label';
      const name = document.createElement('strong');
      name.textContent = option.textContent;
      const scheme = document.createElement('span');
      scheme.textContent = option.parentElement.label;
      label.append(name, scheme);
      preview.append(miniature, label);
      preview.addEventListener('click', () => {
        themeSelect.value = option.value;
        themeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      previews.append(preview);
    }
    function updatePreviews() {
      for (const preview of previews.children) {
        preview.setAttribute('aria-pressed', String(preview.dataset.preview === root.dataset.theme));
      }
    }
    themeSelect.value = root.dataset.theme || defaultTheme;
    updatePreviews();
    themeSelect.addEventListener('change', () => {
      const selectedTheme = themeSelect.value;
      if (!Object.hasOwn(schemes, selectedTheme)) return;
      applyTheme(selectedTheme);
      updatePreviews();
      try {
        localStorage.setItem(storageKey, selectedTheme);
      } catch {
        // The live theme remains active even if it cannot be saved.
      }
    });
  }, { once: true });
})();
