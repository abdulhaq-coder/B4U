import { SalonType } from '@prisma/client';

export type SalonAudience = 'WOMEN' | 'MEN' | 'BOTH';
export type SalonVenueType = 'PARLOUR' | 'SALON' | 'UNISEX_SALON_AND_PARLOUR';

export interface SalonAudienceBadge {
  type: SalonType;
  audience: SalonAudience;
  venueType: SalonVenueType;
  audienceLabel: string;
}

const AUDIENCE_BY_TYPE: Record<SalonType, SalonAudienceBadge> = {
  [SalonType.LADIES]: {
    type: SalonType.LADIES,
    audience: 'WOMEN',
    venueType: 'PARLOUR',
    audienceLabel: 'Women Parlour',
  },
  [SalonType.GENTS]: {
    type: SalonType.GENTS,
    audience: 'MEN',
    venueType: 'SALON',
    audienceLabel: 'Men Salon',
  },
  [SalonType.UNISEX]: {
    type: SalonType.UNISEX,
    audience: 'BOTH',
    venueType: 'UNISEX_SALON_AND_PARLOUR',
    audienceLabel: 'Unisex Salon & Parlour',
  },
};

export function formatSalonAudience(type: SalonType): SalonAudienceBadge {
  return AUDIENCE_BY_TYPE[type];
}

export function parseSalonTypeFilter(raw?: string): SalonType | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toUpperCase();
  if (!normalized) return undefined;

  switch (normalized) {
    case 'LADIES':
    case 'WOMEN':
    case 'WOMAN':
    case 'FEMALE':
    case 'PARLOUR':
    case 'PARLOR':
      return SalonType.LADIES;
    case 'GENTS':
    case 'MEN':
    case 'MAN':
    case 'MALE':
    case 'SALON':
    case 'BARBER':
      return SalonType.GENTS;
    case 'UNISEX':
    case 'BOTH':
    case 'SALON_AND_PARLOUR':
      return SalonType.UNISEX;
    default:
      return undefined;
  }
}

/**
 * Class-transformer helper for DTO query params accepting case-insensitive
 * men/women/both/ladies/gents/unisex values. Leaves unrecognized non-empty
 * strings intact so `@IsEnum(SalonType)` fails with a clean 400 validation error.
 */
export function transformSalonTypeFilter({ value }: { value: unknown }): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return parseSalonTypeFilter(trimmed) ?? trimmed;
  }
  return value;
}
