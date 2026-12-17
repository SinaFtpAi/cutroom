import { CutwrightError, finding } from '@cutwright/core';

import { HOLD_IDLE_TIMEOUT_SECONDS } from '../contracts/stations.js';
import type { StationHold } from '../contracts/stations.js';
import { STATION_HOLD_CONFLICT_CODE } from './codes.js';
import { StationServiceBase } from './service-base.js';
import type { StationHoldHistoryRecord, StationRecord } from './store.js';

export class StationServiceHolds extends StationServiceBase {
  /**
   * Whether one hold has idled past the 10-minute expiry.
   *
   * @param hold - The hold to judge.
   * @returns True when the hold expired by the service clock.
   */
  #isHoldExpired(hold: StationHold): boolean {
    return Date.parse(hold.expiresAt) <= this.now().getTime();
  }

  /**
   * Deletes one station's hold when it expired, records the completed
   * hold for review-time estimates, and publishes `hold.expired`.
   *
   * @param stationId - Station whose hold may have expired.
   * @returns The expired hold, or undefined when none expired.
   */
  async #expireStaleHold(stationId: string): Promise<StationHold | undefined> {
    const hold = await this.store.getHold(stationId);
    if (hold === undefined || !this.#isHoldExpired(hold)) {
      return undefined;
    }
    await this.store.deleteHold(stationId);
    await this.store.appendHoldHistory({
      stationId,
      userId: hold.userId,
      acquiredAt: hold.acquiredAt,
      endedAt: hold.expiresAt,
      endedBy: 'expired',
    });
    const station = await this.store.getStation(stationId);
    if (station !== undefined) {
      await this.publish(station.projectId, {
        type: 'hold.expired',
        edit: station.editId,
        station: stationId,
        userId: hold.userId,
      });
    }
    return hold;
  }

  /**
   * Builds one fresh hold for a caller at the current clock reading.
   *
   * @param stationId - Station to hold.
   * @param userId - Holding account id.
   * @returns The new hold record.
   */
  #newHold(stationId: string, userId: string): StationHold {
    const now = this.now();
    return {
      stationId,
      userId,
      acquiredAt: now.toISOString(),
      renewedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + HOLD_IDLE_TIMEOUT_SECONDS * 1000).toISOString(),
    };
  }

  /**
   * Serializes hold acquisition per station: see {@link acquireHold}.
   *
   * @param stationId - Station to hold.
   * @param userId - Holding account id.
   * @returns The hold record, inside the station lock.
   */
  async acquireHold(stationId: string, userId: string): Promise<StationHold> {
    return this.withStationLock(stationId, () => this.#acquireHoldLocked(stationId, userId));
  }

  /**
   * Acquires or renews the caller's hold on one station (presence, fact
   * section 4a): a live hold by another person refuses with the holder
   * named; an expired hold is taken over with a visible
   * `hold.taken-over` notice naming the previous holder.
   *
   * @param stationId - Station to hold.
   * @param userId - Holding account id.
   * @returns The hold record.
   * @throws {CutwrightError} `CR-E9622` while another person holds it.
   */
  async #acquireHoldLocked(stationId: string, userId: string): Promise<StationHold> {
    const station = await this.requireStation(stationId);
    const previous = await this.#expireStaleHold(stationId);
    const current = await this.store.getHold(stationId);
    if (current !== undefined) {
      if (current.userId !== userId) {
        throw new CutwrightError(
          finding(STATION_HOLD_CONFLICT_CODE, {
            message: `Station ${station.name} is held by ${current.userId} until ${current.expiresAt}.`,
            hint: 'Wait for the holder to release it, or take it over after it expires (10 idle minutes).',
            data: { stationId, holderId: current.userId, expiresAt: current.expiresAt },
          }),
        );
      }
      const renewed: StationHold = {
        ...current,
        renewedAt: this.nowIso(),
        expiresAt: new Date(this.now().getTime() + HOLD_IDLE_TIMEOUT_SECONDS * 1000).toISOString(),
      };
      await this.store.saveHold(renewed);
      await this.publish(station.projectId, {
        type: 'hold.renewed',
        edit: station.editId,
        hold: renewed,
      });
      return renewed;
    }
    const hold = this.#newHold(stationId, userId);
    await this.store.saveHold(hold);
    if (previous !== undefined && previous.userId !== userId) {
      await this.publish(station.projectId, {
        type: 'hold.taken-over',
        edit: station.editId,
        hold,
        previousUserId: previous.userId,
      });
    } else {
      await this.publish(station.projectId, {
        type: 'hold.acquired',
        edit: station.editId,
        hold,
      });
    }
    return hold;
  }

  /**
   * Serializes hold takeover per station: see {@link takeOverHold}.
   *
   * @param stationId - Station to take over.
   * @param userId - New holding account id.
   * @returns The new hold record, inside the station lock.
   */
  async takeOverHold(stationId: string, userId: string): Promise<StationHold> {
    return this.withStationLock(stationId, () => this.#takeOverHoldLocked(stationId, userId));
  }

  /**
   * Takes over one station's hold at once, even while it is live, with
   * the visible `hold.taken-over` notice. The HTTP route exposes only
   * acquire (takeover after expiry); this service method is the force
   * path for the app's explicit takeover button.
   *
   * @param stationId - Station to take over.
   * @param userId - New holding account id.
   * @returns The new hold record.
   */
  async #takeOverHoldLocked(stationId: string, userId: string): Promise<StationHold> {
    const station = await this.requireStation(stationId);
    const current = await this.store.getHold(stationId);
    if (current === undefined || this.#isHoldExpired(current) || current.userId === userId) {
      return this.#acquireHoldLocked(stationId, userId);
    }
    const hold = this.#newHold(stationId, userId);
    await this.store.saveHold(hold);
    await this.store.appendHoldHistory({
      stationId,
      userId: current.userId,
      acquiredAt: current.acquiredAt,
      endedAt: this.nowIso(),
      endedBy: 'taken-over',
    });
    await this.publish(station.projectId, {
      type: 'hold.taken-over',
      edit: station.editId,
      hold,
      previousUserId: current.userId,
    });
    return hold;
  }

  /**
   * Serializes hold release per station: see {@link releaseHold}.
   *
   * @param stationId - Station to release.
   * @param userId - Releasing account id.
   * @returns The station record, inside the station lock.
   */
  async releaseHold(stationId: string, userId: string): Promise<StationRecord> {
    return this.withStationLock(stationId, () => this.#releaseHoldLocked(stationId, userId));
  }

  /**
   * Releases the caller's hold. Releasing a station nobody holds (or one
   * whose hold the caller let expire) is a no-op success, so clients can
   * release on page close without a round trip first.
   *
   * @param stationId - Station to release.
   * @param userId - Releasing account id.
   * @returns The station record.
   * @throws {CutwrightError} `CR-E9622` when another person holds it live.
   */
  async #releaseHoldLocked(stationId: string, userId: string): Promise<StationRecord> {
    const station = await this.requireStation(stationId);
    await this.#expireStaleHold(stationId);
    const current = await this.store.getHold(stationId);
    if (current === undefined) {
      return station;
    }
    if (current.userId !== userId) {
      throw new CutwrightError(
        finding(STATION_HOLD_CONFLICT_CODE, {
          message: `Station ${station.name} is held by ${current.userId}, not by you.`,
          hint: 'Only the holder can release a live hold.',
          data: { stationId, holderId: current.userId, expiresAt: current.expiresAt },
        }),
      );
    }
    await this.store.deleteHold(stationId);
    await this.store.appendHoldHistory({
      stationId,
      userId,
      acquiredAt: current.acquiredAt,
      endedAt: this.nowIso(),
      endedBy: 'released',
    });
    await this.publish(station.projectId, {
      type: 'hold.released',
      edit: station.editId,
      station: stationId,
      userId,
    });
    return station;
  }

  /**
   * Lists every finished hold (released, expired or taken over) in end
   * order, the samples the inbox learns review-time estimates from.
   *
   * @returns The completed hold records.
   */
  listHoldHistory(): Promise<StationHoldHistoryRecord[]> {
    return this.store.listHoldHistory();
  }

  /**
   * Reads one station's live hold without mutating anything: an expired
   * hold reads as absent until the next acquire or sweep records it.
   *
   * @param stationId - Station to inspect.
   * @returns The live hold, or undefined.
   * @throws {CutwrightError} `CR-E9620` for an unknown station.
   */
  async getHold(stationId: string): Promise<StationHold | undefined> {
    await this.requireStation(stationId);
    const hold = await this.store.getHold(stationId);
    if (hold === undefined || this.#isHoldExpired(hold)) {
      return undefined;
    }
    return hold;
  }

  /**
   * Expires every idle hold across stations, publishing `hold.expired`
   * for each; {@link startHoldSweep} runs this periodically in the
   * server runtime (wired in `build-app.ts`).
   *
   * @returns The hold records that expired.
   */
  async expireStaleHolds(): Promise<StationHold[]> {
    const released: StationHold[] = [];
    for (const hold of await this.store.listHold()) {
      // Inside the station lock, so a sweep cannot expire the same hold
      // twice alongside a concurrent acquire or release on that station.
      const expired = await this.withStationLock(hold.stationId, () =>
        this.#expireStaleHold(hold.stationId),
      );
      if (expired !== undefined) {
        released.push(expired);
      }
    }
    return released;
  }

  /**
   * Starts the periodic hold-expiry sweep, so a hold that idles past
   * its 10 minutes publishes `hold.expired` on its own instead of only
   * when the next acquire or release happens to look. The timer is
   * unref'd (it never keeps a process alive alone) and the caller stops
   * it on shutdown, exactly like the pressure monitor's refresh cycle.
   *
   * @param intervalMs - Sweep interval; 60 s in production, so expiry
   *   notices land within a minute of the 10-minute deadline.
   * @returns A stop function that clears the timer.
   */
  startHoldSweep(intervalMs = 60_000): () => void {
    const timer = setInterval(() => {
      void this.expireStaleHolds();
    }, intervalMs);
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }
}
