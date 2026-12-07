import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.API_URL ?? "http://localhost:8080";

export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ["source"] },
  server: {
    port: 5173,
    proxy: { "/v1": api, "/mcp": api, "/healthz": api },
  },
  build: { outDir: "dist", sourcemap: true },
});
