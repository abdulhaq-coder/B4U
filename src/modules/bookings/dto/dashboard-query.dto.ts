import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

export class DashboardQueryDto {
  @ApiPropertyOptional({
    description: 'Optional owned branch UUID (aggregates across all owned branches if omitted)',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  branchId?: string;
}
