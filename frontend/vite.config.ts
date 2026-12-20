/// <reference types="vitest" />

import analog from '@analogjs/platform';
import { defineConfig } from 'vite';

// https://analogjs.org/docs/packages/platform/overview
export default defineConfig(({ mode }) => ({
	base: mode === 'github-pages' ? '/web-lab-6/' : '/',
	build: {
		target: ['es2020'],
	},
	resolve: {
		mainFields: ['module'],
	},
	server: {
		port: 4200,
		proxy: {
			// Node.js service: WebRTC signaling (Lab 6), RAG / assistant / playground (Lab 7)
			'/api/webrtc/sessions': {
				target: 'http://localhost:3001',
				changeOrigin: true,
			},
			'/api/rag': { target: 'http://localhost:3001', changeOrigin: true },
			'/api/assistant': { target: 'http://localhost:3001', changeOrigin: true },
			'/api/playground': { target: 'http://localhost:3001', changeOrigin: true },
			// indexing progress WebSocket
			'/ws': { target: 'ws://localhost:3001', ws: true, changeOrigin: true },
			'/api': {
				target: 'http://localhost:8080',
				changeOrigin: true,
			},
		},
	},
	plugins: [
		analog({
			// GitHub Pages is static hosting; the normal production build uses Nitro SSR.
			ssr: mode !== 'github-pages',
			// Pages are user-specific, so do not bake authenticated or guest content into static files.
			prerender: { routes: [] },
		}),
	],
	test: {
		globals: true,
		environment: 'jsdom',
		setupFiles: ['src/test-setup.ts'],
		include: ['src/**/*.spec.ts'],
		reporters: ['default'],
	},
}));
