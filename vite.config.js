import { defineConfig } from 'vite';

export default defineConfig({
  // Bind IPv4 explicitly: the default `localhost` binds ::1 only on macOS,
  // which the capture harness (127.0.0.1) cannot reach.
  // `hmr: false` when the capture harness owns the server (OW_NO_HMR=1): a file
  // saved by a concurrently-working agent otherwise reloads the page mid-capture
  // and playwright fails with "Execution context was destroyed".
  server: {
    // `npm run dev` stays on loopback; the preview sandbox needs 0.0.0.0
    // (`OW_HOST=0.0.0.0 npm run dev`).
    host: process.env.OW_HOST || '127.0.0.1',
    port: 5173,
    strictPort: true,
    hmr: process.env.OW_NO_HMR ? false : undefined,
    // Vite rejects any Host header that is not localhost / an IP literal. The
    // dev server is also reached through the sandbox preview proxy
    // (`<port>-<sandbox>.e2b.app`), which sends that host in the header; the
    // `allowedHosts` list accepts it while keeping DNS-rebinding defence for
    // everything else. Set OW_ALLOW_ANY_HOST=1 to disable the check entirely.
    allowedHosts: process.env.OW_ALLOW_ANY_HOST ? true : ['.e2b.app'],
  },
  // The preview server hosts the production bundle (one 1.6 MB file gzipped to
  // ~500 KB) instead of ~140 unbundled dev modules / 14.6 MB. Through the
  // sandbox preview proxy that is the difference between a game that opens in a
  // few seconds and one that sits on "LOADING 0%" for a minute.
  preview: {
    host: process.env.OW_HOST || '127.0.0.1',
    port: 4173,
    allowedHosts: process.env.OW_ALLOW_ANY_HOST ? true : ['.e2b.app'],
  },
  build: { target: 'es2022', sourcemap: true, chunkSizeWarningLimit: 4096 },
  // Large binary game assets served verbatim.
  assetsInclude: ['**/*.ktx2', '**/*.hdr', '**/*.exr', '**/*.bin', '**/*.glb'],
});
