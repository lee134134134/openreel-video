/** @type {import('tailwindcss').Config} */
const rgb = (v) => `rgb(var(${v}) / <alpha-value>)`;

export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        // Apple system grays replace Tailwind's zinc so every existing
        // zinc-* surface inherits the Apple neutral scale.
        zinc: {
          950: "#0a0a0c",
          900: "#1c1c1e",
          800: "#2c2c2e",
          700: "#3a3a3c",
          600: "#48484a",
          500: "#636366",
          400: "#8e8e93",
          300: "#aeaeb2",
          200: "#d1d1d6",
          100: "#e5e5ea",
        },
        base: rgb("--bg-base"),
        panel: rgb("--bg-panel"),
        elev1: rgb("--bg-elev-1"),
        elev2: rgb("--bg-elev-2"),
        inputbg: rgb("--bg-input"),
        hover: rgb("--bg-hover"),
        selected: rgb("--bg-selected"),
        border: {
          subtle: rgb("--b-subtle"),
          DEFAULT: rgb("--b-default"),
          strong: rgb("--b-strong"),
        },
        text: {
          primary: rgb("--t-primary"),
          secondary: rgb("--t-secondary"),
          tertiary: rgb("--t-tertiary"),
          disabled: rgb("--t-disabled"),
        },
        accent: {
          DEFAULT: rgb("--accent"),
          2: rgb("--accent-2"),
        },
        ok: rgb("--ok"),
        warn: rgb("--warn"),
        error: rgb("--error"),
        info: rgb("--info"),
      },
      fontFamily: {
        sans: ["-apple-system", "BlinkMacSystemFont", '"SF Pro Text"', '"SF Pro Display"', '"PingFang SC"', '"Microsoft YaHei"', "system-ui", "sans-serif"],
        mono: ["ui-monospace", '"SF Mono"', "Menlo", "monospace"],
      },
      borderRadius: {
        none: "0px",
        xs: "5px",
        sm: "8px",
        md: "11px",
        lg: "18px",
        xl: "18px",
        full: "9999px",
      },
      boxShadow: {
        node: "none",
        "node-selected": "none",
        float: "none",
      },
    },
  },
  plugins: [],
};
