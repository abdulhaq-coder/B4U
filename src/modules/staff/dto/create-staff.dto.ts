import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { EarningType } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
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
  ValidateNested,
} from 'class-validator';

export class StaffServiceInputDto {
  @ApiProperty({ description: 'Active brand Service ID', format: 'uuid' })
  @IsUUID()
  serviceId!: string;

  @ApiPropertyOptional({
    description:
      'Per-service commission percentage (0-100). Forced to 0 for SALARY staff; defaults to staff defaultCommissionPercent when omitted for COMMISSION/HYBRID.',
    minimum: 0,
    maximum: 100,
    example: 25,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  commissionPercent?: number;

  @ApiPropertyOptional({
    description: 'Marks this service as a highlighted specialty for this staff member',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  isSpecialty?: boolean;
}

export class CreateStaffDto {
  @ApiProperty({ description: 'Salon branch ID owned by the authenticated owner', format: 'uuid' })
  @IsUUID()
  branchId!: string;

  @ApiProperty({
    description: 'Staff member full name',
    minLength: 2,
    maxLength: 80,
    example: 'Zara Ahmed',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  fullName!: string;

  @ApiProperty({
    description: 'Staff job title or role',
    minLength: 2,
    maxLength: 80,
    example: 'Senior Hair Stylist',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  title!: string;

  @ApiProperty({
    description: 'Staff contact phone number',
    example: '+92 300 1234567',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Matches(/^[+\d\s\-()]{7,20}$/, { message: 'Invalid phone number format' })
  phone!: string;

  @ApiPropertyOptional({
    description: 'Uploaded STAFF_AVATAR MediaAsset ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  avatarId?: string;

  @ApiProperty({
    description: 'Compensation model for this staff member',
    enum: EarningType,
    example: EarningType.HYBRID,
  })
  @IsEnum(EarningType)
  earningType!: EarningType;

  @ApiPropertyOptional({
    description: 'Monthly base salary in branch currency (required > 0 for SALARY and HYBRID; forced to 0 for COMMISSION)',
    minimum: 0,
    maximum: 10_000_000,
    example: 45000,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  baseSalary?: number;

  @ApiPropertyOptional({
    description: 'Default commission percentage (0-100) for deals, custom services, or unassigned service rates (forced to 0 for SALARY)',
    minimum: 0,
    maximum: 100,
    example: 20,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  defaultCommissionPercent?: number;

  @ApiPropertyOptional({
    description: 'Whether staff member is currently active/online and visible to customers',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isOnline?: boolean;

  @ApiPropertyOptional({
    description: 'Brand services assigned to this staff member with optional per-service commission & specialty flag',
    type: [StaffServiceInputDto],
    maxItems: 100,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StaffServiceInputDto)
  services?: StaffServiceInputDto[];
}
