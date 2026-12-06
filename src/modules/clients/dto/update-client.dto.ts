import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class UpdateClientDto {
  @ApiPropertyOptional({
    description: 'Updated client full name',
    minLength: 1,
    maxLength: 120,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  fullName?: string;

  @ApiPropertyOptional({
    description: 'Updated phone number (pass null to clear)',
    nullable: true,
    maxLength: 32,
  })
  @Transform(({ value }) => {
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(32)
  @Matches(/^[+\d\s\-()]{7,32}$/, { message: 'Invalid phone number format' })
  phone?: string | null;

  @ApiPropertyOptional({
    description: 'Updated email address (pass null to clear)',
    nullable: true,
    maxLength: 160,
  })
  @Transform(({ value }) => {
    if (value === null) return null;
    return typeof value === 'string' ? value.trim().toLowerCase() || null : value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsEmail()
  @MaxLength(160)
  email?: string | null;

  @ApiPropertyOptional({
    description: 'Private owner notes (pass null to clear)',
    nullable: true,
    maxLength: 4000,
  })
  @Transform(({ value }) => {
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(4000)
  notes?: string | null;

  @ApiPropertyOptional({
    description: 'Private salon formulas (pass null to clear)',
    nullable: true,
    maxLength: 4000,
  })
  @Transform(({ value }) => {
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(4000)
  formulas?: string | null;

  @ApiPropertyOptional({
    description: 'Client allergies/sensitivities (pass null to clear)',
    nullable: true,
    maxLength: 500,
  })
  @Transform(({ value }) => {
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(500)
  allergies?: string | null;

  @ApiPropertyOptional({
    description: 'Replace client tags list',
    type: [String],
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
    description: 'Preferred staff member UUID belonging to your brand (pass null to clear)',
    nullable: true,
    format: 'uuid',
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsUUID()
  preferredStaffId?: string | null;

  @ApiPropertyOptional({
    description: 'Block or unblock this client from booking APP appointments at your salon brand',
  })
  @IsOptional()
  @IsBoolean()
  isBlocked?: boolean;

  @ApiPropertyOptional({
    description: 'Private owner reason for blocking this client (never exposed to the customer)',
    nullable: true,
    maxLength: 300,
  })
  @Transform(({ value }) => {
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsString()
  @MaxLength(300)
  blockReason?: string | null;
}
