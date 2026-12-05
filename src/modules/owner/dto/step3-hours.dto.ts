import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Weekday } from '@prisma/client';

export class DayHoursDto {
  @ApiProperty({ enum: Weekday, example: Weekday.MONDAY })
  @IsEnum(Weekday)
  day!: Weekday;

  @ApiProperty({
    example: '14:00',
    description: 'Opening time in 24-hour HH:mm format (00:00 to 23:59)',
  })
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'opensAt must be in 24h HH:mm format (00:00 to 23:59)',
  })
  opensAt!: string;

  @ApiProperty({
    example: '24:00',
    description: 'Closing time in 24-hour HH:mm format (00:01 to 24:00)',
  })
  @IsString()
  @Matches(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, {
    message: 'closesAt must be in 24h HH:mm format (00:01 to 24:00)',
  })
  closesAt!: string;
}

export class Step3HoursDto {
  @ApiPropertyOptional({
    example: 'Asia/Karachi',
    description:
      'Optional IANA timezone (e.g. Asia/Karachi, Asia/Dubai, Europe/London, America/New_York)',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(64)
  timezone?: string;

  @ApiProperty({
    type: [DayHoursDto],
    description: 'Operating days and timings (only include open days)',
  })
  @IsArray()
  @ArrayMinSize(1, { message: 'At least one operating day must be configured' })
  @ArrayMaxSize(7, { message: 'Maximum 7 operating days allowed' })
  @ValidateNested({ each: true })
  @Type(() => DayHoursDto)
  hours!: DayHoursDto[];
}

