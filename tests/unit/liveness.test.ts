/**
 * This file is part of All-Chat Extension.
 * Copyright (C) 2026 caesarakalaeii
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import { describe, it, expect } from 'vitest';
import {
  HEARTBEAT_INTERVAL_MS,
  LIVENESS_TIMEOUT_MS,
  isConnectionStale,
} from '../../src/lib/liveness';

describe('isConnectionStale', () => {
  it('is not stale within the timeout', () => {
    expect(isConnectionStale(1_000, 1_000 + LIVENESS_TIMEOUT_MS)).toBe(false);
  });

  it('is stale once silence exceeds the timeout', () => {
    expect(isConnectionStale(1_000, 1_001 + LIVENESS_TIMEOUT_MS)).toBe(true);
  });

  it('never reports a socket with no recorded activity as stale', () => {
    expect(isConnectionStale(0, Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it('tolerates one missed heartbeat and stays under the gateway 60s PongWait', () => {
    expect(LIVENESS_TIMEOUT_MS).toBeGreaterThan(HEARTBEAT_INTERVAL_MS);
    expect(LIVENESS_TIMEOUT_MS).toBeLessThan(60_000);
  });
});
