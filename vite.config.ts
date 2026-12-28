import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

function readNodeRequestBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))))
    req.on('error', reject)
  })
}

function devFsrsOptimizeApiPlugin(mode: string): Plugin {
  return {
    name: 'kioku-dev-fsrs-optimize-api',
    apply: 'serve',
    configureServer(server) {
      const env = loadEnv(mode, process.cwd(), '')
      if (!process.env.SUPABASE_URL && env.SUPABASE_URL) {
        process.env.SUPABASE_URL = env.SUPABASE_URL
      }
      if (!process.env.VITE_SUPABASE_URL && env.VITE_SUPABASE_URL) {
        process.env.VITE_SUPABASE_URL = env.VITE_SUPABASE_URL
      }
      if (!process.env.SUPABASE_ANON_KEY && env.SUPABASE_ANON_KEY) {
        process.env.SUPABASE_ANON_KEY = env.SUPABASE_ANON_KEY
      }
      if (
        !process.env.VITE_SUPABASE_PUBLISHABLE_KEY &&
        env.VITE_SUPABASE_PUBLISHABLE_KEY
      ) {
        process.env.VITE_SUPABASE_PUBLISHABLE_KEY =
          env.VITE_SUPABASE_PUBLISHABLE_KEY
      }

      server.middlewares.use(
        '/api/fsrs/optimize',
        async (
          req: IncomingMessage,
          res: ServerResponse,
          next: () => void,
        ) => {
          const urlPath = (req.url ?? '/').split('?')[0]
          if (urlPath !== '/' && urlPath !== '') {
            next()
            return
          }

          if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
            res.statusCode = 405
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ error: 'Method Not Allowed' }))
            return
          }

          try {
            const bodyBytes = await readNodeRequestBody(req)
            const headers = new Headers()
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === 'string') {
                headers.set(key, value)
              } else if (Array.isArray(value)) {
                headers.set(key, value.join(', '))
              }
            }

            const host = req.headers.host ?? 'localhost:5173'
            const webRequest = new Request(
              `http://${host}/api/fsrs/optimize`,
              {
                method: 'POST',
                headers,
                body: bodyBytes.byteLength > 0 ? Buffer.from(bodyBytes) : null,
              },
            )

            const mod = (await server.ssrLoadModule(
              '/api/fsrs/optimize.ts',
            )) as {
              POST?: (request: Request) => Promise<Response>
            }

            if (typeof mod.POST !== 'function') {
              res.statusCode = 500
              res.setHeader('Content-Type', 'application/json; charset=utf-8')
              res.end(
                JSON.stringify({ error: 'Optimizer POST handler not found.' }),
              )
              return
            }

            const webResponse = await mod.POST(webRequest)
            res.statusCode = webResponse.status
            webResponse.headers.forEach((value, key) => {
              res.setHeader(key, value)
            })
            const responseBuf = Buffer.from(await webResponse.arrayBuffer())
            res.end(responseBuf)
          } catch (err: unknown) {
            const message =
              err instanceof Error
                ? err.message
                : 'Dev API middleware failed.'
            res.statusCode = 500
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ error: message }))
          }
        },
      )
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  optimizeDeps: {
    exclude: ['@open-spaced-repetition/binding'],
  },
  plugins: [
    devFsrsOptimizeApiPlugin(mode),
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'favicon.svg',
        'pwa-192x192.png',
        'pwa-512x512.png',
        'pwa-512x512-maskable.png',
      ],
      manifest: {
        name: 'Kioku',
        short_name: 'Kioku',
        description: 'Japanese-inspired FSRS-7 spaced repetition flashcards',
        display: 'standalone',
        start_url: '/',
        theme_color: '#141413',
        background_color: '#141413',
        icons: [
          {
            src: '/pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/pwa-512x512-maskable.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        navigateFallbackDenylist: [/^\/api\//],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        runtimeCaching: [
          {
            // Never cache Kioku serverless API endpoints
            urlPattern: /^\/api\/.*/i,
            handler: 'NetworkOnly',
          },
          {
            // Cache uploaded custom fonts in the public fonts bucket
            urlPattern:
              /^https:\/\/[^/]+\.supabase\.co\/storage\/v1\/object\/public\/fonts\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'kioku-user-fonts',
              expiration: {
                maxEntries: 50,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            // Never cache Supabase REST, Auth, Realtime, or Functions requests
            urlPattern: /^https:\/\/[^/]+\.supabase\.co\/.*/i,
            handler: 'NetworkOnly',
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'google-fonts-stylesheets',
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-webfonts',
              expiration: {
                maxEntries: 30,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
    }),
  ],
}))
