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
import { holdStreamer, releaseTab, streamerForTab } from '../../src/lib/streamerHolders';

describe('holdStreamer', () => {
  it('gives two tabs on different streamers a holder each, releasing nothing', () => {
    const a = holdStreamer({}, 1, 'alice');
    const b = holdStreamer(a.holders, 2, 'bob');
    expect(b.holders).toEqual({ alice: [1], bob: [2] });
    expect(a.released).toEqual([]);
    expect(b.released).toEqual([]);
  });

  it('shares one streamer between tabs', () => {
    const { holders } = holdStreamer(holdStreamer({}, 1, 'alice').holders, 2, 'alice');
    expect(holders).toEqual({ alice: [1, 2] });
  });

  it('releases the previous streamer when its only tab switches away', () => {
    const { holders, released } = holdStreamer({ alice: [1] }, 1, 'bob');
    expect(holders).toEqual({ bob: [1] });
    expect(released).toEqual(['alice']);
  });

  it('keeps the previous streamer while another tab still holds it', () => {
    const { holders, released } = holdStreamer({ alice: [1, 2] }, 1, 'bob');
    expect(holders).toEqual({ alice: [2], bob: [1] });
    expect(released).toEqual([]);
  });

  it('is idempotent for a tab re-requesting the streamer it already holds (page reload)', () => {
    const { holders, released } = holdStreamer({ alice: [1] }, 1, 'alice');
    expect(holders).toEqual({ alice: [1] });
    expect(released).toEqual([]);
  });

  it('does not mutate its input', () => {
    const input = { alice: [1] };
    holdStreamer(input, 1, 'bob');
    expect(input).toEqual({ alice: [1] });
  });
});

describe('releaseTab', () => {
  it('releases a streamer whose last tab closed', () => {
    expect(releaseTab({ alice: [1], bob: [2] }, 1)).toEqual({ holders: { bob: [2] }, released: ['alice'] });
  });

  it('releases nothing for a tab that held nothing', () => {
    expect(releaseTab({ alice: [1] }, 9)).toEqual({ holders: { alice: [1] }, released: [] });
  });
});

describe('streamerForTab', () => {
  it('finds the streamer a tab holds, or null', () => {
    expect(streamerForTab({ alice: [1], bob: [2, 3] }, 3)).toBe('bob');
    expect(streamerForTab({ alice: [1] }, 9)).toBeNull();
  });
});
