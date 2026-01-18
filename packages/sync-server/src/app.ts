import fs, { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';

import { bootstrap } from './account-db';
import * as accountApp from './app-account';
import * as adminApp from './app-admin';
import * as corsApp from './app-cors-proxy';
import * as goCardlessApp from './app-gocardless/app-gocardless';
import * as openidApp from './app-openid';
import * as pluggai from './app-pluggyai/app-pluggyai';
import * as secretApp from './app-secrets';
import * as simpleFinApp from './app-simplefin/app-simplefin';
import * as syncApp from './app-sync';
import { config } from './load-config';

const app = express();

// Normalize base path: ensure it starts with / and doesn't end with / (unless it's just /)
function normalizeBasePath(basePath: string): string {
  let normalized = basePath.trim();
  if (!normalized.startsWith('/')) {
    normalized = '/' + normalized;
  }
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

const basePath = normalizeBasePath(config.get('basePath') as string);

process.on('unhandledRejection', reason => {
  console.log('Rejection:', reason);
});

app.disable('x-powered-by');
app.set('strict routing', true);
app.use(cors());
app.set('trust proxy', config.get('trustedProxies'));
// Rate limiting disabled - handled by Caddy reverse proxy
// if (process.env.NODE_ENV !== 'development') {
//   app.use(
//     rateLimit({
//       windowMs: 60 * 1000,
//       max: 500,
//       legacyHeaders: false,
//       standardHeaders: true,
//     }),
//   );
// }

app.use(express.json({ limit: `${config.get('upload.fileSizeLimitMB')}mb` }));

app.use(
  express.raw({
    type: 'application/actual-sync',
    limit: `${config.get('upload.fileSizeSyncLimitMB')}mb`,
  }),
);

app.use(
  express.raw({
    type: 'application/encrypted-file',
    limit: `${config.get('upload.syncEncryptedFileSizeLimitMB')}mb`,
  }),
);

app.use(`${basePath}/sync`, syncApp.handlers);
app.use(`${basePath}/account`, accountApp.handlers);
app.use(`${basePath}/gocardless`, goCardlessApp.handlers);
app.use(`${basePath}/simplefin`, simpleFinApp.handlers);
app.use(`${basePath}/pluggyai`, pluggai.handlers);
app.use(`${basePath}/secret`, secretApp.handlers);

if (config.get('corsProxy.enabled')) {
  app.use(`${basePath}/cors-proxy`, corsApp.handlers);
}

app.use(`${basePath}/admin`, adminApp.handlers);
app.use(`${basePath}/openid`, openidApp.handlers);

app.get(`${basePath}/mode`, (req, res) => {
  res.send(config.get('mode'));
});

app.get(`${basePath}/info`, (_req, res) => {
  function findPackageJson(startDir: string) {
    // find the nearest package.json file while traversing up the directory tree
    let currentPath = startDir;
    let directoriesSearched = 0;
    const pathRoot = resolve(currentPath, '/');
    try {
      while (currentPath !== pathRoot && directoriesSearched < 5) {
        const packageJsonPath = resolve(currentPath, 'package.json');
        if (fs.existsSync(packageJsonPath)) {
          const packageJson = JSON.parse(
            readFileSync(packageJsonPath, 'utf-8'),
          );

          if (packageJson.name === '@actual-app/sync-server') {
            return packageJson;
          }
        }

        currentPath = resolve(join(currentPath, '..')); // Move up one directory
        directoriesSearched++;
      }
    } catch (error) {
      console.error('Error while searching for package.json:', error);
    }

    return null;
  }

  const dirname = resolve(fileURLToPath(import.meta.url), '../');
  const packageJson = findPackageJson(dirname);

  res.status(200).json({
    build: {
      name: packageJson?.name,
      description: packageJson?.description,
      version: packageJson?.version,
    },
  });
});

app.get(`${basePath}/health`, (_req, res) => {
  res.status(200).json({ status: 'UP' });
});

app.get(`${basePath}/metrics`, (_req, res) => {
  res.status(200).json({
    mem: process.memoryUsage(),
    uptime: process.uptime(),
  });
});

// The web frontend
app.use((req, res, next) => {
  res.set('Cross-Origin-Opener-Policy', 'same-origin');
  res.set('Cross-Origin-Embedder-Policy', 'require-corp');
  // Required for COEP - allows same-origin requests to fetch these resources
  res.set('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});
if (process.env.NODE_ENV === 'development') {
  console.log(
    'Running in development mode - Proxying frontend routes to React Dev Server',
  );

  // Imported within Dev block to allow dev dependency in package.json (reduces package size in production)
  const httpProxyMiddleware = await import('http-proxy-middleware');

  app.use(
    httpProxyMiddleware.createProxyMiddleware({
      target: 'http://localhost:3001',
      changeOrigin: true,
      ws: true,
    }),
  );
} else {
  console.log('Running in production mode - Serving static React app');
  console.log(`Base path: ${basePath}`);

  // Redirect base path without trailing slash to with trailing slash
  if (basePath !== '/') {
    app.get(basePath, (req, res) => res.redirect(301, `${basePath}/`));
  }

  // Serve index.html for root path (must be before static middleware)
  app.get(`${basePath}/`, (req, res) =>
    res.sendFile('index.html', { root: config.get('webRoot') }),
  );

  // Serve sql-wasm.wasm from any subdirectory (web workers request it relative to their location)
  app.get(`${basePath}/:subdir/sql-wasm.wasm`, (req, res) =>
    res.sendFile('sql-wasm.wasm', { root: config.get('webRoot') }),
  );

  // Catch-all for sql-wasm.wasm - handles malformed URLs from sql.js library
  // (e.g., /actual/static/js/browser-server.Bww9SuVi.jssql-wasm.wasm)
  app.get(/.*sql-wasm\.wasm$/, (req, res) =>
    res.sendFile('sql-wasm.wasm', { root: config.get('webRoot') }),
  );

  // Serve static files (JS, CSS, etc)
  app.use(basePath, express.static(config.get('webRoot')));

  // SPA fallback - serve index.html for all other routes (except static file extensions)
  app.get(`${basePath}/{*splat}`, (req, res, next) => {
    // Don't serve index.html for requests that look like static files
    if (req.path.match(/\.(js|css|wasm|map|json|ico|png|jpg|jpeg|gif|svg|woff|woff2|ttf|eot)$/i)) {
      return next();
    }
    res.sendFile('index.html', { root: config.get('webRoot') });
  });
}

function parseHTTPSConfig(value: string) {
  if (value.startsWith('-----BEGIN')) {
    return value;
  }
  return fs.readFileSync(value);
}

function sendServerStartedMessage() {
  // Signify to any parent process that the server has started. Used in electron desktop app
  // oxlint-disable-next-line typescript/ban-ts-comment
  // @ts-ignore-error electron types
  process.parentPort?.postMessage({ type: 'server-started' });
  console.log(
    'Listening on ' + config.get('hostname') + ':' + config.get('port') + '...',
  );
}

export async function run() {
  const portVal = config.get('port');
  const port = typeof portVal === 'string' ? parseInt(portVal) : portVal;
  const hostname = config.get('hostname');
  const openIdConfig = config?.getProperties()?.openId;
  if (
    openIdConfig?.discoveryURL ||
    openIdConfig?.issuer?.authorization_endpoint
  ) {
    console.log('OpenID configuration found. Preparing server to use it');
    try {
      const { error } = await bootstrap({ openId: openIdConfig }, true);
      if (error) {
        console.log(error);
      } else {
        console.log('OpenID configured!');
      }
    } catch (err) {
      console.error(err);
    }
  }

  if (config.get('https.key') && config.get('https.cert')) {
    const https = await import('node:https');
    const httpsOptions = {
      ...config.get('https'),
      key: parseHTTPSConfig(config.get('https.key')),
      cert: parseHTTPSConfig(config.get('https.cert')),
    };
    https.createServer(httpsOptions, app).listen(port, hostname, () => {
      sendServerStartedMessage();
    });
  } else {
    app.listen(port, hostname, () => {
      sendServerStartedMessage();
    });
  }
}
