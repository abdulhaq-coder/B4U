import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMethod } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

export class CreateBookingDto {
  @ApiProperty({ description: 'Approved salon branch UUID', format: 'uuid' })
  @IsUUID()
  branchId!: string;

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
    description: 'Preferred online staff UUID (auto-assigns an available online staff member if omitted)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiProperty({
    description: 'Booking date in branch timezone (YYYY-MM-DD)',
    example: '2026-12-07',
  })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be in YYYY-MM-DD format' })
  date!: string;

  @ApiProperty({
    description: 'Booking start time in branch timezone (24-hour HH:mm)',
    example: '14:00',
  })
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, { message: 'startTime must be in HH:mm 24-hour format' })
  startTime!: string;

  @ApiPropertyOptional({
    description: 'Preferred payment method',
    enum: PaymentMethod,
    default: PaymentMethod.CASH,
  })
  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @ApiPropertyOptional({
    description: 'Optional customer booking notes or preferences',
    maxLength: 300,
    example: 'Please use sulfate-free shampoo.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;

  @ApiPropertyOptional({
    description: 'Optional salon promo/voucher code to apply at checkout',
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
