import { randomUUID } from 'node:crypto';

import type { EventHub } from '../events/hub.js';
import type { AppNotification } from '../events/types.js';
import type { NotificationStore } from './store.js';

/**
 * Notifications (P9.08): a station waiting for a person, a deadline at
 * risk, a failed job or an agent budget pause creates a stored
 * notification for one user and streams it to that user only
 * (`plan/factory.md` section 4a). The store is the durable copy (the
 * app lists unread ones on load); the stream event is the live copy.
 */

/**
 * Input for {@link NotificationService.notify}.
 */
export interface NotifyInput {
  /** Recipient account id. */
  userId: string;
  /** What happened, for example `station.waiting` or `job.failed`. */
  kind: string;
  /** What the notification points at, for example `station:<id>`. */
  ref?: string;
  /** One line for the person, in the instance language. */
  text: string;
}

/**
 * Knobs for {@link NotificationService}.
 */
export interface NotificationServiceOptions {
  /** Clock for creation and read stamps, injectable for tests. */
  now?: () => Date;
}

/**
 * Creates, lists and marks notifications, streaming each new one to
 * its recipient through the hub.
 */
export class NotificationService {
  /** Notification persistence. */
  readonly #store: NotificationStore;

  /** Hub new notifications are published to. */
  readonly #hub: EventHub;

  /** Clock used for every stamp. */
  readonly #now: () => Date;

  /**
   * @param store - Notification persistence.
   * @param hub - Hub to stream new notifications through.
   * @param options - Clock override.
   */
  constructor(store: NotificationStore, hub: EventHub, options: NotificationServiceOptions = {}) {
    this.#store = store;
    this.#hub = hub;
    this.#now = options.now ?? ((): Date => new Date());
  }

  /**
   * Stores one notification and streams it to its recipient only.
   *
   * @param input - Recipient, kind, optional ref and text.
   * @returns The stored notification.
   */
  async notify(input: NotifyInput): Promise<AppNotification> {
    const created = await this.#store.create({
      id: randomUUID(),
      userId: input.userId,
      kind: input.kind,
      ref: input.ref ?? null,
      text: input.text,
      createdAt: this.#now().toISOString(),
    });
    await this.#hub.publish({
      projectId: null,
      editId: null,
      userId: input.userId,
      event: { type: 'notification', notification: created },
    });
    return created;
  }

  /**
   * Lists one user's notifications, newest first.
   *
   * @param userId - Recipient account id.
   * @returns The user's notifications.
   */
  listForUser(userId: string): Promise<AppNotification[]> {
    return this.#store.listForUser(userId);
  }

  /**
   * Marks one of the user's notifications read.
   *
   * @param userId - Recipient account id.
   * @param notificationId - Notification to mark.
   * @returns True when this call marked it read.
   */
  markRead(userId: string, notificationId: string): Promise<boolean> {
    return this.#store.markRead(userId, notificationId, this.#now().toISOString());
  }

  /**
   * Counts one user's unread notifications (the inbox badge).
   *
   * @param userId - Recipient account id.
   * @returns The unread count.
   */
  unreadCount(userId: string): Promise<number> {
    return this.#store.unreadCount(userId);
  }
}
