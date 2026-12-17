import { z } from 'zod';

import type { AppNotification } from '../events/types.js';
import { JsonFileStore } from '../local/json-file.js';
import type { NewNotification, NotificationStore } from './store.js';

/** Serialized notification row schema. */
const AppNotificationSchema = z.strictObject({
  id: z.string().min(1),
  userId: z.string().min(1),
  kind: z.string().min(1),
  ref: z.string().nullable(),
  text: z.string(),
  readAt: z.string().nullable(),
  createdAt: z.string().min(1),
});

/** Complete on-disk notification store state. */
interface NotificationFileState {
  notifications: AppNotification[];
}

/** Boundary schema validating the notification collection. */
const NotificationFileStateSchema = z.strictObject({
  notifications: z.array(AppNotificationSchema),
}) as unknown as z.ZodType<NotificationFileState>;

/**
 * Empty notification state a missing file reads as.
 *
 * @returns Fresh empty collection.
 */
function emptyNotificationState(): NotificationFileState {
  return { notifications: [] };
}

/**
 * JSON-file {@link NotificationStore} for local mode: unread and read
 * notifications persist under `.cutwright/local/` across restarts.
 */
export class FileNotificationStore implements NotificationStore {
  /** Validated whole-file state behind the queue. */
  readonly #file: JsonFileStore<NotificationFileState>;

  /**
   * @param filePath - JSON file to read and rewrite.
   */
  constructor(filePath: string) {
    this.#file = new JsonFileStore({
      filePath,
      schema: NotificationFileStateSchema,
      empty: emptyNotificationState,
    });
  }

  /** Stores one unread notification. */
  create(input: NewNotification): Promise<AppNotification> {
    return this.#file.update((state) => {
      const stored: AppNotification = { ...input, readAt: null };
      state.notifications.push(stored);
      return { ...stored };
    });
  }

  /** Lists one user's notifications, newest first. */
  listForUser(userId: string): Promise<AppNotification[]> {
    return this.#file.read((state) =>
      state.notifications
        .filter((notification) => notification.userId === userId)
        .reverse()
        .map((notification) => ({ ...notification })),
    );
  }

  /** Marks one of the user's unread notifications read. */
  markRead(userId: string, notificationId: string, readAtIso: string): Promise<boolean> {
    return this.#file.update((state) => {
      const stored = state.notifications.find((notification) => notification.id === notificationId);
      if (stored?.userId !== userId || stored.readAt !== null) {
        return false;
      }
      stored.readAt = readAtIso;
      return true;
    });
  }

  /** Counts one user's unread notifications. */
  unreadCount(userId: string): Promise<number> {
    return this.#file.read(
      (state) =>
        state.notifications.filter(
          (notification) => notification.userId === userId && notification.readAt === null,
        ).length,
    );
  }
}
