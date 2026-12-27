import express, { type ErrorRequestHandler } from "express";
import fs from "fs";
import { Server } from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { logger } from "../utils/index.js";
import { createServerContext } from "./context.js";
import { registerAnalysisRoutes } from "./routes/analysis.js";
import { registerGraphRoutes } from "./routes/graph.js";
import { registerNodeRoutes } from "./routes/node.js";
import { registerQueryRoutes } from "./routes/query.js";
import { registerRepoRoutes } from "./routes/repo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function createGraphServer(
  projectRoot: string,
  port: number = 3000,
): Promise<{ server: Server; wss: WebSocketServer; broadcast: (message: unknown) => void }> {
  const app = express();

  // Render and similar platforms sit behind a reverse proxy and set
  // X-Forwarded-* headers. express-rate-limit expects trust proxy to be enabled
  // in that setup so it can identify clients correctly.
  if (process.env.RENDER || process.env.TRUST_PROXY === "true" || process.env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
  }
  
  // Security: Helmet middleware for security headers
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'", "https://api.github.com", "ws://localhost:*", "wss://localhost:*"],
        imgSrc: ["'self'", "data:", "blob:"],
        fontSrc: ["'self'", "data:"],
      }
    },
    crossOriginEmbedderPolicy: false,  // Allow embedding for development
  }));
  
  app.use(express.json({ limit: "75mb" }));
  
  // Security: Rate limiting for API endpoints
  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,  // 1 minute
    max: 300,              // 300 requests per minute (generous for local use)
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later' },
  });
  app.use('/api', apiLimiter);
  
  // API Key Authentication (optional)
  const apiKey = process.env.CODE_BRAIN_API_KEY;
  if (apiKey) {
    logger.info('API key authentication enabled');
    app.use('/api', (req, res, next) => {
      const provided = (req.headers['x-api-key'] as string | undefined) || (req.query['key'] as string | undefined);
      if (provided !== apiKey) {
        res.status(401).json({ error: 'Unauthorized: invalid API key' });
        return;
      }
      next();
    });
  }
  
  const uiDist = path.resolve(__dirname, "../../ui/dist");
  const uiIndex = path.join(uiDist, "index.html");
  const uiMissingMessage = "The code-brain UI has not been built. Run `npm run build` in the code-brain folder, then reload this page. The API under /api works without it.";
  if (fs.existsSync(uiIndex)) {
    logger.info(`Serving static files from: ${uiDist}`);
  } else {
    logger.warn(uiMissingMessage);
  }
  app.use(express.static(uiDist));

  const ctx = createServerContext(projectRoot);

  // `index`, `update` and `watch` run in other processes, so notice their writes by
  // polling the index timestamp, then reload and tell connected browsers.
  const reindexPoll = setInterval(() => {
    try {
      const indexedAt = ctx.storage.getIndexState(ctx.resolvedProjectRoot)?.lastIndexedAt;
      if (indexedAt === ctx.loadedIndexAt) return;
      ctx.loadedIndexAt = indexedAt;
      if (ctx.activeProjectRoot !== ctx.resolvedProjectRoot) return; // viewing a GitHub repo
      ctx.activateGraph(
        ctx.useLazyLoading ? ctx.storage.loadGraphLevel(ctx.resolvedProjectRoot, 0) : ctx.storage.loadGraph(ctx.resolvedProjectRoot),
        ctx.resolvedProjectRoot,
      );
      ctx.broadcast({ type: "graph-updated", timestamp: Date.now(), message: "Graph updated" });
    } catch (error) {
      logger.debug("Reload after re-index failed", error);
    }
  }, 2000);
  reindexPoll.unref();

  logger.info(`Graph loaded with stats: ${JSON.stringify(ctx.graphStats)}`);
  if (ctx.useLazyLoading) {
    logger.info(`Lazy loading enabled - use /api/expand/namespace to load more nodes`);
  }

  logger.success("Graph loaded for visualization");

  registerGraphRoutes(app, ctx);
  registerRepoRoutes(app, ctx);
  registerNodeRoutes(app, ctx);
  registerQueryRoutes(app, ctx);
  registerAnalysisRoutes(app, ctx);

  // Without this, a mistyped API address would get the UI page and a 200.
  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found" });
  });

  app.get("*", (_req, res) => {
    if (!fs.existsSync(uiIndex)) {
      res.status(503).type("text").send(uiMissingMessage);
      return;
    }
    res.sendFile(uiIndex);
  });

  // Express's own error page shows the stack trace, with local file paths.
  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) logger.error("Request failed", error);
    const messages: Record<number, string> = {
      400: "Malformed request: check the JSON body and the URL encoding",
      413: "Request body is too large",
      500: "Internal server error",
    };
    res.status(status).json({ error: messages[status] ?? "Request could not be handled" });
  };
  app.use(handleError);

  // The API serves source code, so only listen beyond this machine when deployed
  // behind a proxy/container (same signals as trust proxy above) or asked to via HOST.
  const deployed = Boolean(process.env.RENDER) || process.env.TRUST_PROXY === "true" || process.env.NODE_ENV === "production";
  const host = process.env.HOST || (deployed ? "0.0.0.0" : "127.0.0.1");

  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      // Get the actual port (useful when port 0 is used for auto-assignment)
      const address = server.address();
      const actualPort = typeof address === 'object' && address !== null ? address.port : port;
      
      logger.success(`Graph server running on http://localhost:${actualPort}`);
      if (port === 0) {
        logger.info(`Auto-assigned port: ${actualPort}`);
      }
      logger.info("Press Ctrl+C to stop");
      
      // Create WebSocket server
      const wss = new WebSocketServer({ server });
      
      wss.on('connection', (ws: WebSocket) => {
        logger.debug('WebSocket client connected');
        
        ws.on('error', (error) => {
          logger.debug('WebSocket error:', error);
        });
        
        ws.on('close', () => {
          logger.debug('WebSocket client disconnected');
        });
        
        // Send initial connection message
        ws.send(JSON.stringify({ type: 'connected', timestamp: Date.now() }));
      });
      
      // Broadcast function to send messages to all connected clients
      ctx.broadcast = (message: unknown) => {
        const payload = JSON.stringify(message);
        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(payload);
          }
        });
      };
      
      // Graceful shutdown handlers
      const shutdown = () => {
        logger.info('Shutting down gracefully...');
        ctx.storage.close();
        server.close(() => {
          logger.info('Server closed');
          process.exit(0);
        });
      };
      
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
      
      resolve({ server, wss, broadcast: ctx.broadcast });
    });

    server.on("close", () => clearInterval(reindexPoll));

    server.on("error", (error) => {
      logger.error("Failed to start graph server", error);
      reject(error);
    });
  });
}
