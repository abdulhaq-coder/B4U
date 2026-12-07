import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

export class JoinWaitlistDto {
  @ApiProperty({
    description: 'Desired booking date in YYYY-MM-DD format',
    example: '2026-12-15',
  })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'date must be in YYYY-MM-DD format',
  })
  date!: string;

  @ApiPropertyOptional({
    description: 'Preferred earliest start time in 24-hour HH:mm format',
    example: '10:00',
  })
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'preferredStartTime must be a valid 24-hour HH:mm time',
  })
  preferredStartTime?: string;

  @ApiPropertyOptional({
    description: 'Preferred latest end time in 24-hour HH:mm format (or 24:00)',
    example: '15:00',
  })
  @IsOptional()
  @IsString()
  @Matches(/^(([01]\d|2[0-3]):([0-5]\d)|24:00)$/, {
    message: 'preferredEndTime must be a valid 24-hour HH:mm time',
  })
  preferredEndTime?: string;

  @ApiPropertyOptional({
    description: 'Optional preferred stylist / staff member ID',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'Optional service IDs the customer wants when a slot opens',
    type: [String],
    format: 'uuid',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID(undefined, { each: true })
  serviceIds?: string[];

  @ApiPropertyOptional({
    description: 'Optional deal ID the customer wants when a slot opens',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  dealId?: string;

  @ApiPropertyOptional({
    description: 'Optional note for the salon',
    maxLength: 300,
    example: 'Flexible after 2 PM',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value))
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}
