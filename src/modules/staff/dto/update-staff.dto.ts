import { ApiPropertyOptional } from '@nestjs/swagger';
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
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { StaffServiceInputDto } from './create-staff.dto';

export class UpdateStaffDto {
  @ApiPropertyOptional({
    description: 'Transfer staff member to another branch belonging to the same owner',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;

  @ApiPropertyOptional({
    description: 'Updated staff full name',
    minLength: 2,
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  fullName?: string;

  @ApiPropertyOptional({
    description: 'Updated staff job title',
    minLength: 2,
    maxLength: 80,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  title?: string;

  @ApiPropertyOptional({
    description: 'Updated contact phone number',
    example: '+92 300 7654321',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @Matches(/^[+\d\s\-()]{7,20}$/, { message: 'Invalid phone number format' })
  phone?: string;

  @ApiPropertyOptional({
    description: 'Updated STAFF_AVATAR MediaAsset ID, or null to remove avatar',
    format: 'uuid',
    nullable: true,
  })
  @ValidateIf((o: UpdateStaffDto) => o.avatarId !== null && o.avatarId !== undefined)
  @IsUUID()
  avatarId?: string | null;

  @ApiPropertyOptional({
    description: 'Updated compensation model',
    enum: EarningType,
  })
  @IsOptional()
  @IsEnum(EarningType)
  earningType?: EarningType;

  @ApiPropertyOptional({
    description: 'Updated monthly base salary in branch currency',
    minimum: 0,
    maximum: 10_000_000,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  baseSalary?: number;

  @ApiPropertyOptional({
    description: 'Updated default commission percentage (0-100)',
    minimum: 0,
    maximum: 100,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  defaultCommissionPercent?: number;

  @ApiPropertyOptional({
    description: 'Updated online/offline availability flag',
  })
  @IsOptional()
  @IsBoolean()
  isOnline?: boolean;

  @ApiPropertyOptional({
    description: 'Full replacement list of assigned brand services with commission & specialty settings',
    type: [StaffServiceInputDto],
    maxItems: 100,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StaffServiceInputDto)
  services?: StaffServiceInputDto[];

  @ApiPropertyOptional({
    description:
      'Convenience 1-tap override: applies this commission percentage (0-100) to all assigned services (only valid for COMMISSION or HYBRID earningType)',
    minimum: 0,
    maximum: 100,
    example: 30,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  applyCommissionToAll?: number;
}
