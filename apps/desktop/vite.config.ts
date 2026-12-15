import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The desktop shell never talks to the network. Dev server binds the local
// loopback only (Tauri `devUrl` points here); the build is fully static.
export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  clearScreen: false,
});
