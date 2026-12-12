import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Minimal Vite server that serves the isolated editor harness — no daemon,
// no discovery plugin, no /v1 proxy. Purely for real-browser component tests.
//
// The Tailwind plugin is present only so the GUEST harness page
// (guest.html → guest-main.tsx) can import the app's real stylesheet; the
// mobile layout assertions in guest-mobile.spec.ts are about CSS. The plugin
// injects nothing into pages that do not import that stylesheet, so index.html
// and the nine existing specs render exactly as before.
export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  server: { host: "127.0.0.1", port: 5199 },
});
