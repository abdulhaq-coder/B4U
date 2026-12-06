import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod, PaymentStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

const COMPLETION_PAYMENT_STATUSES = [PaymentStatus.PAID, PaymentStatus.UNPAID] as const;

export class CompleteBookingDto {
  @ApiPropertyOptional({
    description: 'Final payment method collected (retains booking paymentMethod if omitted)',
    enum: PaymentMethod,
  })
  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @ApiPropertyOptional({
    description: 'Final payment status on completion (PAID or UNPAID only)',
    enum: COMPLETION_PAYMENT_STATUSES,
    default: PaymentStatus.PAID,
  })
  @IsOptional()
  @IsIn(COMPLETION_PAYMENT_STATUSES)
  paymentStatus?: PaymentStatus;

  @ApiPropertyOptional({
    description: 'Optional completion notes (appended/saved on booking)',
    maxLength: 300,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}
