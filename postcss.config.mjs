/**
 * @file postcss.config.mjs
 * @description PostCSS configuration enabling Tailwind CSS v4 processing via
 * `@tailwindcss/postcss`.
 */

/**
 * PostCSS plugin configuration object used by Next.js during CSS compilation.
 */
const config = {
  plugins: {
    // Register Tailwind CSS PostCSS plugin for utility and theme compilation.
    "@tailwindcss/postcss": {},
  },
};

export default config;
