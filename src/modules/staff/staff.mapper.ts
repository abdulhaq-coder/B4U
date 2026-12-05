import { EarningType, Prisma, StaffWorkLog } from '@prisma/client';
import { mediaUrl } from '../../common/utils/media-url.util';

export const STAFF_DETAIL_INCLUDE = {
  avatar: { select: { key: true } },
  branch: {
    select: {
      id: true,
      name: true,
      timezone: true,
      currency: true,
      brand: {
        select: {
          id: true,
          name: true,
          ownerId: true,
        },
      },
    },
  },
  services: {
    orderBy: [{ isSpecialty: 'desc' as const }, { service: { sortOrder: 'asc' as const } }],
    include: {
      service: {
        select: {
          id: true,
          name: true,
          price: true,
          discountPercent: true,
          durationMin: true,
          isActive: true,
          category: { select: { id: true, name: true } },
        },
      },
    },
  },
} as const satisfies Prisma.StaffInclude;

export type StaffWithDetails = Prisma.StaffGetPayload<{ include: typeof STAFF_DETAIL_INCLUDE }>;

export function buildPublicStaffSelect(branchId: string) {
  return {
    id: true,
    fullName: true,
    title: true,
    avatar: { select: { key: true } },
    services: {
      where: {
        service: {
          isActive: true,
          branchOverrides: { none: { branchId, isAvailable: false } },
        },
      },
      orderBy: [{ isSpecialty: 'desc' as const }, { service: { sortOrder: 'asc' as const } }],
      select: {
        serviceId: true,
        isSpecialty: true,
        service: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    },
  } as const satisfies Prisma.StaffSelect;
}

export type PublicStaffRow = Prisma.StaffGetPayload<{
  select: ReturnType<typeof buildPublicStaffSelect>;
}>;

export function formatBranchDisplayName(brandName: string, branchName: string | null): string {
  return branchName ? `${brandName} – ${branchName}` : brandName;
}

export function formatWorkLogEarningLabel(
  log: Pick<StaffWorkLog, 'earningTypeSnapshot' | 'commissionPercent' | 'commissionAmount'>,
  currency: string,
): string {
  if (log.earningTypeSnapshot === EarningType.SALARY) {
    return 'Included in Salary';
  }
  return `Commission: ${currency} ${log.commissionAmount.toLocaleString('en-US')} (${log.commissionPercent}%)`;
}

export function mapOwnerStaff(staff: StaffWithDetails) {
  const displayName = formatBranchDisplayName(staff.branch.brand.name, staff.branch.name);
  const services = staff.services.map((assignment) => ({
    serviceId: assignment.serviceId,
    name: assignment.service.name,
    price: assignment.service.price,
    discountPercent: assignment.service.discountPercent,
    durationMin: assignment.service.durationMin,
    isActive: assignment.service.isActive,
    category: assignment.service.category,
    commissionPercent: assignment.commissionPercent,
    isSpecialty: assignment.isSpecialty,
  }));

  const specialties = services
    .filter((s) => s.isSpecialty)
    .map((s) => ({ serviceId: s.serviceId, name: s.name }));

  return {
    id: staff.id,
    brandId: staff.brandId,
    branchId: staff.branchId,
    branch: {
      id: staff.branch.id,
      name: staff.branch.name,
      displayName,
      timezone: staff.branch.timezone,
      currency: staff.branch.currency,
    },
    fullName: staff.fullName,
    title: staff.title,
    phone: staff.phone,
    avatarId: staff.avatarId,
    avatarUrl: staff.avatar ? mediaUrl(staff.avatar.key) : null,
    earningType: staff.earningType,
    baseSalary: staff.baseSalary,
    defaultCommissionPercent: staff.defaultCommissionPercent,
    currency: staff.branch.currency,
    isOnline: staff.isOnline,
    isArchived: staff.deletedAt !== null,
    deletedAt: staff.deletedAt,
    specialties,
    services,
    createdAt: staff.createdAt,
    updatedAt: staff.updatedAt,
  };
}

export function mapWorkLogRecord(log: StaffWorkLog, currency: string) {
  return {
    id: log.id,
    source: 'WALK_IN' as const,
    staffId: log.staffId,
    branchId: log.branchId,
    serviceId: log.serviceId,
    dealId: log.dealId,
    serviceName: log.serviceName,
    amount: log.amount,
    currency,
    earningTypeSnapshot: log.earningTypeSnapshot,
    commissionPercent: log.commissionPercent,
    commissionAmount: log.commissionAmount,
    earningLabel: formatWorkLogEarningLabel(log, currency),
    paymentMethod: log.paymentMethod,
    customerName: log.customerName,
    customerPhone: log.customerPhone,
    notes: log.notes,
    status: log.status,
    voidReason: log.voidReason,
    voidedAt: log.voidedAt,
    performedAt: log.performedAt,
    createdAt: log.createdAt,
  };
}

export function mapPublicStaff(staff: PublicStaffRow) {
  const services = staff.services.map((assignment) => ({
    serviceId: assignment.service.id,
    name: assignment.service.name,
    isSpecialty: assignment.isSpecialty,
  }));

  const specialties = services
    .filter((s) => s.isSpecialty)
    .map((s) => ({ serviceId: s.serviceId, name: s.name }));

  return {
    id: staff.id,
    fullName: staff.fullName,
    title: staff.title,
    avatarUrl: staff.avatar ? mediaUrl(staff.avatar.key) : null,
    specialties,
    services,
  };
}
