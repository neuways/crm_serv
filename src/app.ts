import express, { Application, Request, Response, NextFunction } from "express";
import cors from "cors";
import mongoose from "mongoose";
import { env } from "./config/env.js";
import { createAuthRouter } from "./routes/auth.routes.js";
import { enquiryRouter } from "./routes/enquiry.routes.js";
import { securityLogsRouter, alertsRouter } from "./routes/security.routes.js";
import { userRouter } from "./routes/user.routes.js";
import { notificationRouter } from "./routes/notification.routes.js";
import { propertyMappingRouter } from "./routes/property-mapping.routes.js";
import { bulkImportRouter } from "./routes/bulk-import.routes.js";
import { teamPerformanceRouter } from "./routes/team-performance.routes.js";
import { personalReminderRouter } from "./routes/personal-reminder.routes.js";
import { dailyWorkReportRouter } from "./routes/daily-work-report.routes.js";
import { leadAutomationRouter } from "./modules/lead-automation/routes/lead-automation.routes.js";
import { marketingManagerRouter } from "./routes/marketing-manager.routes.js";
import { parseCookies } from "./middlewares/auth.middleware.js";

export const createApp = (): Application => {
  const app = express();
  // Vercel Edge -> Render Reverse Proxy -> Express uses 2 proxy hops in production (1 hop locally).
  // Bounded hop count prevents arbitrary X-Forwarded-For spoofing while resolving real office IPs.
  const trustProxyHops =
    env.TRUST_PROXY_HOPS ?? (env.NODE_ENV === "production" ? 2 : 1);
  app.set("trust proxy", trustProxyHops);

  // 1. CORS Middleware (Supports configured origins and all localhost/127.0.0.1 ports in development)
  const configuredOrigins = env.CLIENT_ORIGIN
    ? env.CLIENT_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean)
    : ['http://localhost:5173'];

  app.use(
    cors({
      origin: (requestOrigin, callback) => {
        // Allow requests with no origin (e.g. mobile apps, curl, server-to-server)
        if (!requestOrigin) {
          return callback(null, true);
        }

        // Allow explicitly configured origins
        if (configuredOrigins.includes(requestOrigin)) {
          return callback(null, true);
        }

        // In development, automatically allow any localhost / 127.0.0.1 port (e.g. 5173, 5174, 5175)
        if (env.NODE_ENV === 'development') {
          const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(requestOrigin);
          if (isLocalhost) {
            return callback(null, true);
          }
        }

        return callback(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
      exposedHeaders: ['Content-Disposition', 'X-Export-Count', 'X-Export-Filename', 'Retry-After', 'X-RateLimit-Reset'],
    }),
  );

  // 2. Controlled JSON Request Body Parser (Runs BEFORE all application routers)
  app.use(express.json({ limit: "50kb" }));

  // Native Zero-Dependency Cookie Parser (Populates req.cookies for all routes)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.cookies = parseCookies(req.headers.cookie);
    next();
  });

  // 3. Health-Check Endpoint (Reports actual database connectivity)
  app.get("/api/v1/health", (_req: Request, res: Response) => {
    const isDbConnected = mongoose.connection.readyState === 1;

    if (!isDbConnected) {
      return res.status(503).json({
        status: "degraded",
        app: "Neuways CRM",
        environment: env.NODE_ENV,
        database: "disconnected",
        timestamp: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      status: "ok",
      app: "Neuways CRM",
      environment: env.NODE_ENV,
      database: "connected",
      timestamp: new Date().toISOString(),
    });
  });

  // 4. Application Routes
  // Public Authentication Routes (login, session verify, refresh with isolated rate limiters per app instance)
  app.use("/api/v1/auth", createAuthRouter());

  // Protected Enquiry Routes (requires valid employee token with ADMIN, MANAGER, or SALES role)
  app.use("/api/v1/enquiries", enquiryRouter);
  app.use("/api/v1/duplicates", enquiryRouter);

  // Protected Security Log Routes (ADMIN only)
  app.use("/api/v1/security-logs", securityLogsRouter);

  // Protected Alert Routes (ADMIN only)
  app.use("/api/v1/alerts", alertsRouter);

  // Protected User Provisioning & Management Routes (ADMIN only)
  app.use("/api/v1/users", userRouter);

  // Protected In-App Notification & Alert Routes (enforces recipient role-scoping)
  app.use("/api/v1/notifications", notificationRouter);

  // Protected Personal Reminder Routes (available to ADMIN, MANAGER, TEAM_LEADER, SALES)
  app.use("/api/v1/reminders", personalReminderRouter);

  // Protected Property-to-Agent Round Robin Mapping Routes (ADMIN management, ADMIN/MANAGER retrieval)
  app.use("/api/v1/properties", propertyMappingRouter);

  // Protected Bulk Data Upload Routes (ADMIN, MANAGER, SALES)
  app.use("/api/v1/bulk-import", bulkImportRouter);

  // Protected Hierarchy-Based Team Performance & Assignment Attribution Routes
  app.use("/api/v1/team-performance", teamPerformanceRouter);

  // Protected Daily Work Report (EOD) Routes
  app.use("/api/v1/daily-work-reports", dailyWorkReportRouter);

  // Protected Lead Automation Routes (ADMIN only — Phase 1: SerpApi)
  app.use("/api/v1/lead-automation", leadAutomationRouter);

  // Protected Restricted Marketing Manager Routes (MARKETING_MANAGER only, masked DTOs)
  app.use("/api/v1/marketing-manager", marketingManagerRouter);

  // 5. Centralized Error Handling Middleware (including HTTP 413 Payload Too Large)
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const errorObj = err as {
      type?: string;
      status?: number;
      statusCode?: number;
    };

    if (
      errorObj &&
      (errorObj.type === "entity.too.large" ||
        errorObj.status === 413 ||
        errorObj.statusCode === 413)
    ) {
      return res.status(413).json({
        error: "Payload Too Large",
        message: "Request body exceeds the allowed 50kb limit.",
      });
    }

    if (err) {
      return res.status(errorObj?.status || errorObj?.statusCode || 500).json({
        error: "Internal Server Error",
        message: "An unexpected server error occurred.",
      });
    }

    return next();
  });

  return app;
};
