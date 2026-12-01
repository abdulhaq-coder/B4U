import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { RedisService } from './redis.service';

// Atomic fixed-window + optional block duration script for distributed multi-instance rate limiting
const THROTTLE_LUA = `
local hitKey = KEYS[1]
local blockKey = KEYS[2]
local ttl = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockDuration = tonumber(ARGV[3])

local blockTtl = redis.call('PTTL', blockKey)
if blockTtl > 0 then
  local hits = tonumber(redis.call('GET', hitKey) or limit)
  local hitTtl = redis.call('PTTL', hitKey)
  if hitTtl < 0 then hitTtl = ttl end
  return { hits, hitTtl, 1, blockTtl }
end

local hits = redis.call('INCR', hitKey)
if hits == 1 then
  redis.call('PEXPIRE', hitKey, ttl)
end

local hitTtl = redis.call('PTTL', hitKey)
if hitTtl < 0 then
  redis.call('PEXPIRE', hitKey, ttl)
  hitTtl = ttl
end

if hits > limit then
  if blockDuration > 0 then
    redis.call('SET', blockKey, '1', 'PX', blockDuration)
    return { hits, hitTtl, 1, blockDuration }
  end
  return { hits, hitTtl, 1, hitTtl }
end

return { hits, hitTtl, 0, 0 }
`;

@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly fallback = new ThrottlerStorageService();

  constructor(private readonly redis: RedisService) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    if (!this.redis.isReady()) {
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }

    const prefix = `throttle:${throttlerName}:${key}`;
    try {
      const [totalHits, timeToExpireMs, isBlockedNum, timeToBlockExpireMs] = (await this.redis
        .getClient()
        .eval(THROTTLE_LUA, 2, `${prefix}:hits`, `${prefix}:block`, ttl, limit, blockDuration)) as [
        number,
        number,
        number,
        number,
      ];

      return {
        totalHits: Number(totalHits),
        timeToExpire: Math.max(0, Math.ceil(Number(timeToExpireMs) / 1000)),
        isBlocked: Number(isBlockedNum) === 1,
        timeToBlockExpire: Math.max(0, Math.ceil(Number(timeToBlockExpireMs) / 1000)),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Redis throttle error (${msg}), falling back to memory`);
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }

  onApplicationShutdown() {
    this.fallback.onApplicationShutdown();
  }
}

