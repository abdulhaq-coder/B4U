import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

export class CreateWalkInBookingDto {
  @ApiProperty({ description: 'Owned salon branch UUID', format: 'uuid' })
  @IsUUID()
  branchId!: string;

  @ApiPropertyOptional({
    description: 'Walk-in customer name (defaults to "Walk-In Customer")',
    maxLength: 80,
    example: 'Ayesha Khan',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(80)
  customerName?: string;

  @ApiPropertyOptional({
    description: 'Optional walk-in customer phone number',
    example: '+92 300 1234567',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @Matches(/^[+\d\s\-()]{7,20}$/, { message: 'Invalid phone number format' })
  customerPhone?: string;

  @ApiPropertyOptional({
    description: 'Optional walk-in customer email address',
    example: 'ayesha@example.com',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() || undefined : value))
  @IsOptional()
  @IsEmail()
  @MaxLength(120)
  customerEmail?: string;

  @ApiPropertyOptional({
    description: 'Array of active service UUIDs (1..10 unique). At least serviceIds or dealId is required.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  serviceIds?: string[];

  @ApiPropertyOptional({
    description: 'Optional active deal/package UUID. At least serviceIds or dealId is required.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiPropertyOptional({
    description: 'Assigned staff UUID (auto-assigns an available online staff member if omitted)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'When true, starts immediately at current UTC time without requiring date/startTime',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  startNow?: boolean;

  @ApiPropertyOptional({
    description: 'Scheduled date in branch timezone (YYYY-MM-DD); required when startNow is false',
    example: '2026-12-07',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date?: string;

  @ApiPropertyOptional({
    description: 'Scheduled start time in branch timezone (24-hour HH:mm); required when startNow is false',
    example: '15:30',
  })
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, { message: 'startTime must be in HH:mm 24-hour format' })
  startTime?: string;

  @ApiPropertyOptional({
    description: 'Payment method for this walk-in booking',
    enum: PaymentMethod,
    default: PaymentMethod.CASH,
  })
  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @ApiPropertyOptional({
    description: 'Optional front-desk booking notes',
    maxLength: 300,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;

  @ApiPropertyOptional({
    description: 'When true, immediately marks the walk-in booking as COMPLETED and PAID',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  completeImmediately?: boolean;

  @ApiPropertyOptional({
    description: 'Optional salon promo/voucher code to apply at front-desk checkout',
    maxLength: 32,
    example: 'EID2026',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() || undefined : value,
  )
  @IsOptional()
  @IsString()
  @MaxLength(32)
  promoCode?: string;
}
