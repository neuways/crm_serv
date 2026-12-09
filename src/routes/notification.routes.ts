import { Router } from 'express';
import { notificationController } from '../controllers/notification.controller.js';
import { requireAuth } from '../middlewares/auth.middleware.js';
import { createRateLimiter } from '../middlewares/rate-limit.middleware.js';

const notificationRouter = Router();

const readLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 120,
  keyPrefix: 'notif-read'
});

const writeLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  keyPrefix: 'notif-write'
});

const deviceLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 20,
  keyPrefix: 'notif-device'
});

// Protected: All notification endpoints require authenticated session
notificationRouter.use(requireAuth);

// POST /api/v1/notifications/register-device - Register or refresh FCM push device token
notificationRouter.post('/register-device', deviceLimiter, notificationController.registerDevice);

// DELETE /api/v1/notifications/unregister-device - Deactivate FCM push device token on current device
notificationRouter.delete('/unregister-device', deviceLimiter, notificationController.unregisterDevice);

// GET /api/v1/notifications/preferences - Get user notification preferences
notificationRouter.get('/preferences', readLimiter, notificationController.getPreferences);

// PATCH /api/v1/notifications/preferences - Update user notification preferences
notificationRouter.patch('/preferences', writeLimiter, notificationController.updatePreferences);

// GET /api/v1/notifications - List notifications (scoped to authenticated user)
notificationRouter.get('/', readLimiter, notificationController.list);

// GET /api/v1/notifications/unread-count - Fast count for badge display
notificationRouter.get('/unread-count', readLimiter, notificationController.getUnreadCount);

// PATCH /api/v1/notifications/read-all - Mark all user notifications as read
notificationRouter.patch('/read-all', writeLimiter, notificationController.markAllRead);

// PATCH /api/v1/notifications/:id/read - Mark single notification as read
notificationRouter.patch('/:id/read', writeLimiter, notificationController.markRead);

export { notificationRouter };
