import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { ListExpensesQueryDto } from './dto/list-expenses-query.dto';
import { VoidExpenseDto } from './dto/void-expense.dto';
import { ExpensesService } from './expenses.service';

@ApiTags('Owner Branch Expenses')
@ApiBearerAuth()
@Roles(Role.OWNER)
@Controller('owner')
export class OwnerExpensesController {
  constructor(private readonly expensesService: ExpensesService) {}

  @Post('branches/:branchId/expenses')
  @ApiOperation({ summary: 'Record a branch operational expense (supplies, utilities, rent, staff advance, etc.)' })
  @ApiResponse({ status: 201, description: 'Branch expense recorded' })
  @ApiResponse({ status: 400, description: 'Validation error or invalid incurredAt timestamp' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  createExpense(
    @CurrentUser() user: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Body() dto: CreateExpenseDto,
  ) {
    return this.expensesService.createExpense(user.id, branchId, dto);
  }

  @Get('branches/:branchId/expenses')
  @ApiOperation({
    summary: 'List branch expenses in branch timezone with paginated items and cash/category summary',
  })
  @ApiResponse({ status: 200, description: 'Paginated branch expenses with summary totals' })
  @ApiResponse({ status: 400, description: 'Invalid date or date range' })
  @ApiResponse({ status: 403, description: 'Branch does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Branch not found' })
  listBranchExpenses(
    @CurrentUser() user: AuthUser,
    @Param('branchId', ParseUUIDPipe) branchId: string,
    @Query() query: ListExpensesQueryDto,
  ) {
    return this.expensesService.listBranchExpenses(user.id, branchId, query);
  }

  @Patch('expenses/:expenseId/void')
  @ApiOperation({ summary: 'Void a branch expense with an audit reason (excluded from cash drawer & profit)' })
  @ApiResponse({ status: 200, description: 'Branch expense voided' })
  @ApiResponse({ status: 403, description: 'Expense does not belong to authenticated owner' })
  @ApiResponse({ status: 404, description: 'Expense not found' })
  @ApiResponse({ status: 409, description: 'Expense has already been voided' })
  voidExpense(
    @CurrentUser() user: AuthUser,
    @Param('expenseId', ParseUUIDPipe) expenseId: string,
    @Body() dto: VoidExpenseDto,
  ) {
    return this.expensesService.voidExpense(user.id, expenseId, dto);
  }
}
