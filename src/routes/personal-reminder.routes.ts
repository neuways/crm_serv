import { Router } from 'express';
import { requireAuth } from '../middlewares/auth.middleware.js';
import { createRateLimiter } from '../middlewares/rate-limit.middleware.js';
import { personalReminderController } from '../controllers/personal-reminder.controller.js';

const personalReminderRouter = Router();

const readLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 120,
  keyPrefix: 'rem-read'
});

const writeLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  keyPrefix: 'rem-write'
});

personalReminderRouter.use(requireAuth);

personalReminderRouter.get('/', readLimiter, personalReminderController.list);
personalReminderRouter.post('/', writeLimiter, personalReminderController.create);
personalReminderRouter.patch('/:id', writeLimiter, personalReminderController.update);
personalReminderRouter.patch('/:id/complete', writeLimiter, personalReminderController.complete);
personalReminderRouter.patch('/:id/cancel', writeLimiter, personalReminderController.cancel);
personalReminderRouter.delete('/:id', writeLimiter, personalReminderController.remove);

export { personalReminderRouter };
