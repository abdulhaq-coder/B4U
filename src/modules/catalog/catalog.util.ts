import { Prisma } from '@prisma/client';

/**
 * Computes the discounted price for a service given its integer base price
 * and discount percentage (0..99).
 */
export function computeDiscountedPrice(price: number, discountPercent: number): number {
  const clamped = Math.min(99, Math.max(0, discountPercent));
  return Math.round((price * (100 - clamped)) / 100);
}

export interface DealServiceLike {
  name: string;
  price: number;
  durationMin: number;
}

export interface ComputedDealPricing {
  originalPrice: number;
  discountedPrice: number;
  savingsAmount: number;
  savingsPercent: number;
  totalDurationMin: number;
  description: string | null;
}

/**
 * Computes original price, savings, total duration, and auto-fallback description
 * for a bundled salon Deal/Package.
 */
export function formatDealSummary(
  deal: { description: string | null; discountedPrice: number },
  services: DealServiceLike[],
): ComputedDealPricing {
  const originalPrice = services.reduce((sum, s) => sum + s.price, 0);
  const savingsAmount = Math.max(0, originalPrice - deal.discountedPrice);
  const savingsPercent =
    originalPrice > 0 ? Math.round((savingsAmount / originalPrice) * 100) : 0;
  const totalDurationMin = services.reduce((sum, s) => sum + s.durationMin, 0);
  const fallbackDescription = services.length
    ? services.map((s) => s.name).join(' + ')
    : null;

  return {
    originalPrice,
    discountedPrice: deal.discountedPrice,
    savingsAmount,
    savingsPercent,
    totalDurationMin,
    description: deal.description ?? fallbackDescription,
  };
}

/**
 * Prisma where filter matching active, currently-valid (started & non-expired) deals.
 */
export function buildActiveDealWhere(now: Date = new Date()): Prisma.DealWhereInput {
  return {
    isActive: true,
    AND: [
      { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
      { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
    ],
  };
}

/**
 * Prisma where filter matching deals applicable to a specific branch:
 * either no branch restrictions exist (`branches: { none: {} }`) or the branch is explicitly linked.
 */
export function buildBranchDealWhere(
  branchId: string,
  now: Date = new Date(),
): Prisma.DealWhereInput {
  return {
    isActive: true,
    AND: [
      { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
      { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      {
        OR: [
          { branches: { none: {} } },
          { branches: { some: { branchId } } },
        ],
      },
    ],
  };
}

export function parseQueryBoolean({ value }: { value: unknown }): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return value;
}
