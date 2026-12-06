import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BranchExpense, ExpenseCategory, PaymentMethod, Prisma } from '@prisma/client';
import { getDayRangeUtc, isValidDateString } from '../../common/utils/time.util';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { ListExpensesQueryDto } from './dto/list-expenses-query.dto';
import { VoidExpenseDto } from './dto/void-expense.dto';

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

@Injectable()
export class ExpensesService {
  constructor(private readonly prisma: PrismaService) {}

  async createExpense(ownerId: string, branchId: string, dto: CreateExpenseDto) {
    const branch = await this.assertOwnedBranch(ownerId, branchId);

    const incurredAt = dto.incurredAt ? new Date(dto.incurredAt) : new Date();
    if (Number.isNaN(incurredAt.getTime())) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'incurredAt must be a valid ISO-8601 timestamp',
      });
    }

    const created = await this.prisma.branchExpense.create({
      data: {
        brandId: branch.brandId,
        branchId: branch.id,
        category: dto.category,
        title: dto.title.trim(),
        amount: dto.amount,
        paymentMethod: dto.paymentMethod ?? PaymentMethod.CASH,
        notes: dto.notes ?? null,
        incurredAt,
        recordedById: ownerId,
      },
    });

    return this.mapExpense(created, branch.currency);
  }

  async listBranchExpenses(ownerId: string, branchId: string, query: ListExpensesQueryDto) {
    const branch = await this.assertOwnedBranch(ownerId, branchId);
    const incurredAtFilter = this.buildDateRangeFilter(
      query.date,
      query.from,
      query.to,
      branch.timezone,
    );

    const baseWhere: Prisma.BranchExpenseWhereInput = {
      branchId: branch.id,
      ...(query.category ? { category: query.category } : {}),
      ...(incurredAtFilter ? { incurredAt: incurredAtFilter } : {}),
    };

    const itemsWhere: Prisma.BranchExpenseWhereInput = {
      ...baseWhere,
      ...(query.includeVoided ? {} : { voidedAt: null }),
    };

    const activeWhere: Prisma.BranchExpenseWhereInput = {
      ...baseWhere,
      voidedAt: null,
    };

    const [total, items, activeGroups] = await Promise.all([
      this.prisma.branchExpense.count({ where: itemsWhere }),
      this.prisma.branchExpense.findMany({
        where: itemsWhere,
        orderBy: [{ incurredAt: 'desc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
      }),
      this.prisma.branchExpense.groupBy({
        by: ['category', 'paymentMethod'],
        where: activeWhere,
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);

    let totalExpenses = 0;
    let cashExpenses = 0;
    let nonCashExpenses = 0;
    let activeCount = 0;
    const byCategory: Partial<Record<ExpenseCategory, number>> = {};

    for (const row of activeGroups) {
      const amt = Number(row._sum.amount ?? 0);
      activeCount += row._count._all;
      totalExpenses += amt;
      if (row.paymentMethod === PaymentMethod.CASH) {
        cashExpenses += amt;
      } else {
        nonCashExpenses += amt;
      }
      byCategory[row.category] = round2((byCategory[row.category] ?? 0) + amt);
    }

    return {
      branchId: branch.id,
      currency: branch.currency.trim(),
      timezone: branch.timezone,
      summary: {
        totalExpenses: round2(totalExpenses),
        cashExpenses: round2(cashExpenses),
        nonCashExpenses: round2(nonCashExpenses),
        count: activeCount,
        byCategory,
      },
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
      items: items.map((row) => this.mapExpense(row, branch.currency)),
    };
  }

  async voidExpense(ownerId: string, expenseId: string, dto: VoidExpenseDto) {
    const existing = await this.prisma.branchExpense.findUnique({
      where: { id: expenseId },
      include: {
        brand: { select: { ownerId: true } },
        branch: { select: { currency: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        code: 'EXPENSE_NOT_FOUND',
        message: 'Expense record not found',
      });
    }
    if (existing.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this expense record',
      });
    }
    if (existing.voidedAt !== null) {
      throw new ConflictException({
        code: 'EXPENSE_ALREADY_VOIDED',
        message: 'This expense record has already been voided',
      });
    }

    const updated = await this.prisma.branchExpense.update({
      where: { id: existing.id },
      data: {
        voidedAt: new Date(),
        voidReason: dto.reason.trim(),
      },
    });

    return this.mapExpense(updated, existing.branch.currency);
  }

  // ---------------------------------------------------------------------------
  // Private Helpers
  // ---------------------------------------------------------------------------

  private async assertOwnedBranch(ownerId: string, branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        id: true,
        brandId: true,
        timezone: true,
        currency: true,
        brand: { select: { ownerId: true } },
      },
    });

    if (!branch) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found',
      });
    }
    if (branch.brand.ownerId !== ownerId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'You do not own this branch',
      });
    }

    return branch;
  }

  private buildDateRangeFilter(
    date: string | undefined,
    from: string | undefined,
    to: string | undefined,
    timezone: string,
  ): Prisma.DateTimeFilter | undefined {
    if (date) {
      if (!isValidDateString(date)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'date must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      const { startUtc, endUtc } = getDayRangeUtc(date, timezone);
      return { gte: startUtc, lt: endUtc };
    }

    if (from || to) {
      if (from && !isValidDateString(from)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'from must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      if (to && !isValidDateString(to)) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: 'to must be a valid calendar date in YYYY-MM-DD format',
        });
      }
      if (from && to && from > to) {
        throw new BadRequestException({
          code: 'INVALID_DATE_RANGE',
          message: 'from date must be less than or equal to to date',
        });
      }
      const startUtc = from ? getDayRangeUtc(from, timezone).startUtc : undefined;
      const endUtc = to ? getDayRangeUtc(to, timezone).endUtc : undefined;
      return {
        ...(startUtc ? { gte: startUtc } : {}),
        ...(endUtc ? { lt: endUtc } : {}),
      };
    }

    return undefined;
  }

  private mapExpense(expense: BranchExpense, currency: string) {
    return {
      id: expense.id,
      brandId: expense.brandId,
      branchId: expense.branchId,
      category: expense.category,
      title: expense.title,
      amount: round2(Number(expense.amount)),
      currency: currency.trim(),
      paymentMethod: expense.paymentMethod,
      notes: expense.notes,
      incurredAt: expense.incurredAt,
      recordedById: expense.recordedById,
      isVoided: expense.voidedAt !== null,
      voidedAt: expense.voidedAt,
      voidReason: expense.voidReason,
      createdAt: expense.createdAt,
      updatedAt: expense.updatedAt,
    };
  }
}
