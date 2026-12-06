import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class CreateClientDto {
  @ApiProperty({
    description: 'Client full name',
    minLength: 1,
    maxLength: 120,
    example: 'Sana Tariq',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  fullName!: string;

  @ApiPropertyOptional({
    description: 'Client phone number (unique per salon brand when provided)',
    maxLength: 32,
    example: '+923001234567',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(/^[+\d\s\-()]{7,32}$/, { message: 'Invalid phone number format' })
  phone?: string;

  @ApiPropertyOptional({
    description: 'Client email address (normalized to lowercase)',
    maxLength: 160,
    example: 'sana@example.com',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() || undefined : value,
  )
  @IsOptional()
  @IsEmail()
  @MaxLength(160)
  email?: string;

  @ApiPropertyOptional({
    description: 'Private owner notes about client preferences or history',
    maxLength: 4000,
    example: 'Prefers warm towel service and quiet chair.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  @ApiPropertyOptional({
    description: 'Private hair dye / chemical formulas used for this client',
    maxLength: 4000,
    example: '6N + 20vol developer (30 min), ash toner 9V.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  formulas?: string;

  @ApiPropertyOptional({
    description: 'Known allergies or sensitivities (skin, fragrances, ammonia, etc.)',
    maxLength: 500,
    example: 'Sensitive to ammonia and lavender oil.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(500)
  allergies?: string;

  @ApiPropertyOptional({
    description: 'Custom CRM labels/tags (e.g. ["VIP", "Bridal", "Regular"])',
    type: [String],
    example: ['VIP', 'Bridal'],
  })
  @Transform(({ value }) => {
    if (!Array.isArray(value)) return value;
    const cleaned = value
      .map((item) => (typeof item === 'string' ? item.trim() : item))
      .filter((item) => item !== '');
    return [...new Set(cleaned)];
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  tags?: string[];

  @ApiPropertyOptional({
    description: 'Preferred active staff member UUID belonging to your brand',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  preferredStaffId?: string;
}
