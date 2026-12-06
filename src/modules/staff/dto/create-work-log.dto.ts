import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateWorkLogDto {
  @ApiPropertyOptional({
    description: 'Brand Service ID performed (mutually exclusive with dealId)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  serviceId?: string;

  @ApiPropertyOptional({
    description: 'Brand Deal ID performed (mutually exclusive with serviceId)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiPropertyOptional({
    description:
      'Custom walk-in service label (required if neither serviceId nor dealId is supplied; may also override display label)',
    minLength: 2,
    maxLength: 80,
    example: 'Express Blow Dry',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  customServiceName?: string;

  @ApiPropertyOptional({
    description:
      'Charged amount in branch currency. Auto-defaults to branch effective service price or deal discountedPrice when serviceId/dealId is passed; required when only customServiceName is passed.',
    minimum: 1,
    maximum: 9_999_999,
    example: 4500,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(9_999_999)
  amount?: number;

  @ApiPropertyOptional({
    description:
      'Optional one-off commission percentage override (0-100) for COMMISSION or HYBRID staff (not allowed > 0 on SALARY staff)',
    minimum: 0,
    maximum: 100,
    example: 30,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  commissionPercentOverride?: number;

  @ApiPropertyOptional({
    description: 'Payment method collected for this walk-in job',
    enum: PaymentMethod,
    default: PaymentMethod.CASH,
  })
  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @ApiPropertyOptional({
    description: 'Optional walk-in customer name',
    maxLength: 80,
    example: 'Hina Tariq',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  customerName?: string;

  @ApiPropertyOptional({
    description: 'Optional walk-in customer phone number',
    example: '+92 321 5556677',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @Matches(/^[+\d\s\-()]{7,20}$/, { message: 'Invalid phone number format' })
  customerPhone?: string;

  @ApiPropertyOptional({
    description: 'Optional internal notes for this work log',
    maxLength: 300,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;

  @ApiPropertyOptional({
    description: 'ISO-8601 timestamp when work was performed (defaults to current UTC time)',
    example: '2026-05-01T14:30:00.000Z',
  })
  @IsOptional()
  @IsDateString()
  performedAt?: string;
}
