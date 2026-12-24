import { defineConfig } from 'vite';
// Spatius 官方 Vite 插件：负责把 AvatarKit 的 .wasm 以正确 MIME 提供、
// 并在构建时复制 WASM 产物。缺少它常见表现为 .wasm 404 或 MIME 报错。
import { avatarkitVitePlugin } from '@spatius/avatarkit/vite';

export default defineConfig({
  plugins: [avatarkitVitePlugin()],
  server: {
    port: 5180,
    // 前端 /api 请求代理到本地 Node 后端，开发时避免跨域
    proxy: {
      '/api': {
        target: 'http://localhost:8787',
        changeOrigin: true,
      },
    },
  },
});
