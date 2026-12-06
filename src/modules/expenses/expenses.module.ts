import { Module } from '@nestjs/common';
import { ExpensesService } from './expenses.service';
import { OwnerExpensesController } from './owner-expenses.controller';

@Module({
  controllers: [OwnerExpensesController],
  providers: [ExpensesService],
  exports: [ExpensesService],
})
export class ExpensesModule {}
