import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  envDir: "../..",
  server: { host: "127.0.0.1", port: 5001, strictPort: true },
});
