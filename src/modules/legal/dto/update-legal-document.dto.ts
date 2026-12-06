import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsDateString, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class UpdateLegalDocumentDto {
  @ApiProperty({
    example: 'Privacy Policy',
    minLength: 3,
    maxLength: 150,
    description: 'Human-readable legal document title',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(150)
  title!: string;

  @ApiProperty({
    example: '1.1.0',
    minLength: 1,
    maxLength: 32,
    description: 'Semantic or date-based version identifier',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(32)
  version!: string;

  @ApiProperty({
    example: '# Beauty4U Privacy Policy\n\nUpdated policy details covering user accounts, bookings, and data privacy...',
    minLength: 20,
    maxLength: 100_000,
    description: 'Full Markdown body of the legal document',
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(20)
  @MaxLength(100_000)
  content!: string;

  @ApiPropertyOptional({
    example: '2026-06-01T00:00:00.000Z',
    description: 'Effective date in ISO-8601 format (defaults to current timestamp on creation or preserves existing date on update)',
  })
  @IsOptional()
  @IsDateString()
  effectiveDate?: string;
}
