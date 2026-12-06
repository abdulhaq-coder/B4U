import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod, PaymentStatus } from '@prisma/client';
import { IsEnum, IsIn, IsOptional } from 'class-validator';

const ALLOWED_PAYMENT_STATUSES = [PaymentStatus.PAID, PaymentStatus.REFUNDED] as const;

export class UpdateBookingPaymentDto {
  @ApiProperty({
    description: 'New payment status for a COMPLETED booking (PAID or REFUNDED)',
    enum: ALLOWED_PAYMENT_STATUSES,
    example: PaymentStatus.PAID,
  })
  @IsIn(ALLOWED_PAYMENT_STATUSES)
  paymentStatus!: 'PAID' | 'REFUNDED';

  @ApiPropertyOptional({
    description: 'Optional updated payment method (retains existing paymentMethod if omitted)',
    enum: PaymentMethod,
  })
  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;
}
