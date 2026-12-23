'use strict';

const path = require('path');

const themeColor = (token) => `rgb(var(--theme-${token}) / <alpha-value>)`;

function statusPalette(token) {
  const ink = themeColor(`${token}-text`);
  return { 200: ink, 300: ink, 400: ink, 500: themeColor(token) };
}

module.exports = {
  content: [path.join(__dirname, '../src/renderer/*.{html,js}')],
  darkMode: 'class',
  theme: {
    extend: {
      fontFamily: {
        sans: ['system-ui', '-apple-system', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      colors: {
        obsidian: {
          950: themeColor('surface-950'),
          900: themeColor('surface-900'),
          850: themeColor('surface-850'),
          800: themeColor('surface-800'),
          700: themeColor('surface-700'),
        },
        accent: {
          200: themeColor('accent-300'),
          300: themeColor('accent-300'),
          400: themeColor('accent-400'),
          500: themeColor('accent-500'),
        },
        slate: {
          100: themeColor('text'),
          200: themeColor('text'),
          300: themeColor('text'),
          400: themeColor('muted'),
          500: themeColor('muted'),
          600: themeColor('muted'),
          700: themeColor('outline'),
          800: themeColor('line'),
        },
        emerald: statusPalette('success'),
        amber: statusPalette('warning'),
        rose: statusPalette('danger'),
        sky: statusPalette('info'),
        indigo: statusPalette('verify'),
      },
    },
  },
};
